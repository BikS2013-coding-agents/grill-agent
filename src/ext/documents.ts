import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, extname, join } from "node:path";
import { bool, obj, opt, str } from "@earendil-works/pi-schema";
import { defineExtension, defineTool, type Extension } from "@earendil-works/pi-durable";
import { readDocx } from "../lib/docx-read.js";
import { buildDocx } from "../lib/docx-write.js";
import { markdownToBlocks } from "../lib/markdown-docx.js";
import { bounded, text } from "../lib/output.js";
import { ZipArchive } from "../lib/zip.js";
import { conversationFolder, resolveIn, writablePath } from "./folder.js";

const MAX_BYTES = 50 * 1024 * 1024;
const TEXT_EXT = new Set([".md", ".markdown", ".txt"]);

/** `document_read` and `document_write`: Markdown and Word (.docx), with no Office library. */
export function documentsExtension(dataDir: string): Extension {
  const tmpDir = join(dataDir, "tmp", "documents");

  const read = defineTool({
    name: "document_read",
    description:
      "Read a Markdown (.md, .markdown), plain-text (.txt) or Word (.docx) document. Word files come back as Markdown-like text: " +
      "headings as #, list items as -, tables as | rows |. Formatting and images are dropped. A relative path is resolved in the working folder.",
    parameters: obj({ path: str({ description: "Path of the document (absolute, or relative to the working folder)" }) }),
    replay: "safe",
    async execute(args, api, context) {
      const path = resolveIn(await conversationFolder(api, context), args.path);
      if (!existsSync(path)) throw new Error(`file not found: ${path}`);
      if (statSync(path).size > MAX_BYTES) throw new Error("the file is larger than 50 MB");
      const ext = extname(path).toLowerCase();
      let body: string;
      if (ext === ".docx") body = readDocx(new ZipArchive(readFileSync(path)));
      else if (TEXT_EXT.has(ext)) body = readFileSync(path, "utf8");
      else throw new Error(`unsupported document type "${ext}": use .md, .markdown, .txt or .docx (the old binary .doc is not supported)`);
      return bounded(body === "" ? "(the document has no text)" : `# ${path}\n\n${body}`, tmpDir, "document");
    },
  });

  const write = defineTool({
    name: "document_write",
    description:
      "Create a document in the working folder from Markdown content. The format follows the extension of path: .md writes the Markdown as is; " +
      ".docx converts it to a Word document (headings #-###, paragraphs, - bullets, 1. numbered lists, | tables |, --- page breaks, **bold**, *italic*). " +
      "Refuses to replace an existing file unless overwrite is true. For GLOSSARY.md and ADRs prefer write/edit, which keep the file's exact text.",
    parameters: obj({
      path: str({ description: "Path of the new document, ending in .md or .docx (relative paths are inside the working folder)" }),
      content: str({ description: "The document, in Markdown" }),
      overwrite: opt(bool({ description: "Replace an existing file" })),
    }),
    executionMode: "sequential",
    async execute(args, api, context) {
      const path = writablePath(await conversationFolder(api, context), args.path);
      const ext = extname(path).toLowerCase();
      if (ext !== ".md" && ext !== ".docx") throw new Error("path must end in .md or .docx");
      if (existsSync(path) && args.overwrite !== true) throw new Error(`${path} already exists; pass overwrite: true to replace it, or choose another name`);
      mkdirSync(dirname(path), { recursive: true });
      if (ext === ".md") {
        writeFileSync(path, args.content.endsWith("\n") ? args.content : `${args.content}\n`, "utf8");
        return text(`Wrote ${path} (Markdown, ${args.content.length} characters).`);
      }
      const blocks = markdownToBlocks(args.content);
      if (blocks.length === 0) throw new Error("content has no text to write");
      const data = buildDocx(blocks);
      writeFileSync(path, data);
      return text(`Wrote ${path} (Word, ${data.length} bytes, ${blocks.length} block(s)).`);
    },
  });

  return defineExtension({ name: "documents", tools: [read, write] });
}
