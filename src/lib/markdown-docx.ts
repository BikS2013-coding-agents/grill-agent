import type { DocBlock } from "./docx-write.js";

/**
 * Markdown → the blocks buildDocx writes. Covers what the agent writes: ATX headings (# to ###; deeper levels map
 * to 3), paragraphs, "-"/"*" bullets, "1." numbered lists, pipe tables, fenced code (kept as plain paragraphs),
 * block quotes and "---" page breaks are kept as text and a page break respectively. **bold** and *italic* pass
 * through to buildDocx, which renders them.
 */
export function markdownToBlocks(markdown: string): DocBlock[] {
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  const blocks: DocBlock[] = [];
  let paragraph: string[] = [];
  const flush = (): void => {
    if (paragraph.length > 0) blocks.push({ type: "paragraph", text: paragraph.join(" ").trim() });
    paragraph = [];
  };
  const inline = (s: string): string => s.replace(/`([^`]+)`/g, "$1").replace(/\[([^\]]+)\]\(([^)]+)\)/g, "$1 ($2)").replace(/__([^_]+)__/g, "**$1**");

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const trimmed = line.trim();
    if (trimmed === "") {
      flush();
      continue;
    }
    if (/^```/.test(trimmed)) {
      flush();
      const code: string[] = [];
      while (i + 1 < lines.length && !/^```/.test(lines[i + 1]!.trim())) code.push(lines[++i]!);
      i++; // closing fence
      if (code.length > 0) blocks.push({ type: "paragraph", text: code.join("\n") });
      continue;
    }
    const heading = /^(#{1,6})\s+(.*?)\s*#*$/.exec(trimmed);
    if (heading) {
      flush();
      blocks.push({ type: "heading", level: Math.min(3, heading[1]!.length), text: inline(heading[2]!) });
      continue;
    }
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      flush();
      blocks.push({ type: "page_break" });
      continue;
    }
    if (/^[-*+]\s+/.test(trimmed)) {
      flush();
      const items: string[] = [];
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i]!)) items.push(inline(lines[i++]!.trim().replace(/^[-*+]\s+(\[[ xX]\]\s+)?/, "")));
      i--;
      blocks.push({ type: "bullets", items });
      continue;
    }
    if (/^\d+[.)]\s+/.test(trimmed)) {
      flush();
      const items: string[] = [];
      while (i < lines.length && /^\s*\d+[.)]\s+/.test(lines[i]!)) items.push(inline(lines[i++]!.trim().replace(/^\d+[.)]\s+/, "")));
      i--;
      blocks.push({ type: "numbered", items });
      continue;
    }
    if (trimmed.startsWith("|")) {
      flush();
      const rows: string[][] = [];
      let header = false;
      while (i < lines.length && lines[i]!.trim().startsWith("|")) {
        const cells = lines[i]!.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => inline(c.trim()));
        if (cells.every((c) => /^:?-{2,}:?$/.test(c))) header = rows.length === 1;
        else rows.push(cells);
        i++;
      }
      i--;
      if (rows.length > 0) blocks.push({ type: "table", rows, header });
      continue;
    }
    paragraph.push(inline(trimmed.replace(/^>\s?/, "")));
  }
  flush();
  return blocks;
}
