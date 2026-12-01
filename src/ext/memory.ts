import type { Context } from "@earendil-works/chord/context";
import { arr, obj, opt, str } from "@earendil-works/pi-schema";
import { defineExtension, defineTool, section, type Extension, type Tx } from "@earendil-works/pi-durable";
import { text } from "../lib/output.js";
import { MEMORY_LOG_LIMIT, MemoryDoc, MemoryLogDoc, type MemoryItem } from "../state.js";

/** How many memories the system prompt lists; the rest are found with memory_search. */
const PROMPT_ITEMS = 40;

async function log(tx: Tx, conversationId: number, op: string, detail: string, now: number): Promise<void> {
  const doc = await tx.doc(MemoryLogDoc);
  doc.events.push({ at: now, conversationId, op, detail: detail.slice(0, 300) });
  if (doc.events.length > MEMORY_LOG_LIMIT) doc.events.splice(0, doc.events.length - MEMORY_LOG_LIMIT);
}

function words(s: string): string[] {
  return s.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").split(/[^\p{L}\p{N}]+/u).filter((w) => w.length > 1);
}

/** Keyword relevance: the share of query words found in the item's text and tags (prefix matches count half). */
export function score(item: Pick<MemoryItem, "text" | "tags">, query: string): number {
  const q = words(query);
  if (q.length === 0) return 0;
  const hay = words(`${item.text} ${item.tags.join(" ")}`);
  let s = 0;
  for (const w of q) {
    if (hay.includes(w)) s += 1;
    else if (hay.some((h) => h.startsWith(w) || w.startsWith(h))) s += 0.5;
  }
  return s / q.length;
}

const line = (m: MemoryItem): string => `[${m.id}] ${m.text}${m.tags.length ? `  (tags: ${m.tags.join(", ")})` : ""}`;

/**
 * Long-term memory shared by every conversation: a session document in the agent's store, so it is durable and
 * committed like the transcript. Every read and write is also logged for the Memory tab.
 */
export function memoryExtension(): Extension {
  const save = defineTool({
    name: "memory_save",
    description: "Save a durable fact to long-term memory (shared by all conversations): who the user is, their projects, preferences, standing decisions. One fact per call, self-contained.",
    parameters: obj({ text: str({ description: "The fact, self-contained" }), tags: opt(arr(str(), { description: "A few keywords" })) }),
    executionMode: "sequential",
    async execute(args, api, context) {
      const now = api.now();
      const id = await api.commit(async (tx) => {
        const doc = await tx.doc(MemoryDoc);
        const id = `m${doc.nextId++}`;
        doc.items[id] = { id, text: args.text.trim(), tags: args.tags ?? [], conversationId: Number(api.conversationId), createdAt: now, updatedAt: now };
        await log(tx, Number(api.conversationId), "save", `${id}: ${args.text}`, now);
        return id;
      }, context);
      return text(`Saved as ${id}.`);
    },
  });

  const update = defineTool({
    name: "memory_update",
    description: "Replace the text (and optionally the tags) of a memory, by its id.",
    parameters: obj({ id: str(), text: str(), tags: opt(arr(str())) }),
    executionMode: "sequential",
    async execute(args, api, context) {
      const now = api.now();
      await api.commit(async (tx) => {
        const doc = await tx.doc(MemoryDoc);
        const item = doc.items[args.id];
        if (item === undefined) throw new Error(`no memory with id ${args.id}`);
        item.text = args.text.trim();
        if (args.tags !== undefined) item.tags = args.tags;
        item.updatedAt = now;
        await log(tx, Number(api.conversationId), "update", `${args.id}: ${args.text}`, now);
      }, context);
      return text(`Updated ${args.id}.`);
    },
  });

  const remove = defineTool({
    name: "memory_delete",
    description: "Delete a memory that is wrong or no longer true, by its id.",
    parameters: obj({ id: str() }),
    executionMode: "sequential",
    async execute(args, api, context) {
      const now = api.now();
      await api.commit(async (tx) => {
        const doc = await tx.doc(MemoryDoc);
        if (doc.items[args.id] === undefined) throw new Error(`no memory with id ${args.id}`);
        delete doc.items[args.id];
        await log(tx, Number(api.conversationId), "delete", args.id, now);
      }, context);
      return text(`Deleted ${args.id}.`);
    },
  });

  const search = defineTool({
    name: "memory_search",
    description: "Search long-term memory by keywords. Returns the best matches with their ids.",
    parameters: obj({ query: str() }),
    async execute(args, api, context) {
      const doc = await api.snapshot(MemoryDoc, context);
      const hits = Object.values(doc?.items ?? {})
        .map((m) => ({ m, s: score(m, args.query) }))
        .filter((h) => h.s > 0)
        .sort((a, b) => b.s - a.s || b.m.updatedAt - a.m.updatedAt)
        .slice(0, 15);
      await api.commit((tx) => log(tx, Number(api.conversationId), "search", `${args.query} → ${hits.length} hit(s)`, api.now()), context);
      return text(hits.length === 0 ? "No memory matches." : hits.map((h) => line(h.m as MemoryItem)).join("\n"));
    },
  });

  return defineExtension({
    name: "memory",
    tools: [save, update, remove, search],
    sections: [
      section("long-term-memory", async (input, context: Context) => {
        const doc = await input.read.snapshot(MemoryDoc, context);
        const items = Object.values(doc?.items ?? {}).sort((a, b) => b.updatedAt - a.updatedAt);
        if (items.length === 0) return "Long-term memory is empty.";
        const shown = items.slice(0, PROMPT_ITEMS).map((m) => line(m as MemoryItem));
        const more = items.length > PROMPT_ITEMS ? `\n(${items.length - PROMPT_ITEMS} older memories: use memory_search)` : "";
        return `${items.length} memories, newest first:\n${shown.join("\n")}${more}`;
      }),
    ],
  });
}
