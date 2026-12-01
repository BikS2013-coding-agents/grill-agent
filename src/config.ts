import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** The project folder (the one holding package.json), whether running from src/ or dist/src/. */
export const PROJECT_DIR = (() => {
  let dir = dirname(fileURLToPath(import.meta.url));
  while (!existsSync(join(dir, "package.json"))) {
    const up = dirname(dir);
    if (up === dir) throw new Error("cannot find the project folder (no package.json above the program)");
    dir = up;
  }
  return dir;
})();

export const SETTINGS_FILE = join(PROJECT_DIR, "config", "settings.json");

export class ConfigError extends Error {
  constructor(readonly problems: readonly string[]) {
    super(`configuration problems:\n  - ${problems.join("\n  - ")}`);
  }
}

export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh";

/** A provider of the pi-ai catalog, used as is (its own env var names). */
export interface BuiltinProviderSetting {
  readonly id: string;
  readonly kind: "builtin";
  /** The model the dropdown proposes for this provider. */
  readonly defaultModelId: string;
  /** Model IDs to offer in the dropdown; null offers the provider's whole catalog. */
  readonly models: readonly string[] | null;
}

/** An OpenAI-compatible endpoint that pi-ai has no built-in provider for (LiteLLM, vLLM, Ollama...). */
export interface CompatibleProviderSetting {
  readonly id: string;
  readonly kind: "openai-compatible";
  readonly name: string;
  /** Env var holding the base URL (…/v1 is appended when missing). */
  readonly baseUrlEnv: string;
  /** Env var holding the API key; null for a keyless local server. */
  readonly apiKeyEnv: string | null;
  /** Model IDs to offer; null asks the endpoint's /models at startup. */
  readonly models: readonly string[] | null;
  readonly contextWindow: number;
  readonly maxTokens: number;
  readonly defaultModelId: string;
}

export type ProviderSetting = BuiltinProviderSetting | CompatibleProviderSetting;

export interface Settings {
  readonly server: { readonly host: string; readonly port: number };
  /** Where the agent keeps its state (SQLite store, LLM traces, temp files). */
  readonly dataDir: string;
  /** The `skills` folder of the mattpocock/skills repository. */
  readonly skillsRoot: string;
  /** Proposed parent folder for a new conversation's working folder. */
  readonly workspaceRoot: string;
  readonly defaultModel: { readonly provider: string; readonly modelId: string };
  readonly thinkingLevel: ThinkingLevel;
  /** pi-ai variable ← variable that really holds the value on this machine (e.g. XAI_API_KEY ← GROK_API_KEY). */
  readonly envAliases: Readonly<Record<string, string>>;
  /** Values set for this process only, over the shell's (e.g. AZURE_OPENAI_API_VERSION=v1 for pi-ai's /openai/v1 API). Never secrets. */
  readonly envOverrides: Readonly<Record<string, string>>;
  readonly providers: readonly ProviderSetting[];
  readonly webSearch: { readonly provider: "tavily"; readonly apiKeyEnv: string };
  readonly bash: { readonly defaultSeconds: number; readonly maxSeconds: number };
  readonly compaction: { readonly reserveTokens: number; readonly keepRecentTokens: number };
}

const THINKING = new Set(["off", "minimal", "low", "medium", "high", "xhigh"]);

export function expandHome(p: string): string {
  return p === "~" ? homedir() : p.startsWith("~/") ? join(homedir(), p.slice(2)) : p;
}

function absolute(p: string): string {
  const e = expandHome(p);
  return isAbsolute(e) ? resolve(e) : resolve(PROJECT_DIR, e);
}

/**
 * Reads config/settings.json. Every field is required: a missing or malformed value is an error that names it,
 * never a silent default.
 */
export function loadSettings(file = SETTINGS_FILE): Settings {
  if (!existsSync(file)) throw new ConfigError([`${file} does not exist; create it with "npm run configure"`]);
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch (e) {
    throw new ConfigError([`${file} is not valid JSON: ${(e as Error).message}`]);
  }
  return parseSettings(raw);
}

export function parseSettings(raw: unknown): Settings {
  const problems: string[] = [];
  const obj = (v: unknown, what: string): Record<string, unknown> => {
    if (typeof v !== "object" || v === null || Array.isArray(v)) {
      problems.push(`${what} must be an object`);
      return {};
    }
    return v as Record<string, unknown>;
  };
  const str = (o: Record<string, unknown>, k: string, what: string): string => {
    const v = o[k];
    if (typeof v !== "string" || v.trim() === "") {
      problems.push(`${what}.${k} is required (a non-empty string)`);
      return "";
    }
    return v;
  };
  const int = (o: Record<string, unknown>, k: string, what: string, min: number): number => {
    const v = o[k];
    if (typeof v !== "number" || !Number.isInteger(v) || v < min) {
      problems.push(`${what}.${k} is required (an integer >= ${min})`);
      return min;
    }
    return v;
  };

  const root = obj(raw, "settings");
  const server = obj(root.server, "server");
  const model = obj(root.defaultModel, "defaultModel");
  const web = obj(root.webSearch, "webSearch");
  const bash = obj(root.bash, "bash");
  const compaction = obj(root.compaction, "compaction");
  const aliasesRaw = obj(root.envAliases, "envAliases");
  const envAliases: Record<string, string> = {};
  for (const [k, v] of Object.entries(aliasesRaw)) {
    if (typeof v !== "string" || v === "") problems.push(`envAliases.${k} must name an environment variable`);
    else envAliases[k] = v;
  }
  const overridesRaw = obj(root.envOverrides, "envOverrides");
  const envOverrides: Record<string, string> = {};
  for (const [k, v] of Object.entries(overridesRaw)) {
    if (typeof v !== "string") problems.push(`envOverrides.${k} must be a string`);
    else if (/(KEY|TOKEN|SECRET|PASSWORD)/i.test(k)) problems.push(`envOverrides.${k}: secrets do not belong in the settings file; set them in the environment`);
    else envOverrides[k] = v;
  }
  const thinkingLevel = str(root, "thinkingLevel", "settings");
  if (thinkingLevel !== "" && !THINKING.has(thinkingLevel)) problems.push(`thinkingLevel must be one of ${[...THINKING].join(", ")}`);
  if (web.provider !== "tavily") problems.push(`webSearch.provider must be "tavily"`);

  const providers: ProviderSetting[] = [];
  if (!Array.isArray(root.providers) || root.providers.length === 0) problems.push("providers must be a non-empty array");
  else {
    root.providers.forEach((p, i) => {
      const o = obj(p, `providers[${i}]`);
      const what = `providers[${i}]`;
      if (o.kind === "builtin") {
        if (o.models !== null && !(Array.isArray(o.models) && o.models.every((m) => typeof m === "string"))) problems.push(`${what}.models must be null or an array of model IDs`);
        providers.push({ id: str(o, "id", what), kind: "builtin", defaultModelId: str(o, "defaultModelId", what), models: (o.models as string[] | null) ?? null });
      } else if (o.kind === "openai-compatible") {
        const models = o.models;
        if (models !== null && !(Array.isArray(models) && models.every((m) => typeof m === "string"))) problems.push(`${what}.models must be null or an array of model IDs`);
        if (o.apiKeyEnv !== null && typeof o.apiKeyEnv !== "string") problems.push(`${what}.apiKeyEnv must be an env var name or null`);
        providers.push({
          id: str(o, "id", what),
          kind: "openai-compatible",
          name: str(o, "name", what),
          baseUrlEnv: str(o, "baseUrlEnv", what),
          apiKeyEnv: (o.apiKeyEnv as string | null) ?? null,
          models: (models as string[] | null) ?? null,
          contextWindow: int(o, "contextWindow", what, 1024),
          maxTokens: int(o, "maxTokens", what, 256),
          defaultModelId: str(o, "defaultModelId", what),
        });
      } else problems.push(`${what}.kind must be "builtin" or "openai-compatible"`);
    });
  }

  const settings: Settings = {
    server: { host: str(server, "host", "server"), port: int(server, "port", "server", 1) },
    dataDir: absolute(str(root, "dataDir", "settings")),
    skillsRoot: absolute(str(root, "skillsRoot", "settings")),
    workspaceRoot: absolute(str(root, "workspaceRoot", "settings")),
    defaultModel: { provider: str(model, "provider", "defaultModel"), modelId: str(model, "modelId", "defaultModel") },
    thinkingLevel: thinkingLevel as ThinkingLevel,
    envAliases,
    envOverrides,
    providers,
    webSearch: { provider: "tavily", apiKeyEnv: str(web, "apiKeyEnv", "webSearch") },
    bash: { defaultSeconds: int(bash, "defaultSeconds", "bash", 1), maxSeconds: int(bash, "maxSeconds", "bash", 1) },
    compaction: { reserveTokens: int(compaction, "reserveTokens", "compaction", 0), keepRecentTokens: int(compaction, "keepRecentTokens", "compaction", 0) },
  };
  if (settings.server.host !== "127.0.0.1" && settings.server.host !== "localhost" && settings.server.host !== "::1") {
    problems.push("server.host must be a loopback address (127.0.0.1, localhost or ::1): the agent writes files and spends your API keys");
  }
  if (!settings.providers.some((p) => p.id === settings.defaultModel.provider)) problems.push(`defaultModel.provider "${settings.defaultModel.provider}" is not in providers`);
  if (problems.length > 0) throw new ConfigError(problems);
  return settings;
}

/**
 * Applies envOverrides, then envAliases (the pi-ai variable gets the value of the variable that holds it).
 * An alias whose source is unset is an error.
 */
export function applyEnvAliases(settings: Settings): void {
  for (const [k, v] of Object.entries(settings.envOverrides)) process.env[k] = v;
  const problems: string[] = [];
  for (const [target, source] of Object.entries(settings.envAliases)) {
    const value = process.env[source];
    if (value === undefined || value === "") problems.push(`envAliases: ${target} should come from ${source}, which is not set`);
    else if (process.env[target] === undefined || process.env[target] === "") process.env[target] = value;
  }
  if (problems.length > 0) throw new ConfigError(problems);
}

export function requireEnv(name: string, why: string): string {
  const v = process.env[name];
  if (v === undefined || v.trim() === "") throw new ConfigError([`${name} is not set (${why})`]);
  return v;
}
