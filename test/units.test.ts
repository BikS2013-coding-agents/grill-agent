import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ConfigError, parseSettings, PROJECT_DIR } from "../src/config.js";
import { filesExtension } from "../src/ext/files.js";
import { writablePath } from "../src/ext/folder.js";
import { score } from "../src/ext/memory.js";
import { readDocx } from "../src/lib/docx-read.js";
import { buildDocx } from "../src/lib/docx-write.js";
import { markdownToBlocks } from "../src/lib/markdown-docx.js";
import { ZipArchive } from "../src/lib/zip.js";
import { agentShellEnv } from "../src/shell-env.js";

const validSettings = () => ({
  server: { host: "127.0.0.1", port: 4517 },
  dataDir: "./data",
  skillsRoot: "/tmp/skills",
  workspaceRoot: "/tmp/ws",
  defaultModel: { provider: "openai", modelId: "gpt-x" },
  thinkingLevel: "medium",
  envAliases: {},
  envOverrides: {},
  providers: [{ id: "openai", kind: "builtin", defaultModelId: "gpt-x", models: null }],
  webSearch: { provider: "tavily", apiKeyEnv: "TAVILY_API_KEY" },
  bash: { defaultSeconds: 60, maxSeconds: 300 },
  compaction: { reserveTokens: 16384, keepRecentTokens: 20000 },
});

test("settings: a complete file parses", () => {
  assert.equal(parseSettings(validSettings()).server.port, 4517);
});

test("settings: config/settings.example.json is a valid settings file", () => {
  const example = JSON.parse(readFileSync(join(PROJECT_DIR, "config", "settings.example.json"), "utf8"));
  assert.equal(parseSettings(example).providers.length, 3);
});

test("settings: a missing field is an error, never a default", () => {
  const s: Record<string, unknown> = validSettings();
  delete s.workspaceRoot;
  assert.throws(() => parseSettings(s), (e: unknown) => e instanceof ConfigError && /workspaceRoot/.test(e.message));
});

test("settings: non-loopback host and secrets in envOverrides are refused", () => {
  assert.throws(() => parseSettings({ ...validSettings(), server: { host: "0.0.0.0", port: 1 } }), /loopback/);
  assert.throws(() => parseSettings({ ...validSettings(), envOverrides: { OPENAI_API_KEY: "x" } }), /secrets/);
});

test("write guard: inside the folder is allowed, outside and ../ escapes are refused", () => {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), "grill-")));
  assert.equal(writablePath(folder, "GLOSSARY.md"), join(folder, "GLOSSARY.md"));
  assert.equal(writablePath(folder, "docs/adr/0001-x.md"), join(folder, "docs/adr/0001-x.md"));
  assert.throws(() => writablePath(folder, "/tmp/grill-outside.md"), /outside/);
  assert.throws(() => writablePath(folder, "../escape.md"), /outside/);
});

test("markdown → docx → text keeps headings, lists and tables", () => {
  const md = "# Title\n\nIntro **bold** text.\n\n## Decisions\n\n- one\n- two\n\n1. first\n2. second\n\n| A | B |\n|---|---|\n| x | y |\n";
  const blocks = markdownToBlocks(md);
  assert.deepEqual(blocks.map((b) => b.type), ["heading", "paragraph", "heading", "bullets", "numbered", "table"]);
  const text = readDocx(new ZipArchive(buildDocx(blocks)));
  assert.match(text, /^# Title/m);
  assert.match(text, /^## Decisions/m);
  assert.match(text, /^- one/m);
  assert.match(text, /\| x \| y \|/);
});

test("write/edit beforeTool hook blocks paths outside the working folder", async () => {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), "grill-hook-")));
  const ext = filesExtension({ defaultSeconds: 5, maxSeconds: 10 });
  const handlers = (ext.hooks?.[0] as { handlers: { beforeTool: (call: unknown, api: unknown, ctx: unknown) => Promise<unknown> } }).handlers;
  const api = { conversationId: 1, snapshot: async () => ({ path: folder }) };
  const outside = (await handlers.beforeTool({ id: "c1", name: "write", arguments: { path: "/tmp/grill-guard-test.md", content: "x" } }, api, {})) as { block?: string };
  assert.match(outside.block ?? "", /^refused: .*outside the conversation's working folder/);
  const edit = (await handlers.beforeTool({ id: "c2", name: "edit", arguments: { path: "../x.md" } }, api, {})) as { block?: string };
  assert.match(edit.block ?? "", /^refused/);
  assert.equal(await handlers.beforeTool({ id: "c3", name: "write", arguments: { path: "GLOSSARY.md", content: "x" } }, api, {}), undefined);
  assert.equal(await handlers.beforeTool({ id: "c4", name: "read", arguments: { path: "/etc/hosts" } }, api, {}), undefined);
});

test("bash environment drops credentials", () => {
  const env = agentShellEnv({ PATH: "/bin", HOME: "/h", OPENAI_API_KEY: "x", GITHUB_TOKEN: "y", AZURE_OPENAI_BASE_URL: "z", DB_PASSWORD: "p" });
  assert.deepEqual(Object.keys(env).sort(), ["HOME", "PATH"]);
});

test("memory search scores keyword overlap, accents ignored", () => {
  const item = { text: "Ο χρήστης προτιμά απαντήσεις στα ελληνικά.", tags: ["language"] };
  assert.ok(score(item, "ελληνικα") > 0);
  assert.equal(score(item, "postgres"), 0);
});
