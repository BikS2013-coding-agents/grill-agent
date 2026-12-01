import { defineDoc } from "@earendil-works/pi-durable";

/**
 * The agent's own durable state, kept as pi-durable documents in the same SQLite file as the conversations.
 * pi-durable has no list of conversations and cannot delete one, so the sidebar reads this index; deleting a
 * conversation marks it deleted here (its transcript rows stay in the store).
 */

export interface ConversationInfo {
  [key: string]: string | number | boolean | null;
  id: number;
  title: string;
  /** Absolute working folder: GLOSSARY.md, docs/adr/ and the documents are written here. */
  folder: string;
  createdAt: number;
  updatedAt: number;
  deleted: boolean;
}

export const ConversationIndexDoc = defineDoc<{ conversations: { [id: string]: ConversationInfo } }>({
  kind: "grill.conversations",
  version: 1,
  scope: "session",
  initial: () => ({ conversations: {} }),
  checkpointWhen: (_v, _ops, info) => info.deltasSinceBase >= 100,
});

/** The working folder of one conversation, read by its tools and its system prompt. */
export const FolderDoc = defineDoc<{ path: string }>({
  kind: "grill.folder",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "current",
  initial: () => ({ path: "" }),
  checkpointWhen: () => true,
});

/** One item of the agent's long-term memory, shared by every conversation. */
export interface MemoryItem {
  [key: string]: string | number | null | string[];
  id: string;
  text: string;
  tags: string[];
  /** Conversation that saved it. */
  conversationId: number;
  createdAt: number;
  updatedAt: number;
}

export const MemoryDoc = defineDoc<{ items: { [id: string]: MemoryItem }; nextId: number }>({
  kind: "grill.memory",
  version: 1,
  scope: "session",
  initial: () => ({ items: {}, nextId: 1 }),
  checkpointWhen: (_v, _ops, info) => info.deltasSinceBase >= 50,
});

/** A read or write of the memory, for the Memory tab's activity list. */
export interface MemoryEvent {
  [key: string]: string | number | null;
  at: number;
  conversationId: number;
  op: string;
  detail: string;
}

export const MemoryLogDoc = defineDoc<{ events: MemoryEvent[] }>({
  kind: "grill.memory-log",
  version: 1,
  scope: "session",
  initial: () => ({ events: [] }),
  checkpointWhen: (_v, _ops, info) => info.deltasSinceBase >= 50,
});

export const MEMORY_LOG_LIMIT = 300;
