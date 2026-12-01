import { readFileSync } from "node:fs";
import { extname, posix } from "node:path";
import { ZipArchive } from "./zip.js";

/** Text out of Word, Excel and PowerPoint files (.docx, .xlsx, .pptx), read straight from their XML parts. */

export function decodeXml(s: string): string {
  return s
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h: string) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d: string) => String.fromCodePoint(Number(d)))
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

function attrOf(tag: string, name: string): string | undefined {
  const m = new RegExp(`(?:^|\\s)${name}="([^"]*)"`).exec(tag);
  return m ? decodeXml(m[1]!) : undefined;
}

/** Relationship id → target path, resolved against the part that owns the .rels file. */
function relationships(zip: ZipArchive, part: string): Map<string, { target: string; type: string }> {
  const rels = posix.join(posix.dirname(part), "_rels", `${posix.basename(part)}.rels`);
  const out = new Map<string, { target: string; type: string }>();
  if (!zip.has(rels)) return out;
  for (const m of zip.text(rels).matchAll(/<Relationship\s[^>]*>/g)) {
    const id = attrOf(m[0], "Id");
    const target = attrOf(m[0], "Target");
    if (!id || !target || attrOf(m[0], "TargetMode") === "External") continue;
    const resolved = target.startsWith("/") ? target.slice(1) : posix.normalize(posix.join(posix.dirname(part), target));
    out.set(id, { target: resolved, type: attrOf(m[0], "Type") ?? "" });
  }
  return out;
}

/* ---------- Word ---------- */

function wordParagraph(xml: string): string {
  let text = "";
  for (const m of xml.matchAll(/<w:t(?:\s[^>]*)?>([^<]*)<\/w:t>|<w:tab\/>|<w:br(?:\s[^>]*)?\/>|<w:cr\/>/g)) {
    if (m[1] !== undefined) text += decodeXml(m[1]);
    else text += m[0].startsWith("<w:tab") ? "\t" : "\n";
  }
  return text;
}

/** Style id → heading level. Style ids are localised ("berschrift1", "1"); the style's name is always "heading N". */
function headingStyles(zip: ZipArchive): Map<string, number> {
  const out = new Map<string, number>();
  if (!zip.has("word/styles.xml")) return out;
  for (const m of zip.text("word/styles.xml").matchAll(/<w:style\s[^>]*>[\s\S]*?<\/w:style>/g)) {
    const id = /w:styleId="([^"]+)"/.exec(m[0])?.[1];
    const name = /<w:name\s+w:val="([^"]+)"/.exec(m[0])?.[1]?.toLowerCase() ?? "";
    const level = /^heading ([1-6])$/.exec(name)?.[1];
    if (id && level) out.set(id, Number(level));
    else if (id && name === "title") out.set(id, 1);
  }
  return out;
}

function wordBlock(xml: string, headings: ReadonlyMap<string, number>): string {
  const text = wordParagraph(xml).trim();
  if (text === "") return "";
  const style = /<w:pStyle\s+w:val="([^"]+)"/.exec(xml)?.[1] ?? "";
  const level = headings.get(style);
  if (level !== undefined) return `${"#".repeat(level)} ${text}`;
  if (/<w:numPr>/.test(xml)) return `- ${text}`;
  return text;
}

export function readDocx(zip: ZipArchive): string {
  const xml = zip.text("word/document.xml");
  const body = /<w:body>([\s\S]*)<\/w:body>/.exec(xml)?.[1] ?? xml;
  const headings = headingStyles(zip);
  const out: string[] = [];
  // Top-level blocks in order: tables (rendered as rows of cells) and paragraphs.
  for (const m of body.matchAll(/<w:tbl>[\s\S]*?<\/w:tbl>|<w:p(?:\s[^>]*)?>[\s\S]*?<\/w:p>/g)) {
    const block = m[0];
    if (block.startsWith("<w:tbl>")) {
      for (const row of block.matchAll(/<w:tr(?:\s[^>]*)?>[\s\S]*?<\/w:tr>/g)) {
        const cells = [...row[0].matchAll(/<w:tc>[\s\S]*?<\/w:tc>/g)].map((c) =>
          [...c[0].matchAll(/<w:p(?:\s[^>]*)?>[\s\S]*?<\/w:p>/g)].map((p) => wordParagraph(p[0]).trim()).filter(Boolean).join(" / "),
        );
        out.push(`| ${cells.join(" | ")} |`);
      }
      out.push("");
    } else {
      const line = wordBlock(block, headings);
      if (line !== "") out.push(line);
    }
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

/* ---------- Excel ---------- */
