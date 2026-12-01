import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { defineExtension, GenerationTask, hook, type Extension } from "@earendil-works/pi-durable";

/**
 * The record of what went to the LLM and what came back, kept beside the store as one JSONL file per
 * conversation. Not a durable document on purpose: a request body is the whole context, and the transcript
 * already holds the messages. A crash may lose the last line; the transcript is unaffected.
 */

export interface TraceRequest {
  readonly type: "request";
  readonly at: number;
  readonly taskId: string;
  readonly model: string;
  readonly api: string;
  readonly bytes: number;
  readonly payload: unknown;
}

export interface TraceResponse {
  readonly type: "response";
  readonly at: number;
  readonly taskId: string;
  readonly model: string;
  readonly responseModel?: string;
  readonly responseId?: string;
  readonly stopReason: string;
  readonly errorMessage?: string;
  readonly durationMs?: number;
  readonly usage: AssistantMessage["usage"];
  readonly message: AssistantMessage;
}

export type TraceRecord = TraceRequest | TraceResponse;

/** What the list in the Tools & LLM tab shows; the full record is fetched by its index. */
export interface TraceSummary {
  readonly n: number;
  readonly type: TraceRecord["type"];
  readonly at: number;
  readonly taskId: string;
  readonly model: string;
  readonly bytes?: number;
  readonly messages?: number;
  readonly tools?: number;
  readonly stopReason?: string;
  readonly errorMessage?: string;
  readonly durationMs?: number;
  readonly input?: number;
  readonly output?: number;
  readonly cacheRead?: number;
  readonly cost?: number;
}

function countOf(payload: unknown, ...keys: string[]): number | undefined {
  if (typeof payload !== "object" || payload === null) return undefined;
  for (const k of keys) {
    const v = (payload as Record<string, unknown>)[k];
    if (Array.isArray(v)) return v.length;
  }
  return undefined;
}

/** OpenAI Responses requests from pi-ai declare tools as `additional_tools` items inside `input`, not in `tools`. */
function additionalTools(payload: unknown): number | undefined {
  const input = (payload as { input?: unknown } | null)?.input;
  if (!Array.isArray(input)) return undefined;
  const names = new Set<string>();
  for (const item of input as { type?: unknown; tools?: { name?: unknown }[] }[]) {
    if (item?.type === "additional_tools" && Array.isArray(item.tools)) for (const t of item.tools) names.add(String(t?.name));
  }
  return names.size > 0 ? names.size : undefined;
}

export function summarize(record: TraceRecord, n: number): TraceSummary {
  if (record.type === "request") {
    return {
      n,
      type: "request",
      at: record.at,
      taskId: record.taskId,
      model: record.model,
      bytes: record.bytes,
      messages: countOf(record.payload, "messages", "input", "contents"),
      tools: countOf(record.payload, "tools") ?? additionalTools(record.payload),
    };
  }
  return {
    n,
    type: "response",
    at: record.at,
    taskId: record.taskId,
    model: record.model,
    stopReason: record.stopReason,
    errorMessage: record.errorMessage,
    durationMs: record.durationMs,
    input: record.usage.input,
    output: record.usage.output,
    cacheRead: record.usage.cacheRead,
    cost: record.usage.cost.total,
  };
}

export class TraceStore {
  private readonly seen = new Set<string>();
  private readonly listeners = new Set<(conversationId: number, summary: TraceSummary) => void>();
  private readonly counts = new Map<number, number>();

  constructor(private readonly dir: string) {
    mkdirSync(dir, { recursive: true });
  }

  private file(conversationId: number): string {
    return join(this.dir, `${conversationId}.jsonl`);
  }

  private count(conversationId: number): number {
    let n = this.counts.get(conversationId);
    if (n === undefined) {
      n = this.read(conversationId).length;
      this.counts.set(conversationId, n);
    }
    return n;
  }

  onRecord(listener: (conversationId: number, summary: TraceSummary) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  append(conversationId: number, record: TraceRecord): void {
    const n = this.count(conversationId);
    appendFileSync(this.file(conversationId), `${JSON.stringify(record)}\n`, "utf8");
    this.counts.set(conversationId, n + 1);
    const summary = summarize(record, n);
    for (const l of this.listeners) l(conversationId, summary);
  }

  /** `beforeProviderRequest` runs again when pi-ai rebuilds the same body; record each distinct body once per task. */
  appendRequest(conversationId: number, record: TraceRequest, bodyJson: string): void {
    const key = `${conversationId}:${record.taskId}:${createHash("sha1").update(bodyJson).digest("hex")}`;
    if (this.seen.has(key)) return;
    this.seen.add(key);
    this.append(conversationId, record);
  }

  read(conversationId: number): TraceRecord[] {
    const f = this.file(conversationId);
    if (!existsSync(f)) return [];
    return readFileSync(f, "utf8")
      .split("\n")
      .filter((l) => l.trim() !== "")
      .flatMap((l) => {
        try {
          return [JSON.parse(l) as TraceRecord];
        } catch {
          return []; // a line torn by a crash
        }
      });
  }

  summaries(conversationId: number): TraceSummary[] {
    return this.read(conversationId).map(summarize);
  }

  remove(conversationId: number): void {
    rmSync(this.file(conversationId), { force: true });
    this.counts.delete(conversationId);
  }
}

/** Hooks that copy every provider request body and every terminal response into the TraceStore. They change nothing. */
export function traceExtension(store: TraceStore): Extension {
  return defineExtension({
    name: "trace",
    hooks: [
      hook(GenerationTask, {
        beforeProviderRequest: (request, api) => {
          const body = JSON.stringify(request.payload) ?? "null";
          store.appendRequest(
            Number(api.conversationId),
            {
              type: "request",
              at: api.now(),
              taskId: String(api.taskId),
              model: `${request.model.provider}/${request.model.id}`,
              api: request.model.api,
              bytes: Buffer.byteLength(body),
              payload: request.payload,
            },
            body,
          );
          return undefined;
        },
        afterResponse: (message, api) => {
          store.append(Number(api.conversationId), {
            type: "response",
            at: api.now(),
            taskId: String(api.taskId),
            model: `${message.provider}/${message.model}`,
            responseModel: message.responseModel,
            responseId: message.responseId,
            stopReason: message.stopReason,
            errorMessage: message.errorMessage,
            durationMs: message.durationMs,
            usage: message.usage,
            message,
          });
        },
      }),
    ],
  });
}
