import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const MAX_INLINE_CHARS = 24_000;

export type ToolText = { output: [{ type: "text"; text: string }] };

export function text(value: string): ToolText {
  return { output: [{ type: "text", text: value }] };
}

/**
 * A tool result that may be long: up to MAX_INLINE_CHARS go to the model, and the whole text is saved
 * to a file it can page through with the read tool.
 */
export function bounded(value: string, tmpDir: string, label: string): ToolText {
  if (value.length <= MAX_INLINE_CHARS) return text(value);
  mkdirSync(tmpDir, { recursive: true });
  const file = join(tmpDir, `${label}-${createHash("sha1").update(value).digest("hex").slice(0, 12)}.txt`);
  writeFileSync(file, value, "utf8");
  return text(`${value.slice(0, MAX_INLINE_CHARS)}\n\n[truncated: ${value.length} characters in total; the full text is saved at ${file} — read it with the read tool (offset/limit)]`);
}
