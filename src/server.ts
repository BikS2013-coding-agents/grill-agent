import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { extname, join } from "node:path";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { MutableModels } from "@earendil-works/pi-ai";
import { LiveDoc, type Conversation, type ConversationId, type Cursor, type EntryId, type EntryRecord, type Harness, type JsonObject } from "@earendil-works/pi-durable";
import { PROJECT_DIR, type Settings } from "./config.js";
import { absolutePath } from "./lib/paths.js";
import type { ProviderOption } from "./models.js";
import { ConversationIndexDoc, FolderDoc, MemoryDoc, MemoryLogDoc, type ConversationInfo } from "./state.js";
import type { TraceStore } from "./trace.js";

const ctx: Context = BACKGROUND_CONTEXT;
const PUBLIC_DIR = join(PROJECT_DIR, "public");
const MIME: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml" };

class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

interface ProcessSample {
  at: number;
  rss: number;
  heapUsed: number;
  heapTotal: number;
  external: number;
  arrayBuffers: number;
}

type Client = { res: ServerResponse; conversationId: number | undefined; stopWatch?: () => Promise<void> };

export interface HostOptions {
  readonly settings: Settings;
  readonly harness: Harness;
  readonly models: MutableModels;
  readonly providers: readonly ProviderOption[];
  readonly traces: TraceStore;
  readonly log: (msg: string) => void;
}

/** The web host: the page, a JSON API, and one Server-Sent Events stream per open page. Loopback only. */
export class Host {
  private server: Server | undefined;
  private readonly clients = new Set<Client>();
  private readonly samples: ProcessSample[] = [];
  private sampler: NodeJS.Timeout | undefined;
  private stopObservers: (() => void)[] = [];

  constructor(private readonly o: HostOptions) {}

  get origin(): string {
    return `http://${this.o.settings.server.host}:${this.o.settings.server.port}`;
  }

  async start(): Promise<void> {
    const { harness, traces } = this.o;
    // Pushes for every page: the conversation list, memory, process memory and LLM traces.
    const index = await harness.observeDoc(ConversationIndexDoc, { advance: () => this.broadcast("conversations", null), end: () => {} }, ctx);
    const memory = await harness.observeDoc(MemoryDoc, { advance: () => this.broadcast("memory", null), end: () => {} }, ctx);
    const memoryLog = await harness.observeDoc(MemoryLogDoc, { advance: () => this.broadcast("memory", null), end: () => {} }, ctx);
    for (const o of [index, memory, memoryLog]) if (o !== undefined) this.stopObservers.push(() => o.detach());
    this.stopObservers.push(traces.onRecord((conversationId, summary) => this.send((c) => c.conversationId === conversationId, "trace", summary)));
    this.sample();
    this.sampler = setInterval(() => this.sample(), 5000);
    this.sampler.unref();

    this.server = createServer((req, res) => {
      this.handle(req, res).catch((e: unknown) => {
        const status = e instanceof HttpError ? e.status : 500;
        if (status === 500) this.o.log(`error ${req.method} ${req.url}: ${(e as Error).stack ?? String(e)}`);
        if (!res.headersSent) this.json(res, status, { error: (e as Error).message });
        else res.end();
      });
    });
    await new Promise<void>((resolve, reject) => {
      this.server!.once("error", reject);
      this.server!.listen(this.o.settings.server.port, this.o.settings.server.host, () => resolve());
    });
  }

  async stop(): Promise<void> {
    if (this.sampler) clearInterval(this.sampler);
    for (const s of this.stopObservers) s();
    for (const c of this.clients) {
      await c.stopWatch?.();
      c.res.end();
    }
    this.clients.clear();
    await new Promise<void>((resolve) => (this.server ? this.server.close(() => resolve()) : resolve()));
  }

  /* ---------------- plumbing ---------------- */

  private sample(): void {
    const m = process.memoryUsage();
    const s = { at: Date.now(), rss: m.rss, heapUsed: m.heapUsed, heapTotal: m.heapTotal, external: m.external, arrayBuffers: m.arrayBuffers };
    this.samples.push(s);
    if (this.samples.length > 720) this.samples.splice(0, this.samples.length - 720); // one hour at 5 s
    this.broadcast("process", s);
  }

  private send(filter: (c: Client) => boolean, event: string, data: unknown): void {
    const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const c of this.clients) if (filter(c)) c.res.write(frame);
  }

  private broadcast(event: string, data: unknown): void {
    this.send(() => true, event, data);
  }

  private json(res: ServerResponse, status: number, body: unknown): void {
    const text = JSON.stringify(body);
    res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
    res.end(text);
  }

  private async body(req: IncomingMessage): Promise<Record<string, unknown>> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      size += (chunk as Buffer).length;
      if (size > 5 * 1024 * 1024) throw new HttpError(413, "request body too large");
      chunks.push(chunk as Buffer);
    }
    if (chunks.length === 0) return {};
    try {
      const v = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
      if (typeof v !== "object" || v === null || Array.isArray(v)) throw new Error();
      return v as Record<string, unknown>;
    } catch {
      throw new HttpError(400, "body must be a JSON object");
    }
  }

  /** Blocks DNS rebinding (Host) and cross-site writes (Origin + a header a plain form cannot send). */
  private guard(req: IncomingMessage): void {
    const { host, port } = this.o.settings.server;
    const allowedHosts = new Set([`${host}:${port}`, `localhost:${port}`, `127.0.0.1:${port}`, `[::1]:${port}`]);
    if (!allowedHosts.has(req.headers.host ?? "")) throw new HttpError(403, "forbidden host");
    if (req.method !== "GET") {
      const origin = req.headers.origin;
      if (origin !== undefined && !allowedHosts.has(origin.replace(/^https?:\/\//, ""))) throw new HttpError(403, "forbidden origin");
      if (req.headers["x-grill"] !== "1") throw new HttpError(403, "missing x-grill header");
    }
  }

  private async conversation(id: number) {
    const info = (await this.o.harness.snapshot(ConversationIndexDoc, ctx))?.conversations[String(id)];
    if (info === undefined || info.deleted) throw new HttpError(404, `no conversation ${id}`);
    const conv = await this.o.harness.conversation(id as ConversationId, ctx);
    if (conv === undefined) throw new HttpError(404, `conversation ${id} is not in the store`);
    return { info, conv };
  }

  private async touch(id: number, change: (c: ConversationInfo) => void): Promise<void> {
    await this.o.harness.commit(async (tx) => {
      const doc = await tx.doc(ConversationIndexDoc);
      const c = doc.conversations[String(id)];
      if (c === undefined) throw new HttpError(404, `no conversation ${id}`);
      change(c);
      c.updatedAt = Date.now();
    }, ctx);
  }

  /* ---------------- routes ---------------- */

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    this.guard(req);
    const url = new URL(req.url ?? "/", this.origin);
    const path = url.pathname;
    const method = req.method ?? "GET";

    if (method === "GET" && !path.startsWith("/api/")) return this.static(path, res);
    if (path === "/api/events" && method === "GET") return this.events(req, res, url);
    if (path === "/api/state" && method === "GET") return this.json(res, 200, this.state());
    if (path === "/api/conversations" && method === "GET") return this.json(res, 200, await this.list());
    if (path === "/api/conversations" && method === "POST") return this.json(res, 201, await this.create(await this.body(req)));
    if (path === "/api/memory" && method === "GET") return this.json(res, 200, await this.memory());
    let m = /^\/api\/memory\/([\w-]+)$/.exec(path);
    if (m && method === "DELETE") {
      const id = m[1]!;
      await this.o.harness.commit(async (tx) => {
        const doc = await tx.doc(MemoryDoc);
        if (doc.items[id] === undefined) throw new HttpError(404, `no memory ${id}`);
        delete doc.items[id];
        const log = await tx.doc(MemoryLogDoc);
        log.events.push({ at: Date.now(), conversationId: 0, op: "delete (user)", detail: id });
      }, ctx);
      return this.json(res, 200, { ok: true });
    }

    m = /^\/api\/conversations\/(\d+)(?:\/([\w-]+)(?:\/(\d+))?)?$/.exec(path);
    if (!m) throw new HttpError(404, "not found");
    const id = Number(m[1]);
    const action = m[2] ?? "";
    const { info, conv } = await this.conversation(id);

    if (action === "" && method === "GET") return this.json(res, 200, { info, agent: await this.agentOf(id) });
    if (action === "" && method === "PATCH") {
      const b = await this.body(req);
      if (typeof b.title !== "string" || b.title.trim() === "") throw new HttpError(400, "title is required");
      await this.touch(id, (c) => (c.title = (b.title as string).trim().slice(0, 120)));
      return this.json(res, 200, { ok: true });
    }
    if (action === "" && method === "DELETE") {
      await conv.abort(ctx).catch(() => {});
      await this.touch(id, (c) => (c.deleted = true));
      this.o.traces.remove(id);
      return this.json(res, 200, { ok: true });
    }
    if (action === "entries" && method === "GET") return this.json(res, 200, { entries: await this.allEntries(conv) });
    if (action === "messages" && method === "POST") {
      const b = await this.body(req);
      if (typeof b.text !== "string" || b.text.trim() === "") throw new HttpError(400, "text is required");
      const whenBusy = b.mode === "steer" ? "steer" : "followUp";
      const textIn = b.text; const sub = await conv.submit({ type: "input", content: textIn, ...(whenBusy === "steer" ? { whenBusy: "steer" as const } : {}) }, ctx);
      await this.touch(id, (c) => {
        if (c.title === "New conversation") c.title = textIn.trim().replace(/\s+/g, " ").slice(0, 60);
      });
      return this.json(res, 202, { submission: sub.id });
    }
    if (action === "abort" && method === "POST") {
      await conv.abort(ctx);
      return this.json(res, 200, { ok: true });
    }
    if (action === "continue" && method === "POST") {
      await conv.submit({ type: "continue" }, ctx);
      return this.json(res, 202, { ok: true });
    }
    if (action === "model" && method === "POST") {
      const b = await this.body(req);
      const provider = String(b.provider ?? "");
      const modelId = String(b.modelId ?? "");
      if (!this.o.providers.some((p) => p.id === provider && p.models.some((x) => x.id === modelId))) throw new HttpError(400, `${provider}/${modelId} is not a configured model`);
      await conv.configure({ model: { provider, modelId } }, ctx);
      await this.touch(id, () => {});
      return this.json(res, 200, { agent: await this.agentOf(id) });
    }
    if (action === "thinking" && method === "POST") {
      const b = await this.body(req);
      const level = String(b.level ?? "");
      if (!["off", "minimal", "low", "medium", "high", "xhigh"].includes(level)) throw new HttpError(400, "bad thinking level");
      await conv.configure({ thinkingLevel: level as "off" }, ctx);
      return this.json(res, 200, { agent: await this.agentOf(id) });
    }
    if (action === "compact" && method === "POST") {
      await conv.compact(undefined, ctx);
      return this.json(res, 202, { ok: true });
    }
    if (action === "trace" && method === "GET") {
      if (m[3] !== undefined) {
        const rec = this.o.traces.read(id)[Number(m[3])];
        if (rec === undefined) throw new HttpError(404, "no such trace record");
        return this.json(res, 200, rec);
      }
      return this.json(res, 200, { records: this.o.traces.summaries(id) });
    }
    void info;
    throw new HttpError(404, "not found");
  }

  private static(path: string, res: ServerResponse): void {
    const rel = path === "/" ? "index.html" : path.replace(/^\/+/, "");
    if (rel.includes("..") || !/^[\w./-]+$/.test(rel)) throw new HttpError(404, "not found");
    const file = join(PUBLIC_DIR, rel);
    if (!existsSync(file) || !statSync(file).isFile()) throw new HttpError(404, "not found");
    res.writeHead(200, { "content-type": MIME[extname(file)] ?? "application/octet-stream", "cache-control": "no-store" });
    res.end(readFileSync(file));
  }

  private state() {
    const s = this.o.settings;
    return {
      providers: this.o.providers,
      defaultModel: s.defaultModel,
      thinkingLevel: s.thinkingLevel,
      workspaceRoot: s.workspaceRoot,
      skillsRoot: s.skillsRoot,
      webSearch: s.webSearch.provider,
      settingsProviders: s.providers.map((p) => ({ id: p.id, kind: p.kind, defaultModelId: p.defaultModelId })),
      envAliases: s.envAliases,
      pid: process.pid,
    };
  }

  private async list() {
    const doc = await this.o.harness.snapshot(ConversationIndexDoc, ctx);
    const items = Object.values(doc?.conversations ?? {})
      .filter((c) => !c.deleted)
      .sort((a, b) => b.updatedAt - a.updatedAt);
    const out = [];
    for (const c of items) {
      const live = await this.o.harness.snapshot(LiveDoc, c.id as ConversationId, ctx);
      out.push({ ...c, busy: live?.run !== undefined });
    }
    return { conversations: out };
  }

  private async create(b: Record<string, unknown>) {
    const s = this.o.settings;
    if (typeof b.folder !== "string" || b.folder.trim() === "") throw new HttpError(400, "folder is required");
    let folder: string;
    try {
      folder = absolutePath(b.folder, "folder");
    } catch (e) {
      throw new HttpError(400, (e as Error).message);
    }
    if (existsSync(folder) && !statSync(folder).isDirectory()) throw new HttpError(400, `${folder} is not a folder`);
    mkdirSync(folder, { recursive: true });
    const provider = typeof b.provider === "string" ? b.provider : s.defaultModel.provider;
    const modelId = typeof b.modelId === "string" ? b.modelId : s.defaultModel.modelId;
    if (!this.o.providers.some((p) => p.id === provider && p.models.some((x) => x.id === modelId))) throw new HttpError(400, `${provider}/${modelId} is not a configured model`);
    const title = typeof b.title === "string" && b.title.trim() !== "" ? b.title.trim().slice(0, 120) : "New conversation";
    const now = Date.now();
    const conv = await this.o.harness.createConversation(
      {
        ownership: { kind: "ownerless" },
        agent: { model: { provider, modelId }, thinkingLevel: s.thinkingLevel, cwd: folder },
        init: async (tx, conversationId) => {
          (await tx.doc(FolderDoc, conversationId)).path = folder;
          (await tx.doc(ConversationIndexDoc)).conversations[String(conversationId)] = {
            id: Number(conversationId),
            title,
            folder,
            createdAt: now,
            updatedAt: now,
            deleted: false,
          };
        },
      },
      ctx,
    );
    return { id: Number(conv.id) };
  }

  private async agentOf(id: number) {
    const conv = await this.o.harness.conversation(id as ConversationId, ctx);
    if (conv === undefined) throw new HttpError(404, `no conversation ${id}`);
    const agent = await conv.agent(ctx);
    const model = agent.model === undefined ? undefined : this.o.models.getModel(agent.model.provider, agent.model.modelId);
    return {
      model: agent.model ?? null,
      thinkingLevel: agent.thinkingLevel ?? null,
      cwd: agent.cwd ?? null,
      contextWindow: model?.contextWindow ?? null,
      tools: agent.tools.map((t) => t.name),
      sections: agent.sections.map((x) => x.key),
    };
  }

  private async allEntries(conv: Conversation): Promise<EntryRecord[]> {
    const out: EntryRecord[] = [];
    let cursor: Cursor | undefined;
    for (;;) {
      const page = await conv.entries({ order: "ascending" }, 500, cursor, ctx);
      out.push(...page.items);
      if (page.next === undefined) break;
      cursor = page.next;
    }
    return out;
  }

  private async memory() {
    const doc = await this.o.harness.snapshot(MemoryDoc, ctx);
    const log = await this.o.harness.snapshot(MemoryLogDoc, ctx);
    return {
      items: Object.values(doc?.items ?? {}).sort((a, b) => b.updatedAt - a.updatedAt),
      events: [...(log?.events ?? [])].reverse(),
      process: this.samples,
      usage: await this.o.harness.usage(ctx),
    };
  }

  /** SSE: global pushes, plus the watched conversation's view (new entries and live state) when one is open. */
  private async events(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" });
    res.write(": hello\n\n");
    const raw = url.searchParams.get("conversation");
    const client: Client = { res, conversationId: raw === null || raw === "" ? undefined : Number(raw) };
    this.clients.add(client);
    const ping = setInterval(() => res.write(": ping\n\n"), 20_000);
    req.on("close", () => {
      clearInterval(ping);
      this.clients.delete(client);
      void client.stopWatch?.();
    });
    if (client.conversationId === undefined) return;
    const { conv } = await this.conversation(client.conversationId);
    const watch = await conv.watch(ctx, { min: 20, max: 60 });
    client.stopWatch = async () => {
      await watch.stop();
    };
    let lastEntry: EntryId | undefined;
    const push = (value: { entries: readonly EntryRecord[]; docs: Readonly<Record<string, JsonObject>> }): void => {
      const fresh = lastEntry === undefined ? value.entries : value.entries.filter((e) => e.id > lastEntry!);
      if (value.entries.length > 0) lastEntry = value.entries[value.entries.length - 1]!.id;
      res.write(
        `event: view\ndata: ${JSON.stringify({
          entries: fresh,
          live: value.docs["pi.live"] ?? null,
          inbox: value.docs["pi.inbox"] ?? null,
          usage: value.docs["pi.usage"] ?? null,
          agent: value.docs["pi.agent"] ?? null,
        })}\n\n`,
      );
    };
    push(watch.value);
    watch.start(async (call) => {
      if (call.kind === "value") push(call.value);
    });
  }
}
