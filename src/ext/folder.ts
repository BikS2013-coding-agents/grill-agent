import type { Context } from "@earendil-works/chord/context";
import type { ConversationId, DocumentReader } from "@earendil-works/pi-durable";
import { isAbsolute, resolve } from "node:path";
import { expandHome } from "../config.js";
import { isInside } from "../lib/paths.js";
import { FolderDoc } from "../state.js";

/** The working folder of the conversation a tool or hook runs in. */
export async function conversationFolder(api: { readonly conversationId: ConversationId } & DocumentReader, context: Context): Promise<string> {
  const doc = await api.snapshot(FolderDoc, api.conversationId, context);
  if (doc === undefined || doc.path === "") throw new Error("this conversation has no working folder");
  return doc.path;
}

/** A path the model gave, resolved against the working folder. */
export function resolveIn(folder: string, raw: string): string {
  const p = expandHome(raw.trim());
  return isAbsolute(p) ? resolve(p) : resolve(folder, p);
}

/** A path the model may write: inside the working folder only. */
export function writablePath(folder: string, raw: string): string {
  const p = resolveIn(folder, raw);
  if (!isInside(p, [folder])) throw new Error(`refused: ${p} is outside the conversation's working folder (${folder})`);
  return p;
}
