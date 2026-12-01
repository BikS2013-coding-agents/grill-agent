import { createProvider, envApiKeyAuth, type Model, type MutableModels } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import { ConfigError, requireEnv, type CompatibleProviderSetting, type Settings } from "./config.js";

/** One entry of the model dropdown. */
export interface ModelOption {
  readonly id: string;
  readonly name: string;
  readonly contextWindow: number;
  readonly reasoning: boolean;
  readonly vision: boolean;
  readonly costIn: number;
  readonly costOut: number;
}

export interface ProviderOption {
  readonly id: string;
  readonly name: string;
  readonly defaultModelId: string;
  readonly models: readonly ModelOption[];
}

function withV1(base: string): string {
  const b = base.replace(/\/+$/, "");
  return /\/v\d+$/.test(b) ? b : `${b}/v1`;
}

async function discoverModels(baseUrl: string, key: string | undefined, label: string): Promise<string[]> {
  const res = await fetch(`${baseUrl}/models`, {
    headers: key === undefined ? {} : { authorization: `Bearer ${key}` },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new ConfigError([`${label}: GET ${baseUrl}/models answered HTTP ${res.status}`]);
  const body = (await res.json()) as { data?: { id?: unknown }[] };
  const ids = (body.data ?? []).map((m) => m.id).filter((id): id is string => typeof id === "string");
  if (ids.length === 0) throw new ConfigError([`${label}: ${baseUrl}/models lists no models`]);
  return ids.sort();
}

async function compatibleProvider(p: CompatibleProviderSetting) {
  const baseUrl = withV1(requireEnv(p.baseUrlEnv, `base URL of provider ${p.id}`));
  const key = p.apiKeyEnv === null ? undefined : requireEnv(p.apiKeyEnv, `API key of provider ${p.id}`);
  const ids = p.models ?? (await discoverModels(baseUrl, key, `provider ${p.id}`));
  const models: Model<"openai-completions">[] = ids.map((id) => ({
    id,
    name: id,
    api: "openai-completions",
    provider: p.id,
    baseUrl,
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: p.contextWindow,
    maxTokens: p.maxTokens,
    compat: { supportsDeveloperRole: false, supportsReasoningEffort: false },
  }));
  return createProvider({
    id: p.id,
    name: p.name,
    baseUrl,
    auth: { apiKey: p.apiKeyEnv === null ? { name: p.name, resolve: async () => ({ auth: {} }) } : envApiKeyAuth(`${p.name} API key`, [p.apiKeyEnv]) },
    models,
    api: openAICompletionsApi(),
  });
}

/**
 * The model collection the agent runs with: every pi-ai built-in provider (so a conversation stored with any of
 * them still resolves) plus the OpenAI-compatible endpoints of the settings. Every provider the settings list must
 * have credentials and know its default model; a missing one stops the start, it is never skipped silently.
 */
export async function buildModels(settings: Settings): Promise<{ models: MutableModels; options: ProviderOption[] }> {
  const models = builtinModels();
  const problems: string[] = [];
  for (const p of settings.providers) {
    if (p.kind === "openai-compatible") {
      try {
        models.setProvider(await compatibleProvider(p));
      } catch (e) {
        problems.push(...(e instanceof ConfigError ? e.problems : [`provider ${p.id}: ${(e as Error).message}`]));
      }
    }
  }
  const options: ProviderOption[] = [];
  for (const p of settings.providers) {
    const provider = models.getProvider(p.id);
    if (provider === undefined) {
      problems.push(`provider "${p.id}" is not a pi-ai provider (kind "builtin") and could not be created`);
      continue;
    }
    if (!(await models.checkAuth(p.id))) {
      problems.push(`provider "${p.id}" has no credentials in this environment (set its API key variable, or remove it from config/settings.json)`);
      continue;
    }
    const catalog = models.getModels(p.id);
    const wanted = p.kind === "builtin" ? p.models : null;
    for (const id of wanted ?? []) if (!catalog.some((m) => m.id === id)) problems.push(`provider "${p.id}": model "${id}" in its models list is not in the catalog`);
    const list = wanted === null ? catalog : catalog.filter((m) => wanted.includes(m.id));
    if (!list.some((m) => m.id === p.defaultModelId)) problems.push(`provider "${p.id}": defaultModelId "${p.defaultModelId}" is not one of its offered models`);
    options.push({
      id: p.id,
      name: provider.name ?? p.id,
      defaultModelId: p.defaultModelId,
      models: list
        .map((m) => ({
          id: m.id,
          name: m.name,
          contextWindow: m.contextWindow,
          reasoning: m.reasoning,
          vision: m.input.includes("image"),
          costIn: m.cost.input,
          costOut: m.cost.output,
        }))
        .sort((a, b) => a.name.localeCompare(b.name)),
    });
  }
  if (!models.getModel(settings.defaultModel.provider, settings.defaultModel.modelId)) {
    problems.push(`defaultModel ${settings.defaultModel.provider}/${settings.defaultModel.modelId} is not in the catalog`);
  }
  if (problems.length > 0) throw new ConfigError(problems);
  return { models, options };
}
