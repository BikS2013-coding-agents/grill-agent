#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import { createRegistry, Harness, type HarnessSettings } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { applyEnvAliases, ConfigError, loadSettings, PROJECT_DIR, SETTINGS_FILE, type ProviderSetting, type Settings } from "./config.js";
import { documentsExtension } from "./ext/documents.js";
import { filesExtension } from "./ext/files.js";
import { checkSkillFiles, grillExtension } from "./ext/grill.js";
import { memoryExtension } from "./ext/memory.js";
import { webExtension } from "./ext/web.js";
import { buildModels } from "./models.js";
import { Host } from "./server.js";
import { traceExtension, TraceStore } from "./trace.js";

const ctx: Context = BACKGROUND_CONTEXT;
const log = (msg: string): void => console.log(`[${new Date().toISOString()}] ${msg}`);

const USAGE = `grill-agent — the grill-with-docs skill as a pi-durable agent with a web front end

  node dist/src/main.js serve        start the agent and its web page
  node dist/src/main.js check        validate config/settings.json and send one tiny request per configured provider
  node dist/src/main.js configure    write config/settings.json from the API keys found in this environment
                                     (refuses to overwrite; add --force to replace it)
`;

async function prepare(): Promise<{ settings: Settings; built: Awaited<ReturnType<typeof buildModels>> }> {
  const settings = loadSettings();
  applyEnvAliases(settings);
  checkSkillFiles(settings.skillsRoot);
  if (process.env[settings.webSearch.apiKeyEnv] === undefined || process.env[settings.webSearch.apiKeyEnv] === "") {
    throw new ConfigError([`${settings.webSearch.apiKeyEnv} is not set (web search key, webSearch.apiKeyEnv)`]);
  }
  const built = await buildModels(settings);
  return { settings, built };
}

async function serve(): Promise<void> {
  const { settings, built } = await prepare();
  mkdirSync(settings.dataDir, { recursive: true });
  const traces = new TraceStore(join(settings.dataDir, "traces"));

  const registry = createRegistry();
  registry.install(grillExtension(settings.skillsRoot));
  registry.install(memoryExtension());
  registry.install(filesExtension(settings.bash));
  registry.install(documentsExtension(settings.dataDir));
  registry.install(webExtension(settings.webSearch.apiKeyEnv, settings.dataDir));
  registry.install(traceExtension(traces));

  const harnessSettings: HarnessSettings = {
    compaction: { enabled: true, reserveTokens: settings.compaction.reserveTokens, keepRecentTokens: settings.compaction.keepRecentTokens },
    toolExecution: "parallel",
    afterFailedRun: "continue",
  };
  const storage = await openNodeSqliteStorage(join(settings.dataDir, "state.sqlite"));
  const harness = await Harness.open(
    storage,
    {
      models: built.models,
      registry,
      settings: harnessSettings,
      identity: { attribution: { name: "grill-agent", url: "http://localhost" } },
      env: ({ cwd }) => {
        if (cwd === undefined) throw new Error("this conversation has no working folder");
        return new NodeExecutionEnv({ cwd });
      },
      onReport: (report) => log(`harness report: ${report.kind}${"error" in report ? ` — ${String((report.error as Error)?.message ?? report.error)}` : ""}`),
    },
    ctx,
  );
  harness.resume(); // runs a previous process left unfinished continue here

  const host = new Host({ settings, harness, models: built.models, providers: built.options, traces, log });
  await host.start();
  log(`grill-agent listening on ${host.origin} (pid ${process.pid}); ${built.options.length} provider(s): ${built.options.map((p) => p.id).join(", ")}`);

  let stopping = false;
  const stop = async (why: string): Promise<void> => {
    if (stopping) return;
    stopping = true;
    log(`${why}: shutting down (unfinished work resumes on the next start)`);
    await host.stop();
    await harness.close(ctx);
    process.exit(0);
  };
  process.once("SIGINT", () => void stop("SIGINT"));
  process.once("SIGTERM", () => void stop("SIGTERM"));
  void harness.closed.then((end) => {
    if (!stopping) {
      log(`harness closed unexpectedly: ${end.kind}`);
      process.exit(1);
    }
  });
}

async function check(): Promise<void> {
  const { settings, built } = await prepare();
  console.log(`config/settings.json OK — default model ${settings.defaultModel.provider}/${settings.defaultModel.modelId}`);
  let failed = 0;
  for (const p of built.options) {
    const model = built.models.getModel(p.id, p.defaultModelId)!;
    const started = Date.now();
    try {
      const answer = await built.models.complete(model, { messages: [{ role: "user", content: "Reply with the single word OK.", timestamp: Date.now() }] }, { signal: AbortSignal.timeout(90_000), maxTokens: 64 } as never);
      const textOut = answer.content.map((c) => (c.type === "text" ? c.text : "")).join("").trim();
      if (answer.stopReason === "error" || answer.stopReason === "aborted") throw new Error(answer.errorMessage ?? answer.stopReason);
      console.log(`  ✔ ${p.id}/${p.defaultModelId}  ${Date.now() - started} ms  "${textOut.slice(0, 40)}"  (${p.models.length} model(s) offered)`);
    } catch (e) {
      failed++;
      console.log(`  ✘ ${p.id}/${p.defaultModelId}  ${(e as Error).message.slice(0, 300)}`);
    }
  }
  if (failed > 0) {
    console.log(`${failed} provider(s) failed. Fix their keys or deployments, or remove them from ${SETTINGS_FILE}.`);
    process.exitCode = 1;
  }
}

/** Preferred default model per provider when the configure command writes the settings; the rest of the catalog stays selectable. */
const PREFERRED: Record<string, string> = {
  anthropic: "claude-sonnet-5-5",
  openai: "gpt-6.2-sol",
  google: "gemini-3.8-flash",
  deepseek: "deepseek-v4-pro",
  fireworks: "accounts/fireworks/routers/kimi-latest",
  groq: "openai/gpt-oss-120b",
  xai: "grok-4.7",
  openrouter: "~anthropic/claude-sonnet-latest",
  mistral: "mistral-large-latest",
};

async function configure(force: boolean): Promise<void> {
  if (existsSync(SETTINGS_FILE) && !force) throw new ConfigError([`${SETTINGS_FILE} exists; pass --force to replace it`]);
  const aliases: Record<string, string> = {};
  process.env.AZURE_OPENAI_API_VERSION = "v1"; // pi-ai's Azure provider speaks /openai/v1
  if (!process.env.XAI_API_KEY && process.env.GROK_API_KEY) {
    aliases.XAI_API_KEY = "GROK_API_KEY";
    process.env.XAI_API_KEY = process.env.GROK_API_KEY;
  }
  const models = builtinModels();
  const providers: ProviderSetting[] = [];
  const notes: string[] = [];
  for (const p of models.getProviders()) {
    const catalog = models.getModels(p.id);
    if (catalog.length === 0) continue; // classifier- or image-only providers (e.g. typesafe)
    if (!(await models.checkAuth(p.id).catch(() => false))) continue;
    let only: string[] | null = null;
    if (p.id === "azure") {
      // Azure answers only for models that have a deployment: offer the ones the deployment map names.
      const mapped = (process.env.AZURE_OPENAI_DEPLOYMENT_NAME_MAP ?? "").split(",").map((x) => x.split("=")[0]!.trim()).filter((id) => catalog.some((m) => m.id === id));
      if (mapped.length === 0) {
        notes.push("azure: skipped — AZURE_OPENAI_DEPLOYMENT_NAME_MAP names no catalog model");
        continue;
      }
      only = mapped;
    }
    const offered = only ?? catalog.map((m) => m.id);
    const preferred = PREFERRED[p.id];
    const defaultModelId = preferred !== undefined && offered.includes(preferred) ? preferred : offered[0]!;
    if (preferred === undefined || !offered.includes(preferred)) notes.push(`${p.id}: default model set to ${defaultModelId} — change it in the settings if you prefer another`);
    providers.push({ id: p.id, kind: "builtin", defaultModelId, models: only });
  }
  if (process.env.LITELLM_API_BASE) {
    providers.push({
      id: "litellm",
      kind: "openai-compatible",
      name: "LiteLLM",
      baseUrlEnv: "LITELLM_API_BASE",
      apiKeyEnv: process.env.LITELLM_API_KEY ? "LITELLM_API_KEY" : null,
      models: null,
      contextWindow: 128000,
      maxTokens: 16000,
      defaultModelId: "SET-ME",
    });
    notes.push("litellm: set defaultModelId to one of the models your LiteLLM proxy lists (npm run check shows the list error if it is wrong)");
  }
  if (providers.length === 0) throw new ConfigError(["no LLM API key found in this environment"]);
  const first = providers.find((p) => p.id === "anthropic") ?? providers.find((p) => p.id === "openai") ?? providers[0]!;
  const settings = {
    server: { host: "127.0.0.1", port: 4517 },
    dataDir: "./data",
    skillsRoot: join(homedir(), "coding-agents/3rdPartySkills/MattPockock-skills/skills"),
    workspaceRoot: join(homedir(), "grill-workspaces"),
    defaultModel: { provider: first.id, modelId: first.defaultModelId },
    thinkingLevel: "medium",
    envAliases: aliases,
    envOverrides: providers.some((p) => p.id === "azure") ? { AZURE_OPENAI_API_VERSION: "v1" } : {},
    providers,
    webSearch: { provider: "tavily", apiKeyEnv: "TAVILY_API_KEY" },
    bash: { defaultSeconds: 60, maxSeconds: 300 },
    compaction: { reserveTokens: 16384, keepRecentTokens: 20000 },
  };
  mkdirSync(dirname(SETTINGS_FILE), { recursive: true });
  writeFileSync(SETTINGS_FILE, `${JSON.stringify(settings, null, 2)}\n`, "utf8");
  console.log(`Wrote ${SETTINGS_FILE} with ${providers.length} provider(s): ${providers.map((p) => p.id).join(", ")}`);
  for (const n of notes) console.log(`  note: ${n}`);
  console.log("No API key values were written: the agent reads them from the environment at start.");
}

async function main(): Promise<void> {
  const [command, ...rest] = process.argv.slice(2);
  if (command === "serve") return serve();
  if (command === "check") return check();
  if (command === "configure") return configure(rest.includes("--force"));
  if (command === "version") {
    console.log((JSON.parse(readFileSync(join(PROJECT_DIR, "package.json"), "utf8")) as { version: string }).version);
    return;
  }
  process.stdout.write(USAGE);
  if (command !== undefined && command !== "help") process.exitCode = 2;
}

main().catch((e: unknown) => {
  console.error(e instanceof ConfigError ? e.message : (e as Error).stack ?? String(e));
  process.exit(1);
});
