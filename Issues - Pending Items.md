# Issues - Pending Items

## Pending

1. **LiteLLM not configured.** `LITELLM_API_BASE` is set but `GET <base>/v1/models` returned an empty response on
   2026-12-01, so the provider was left out of `config/settings.json` (a configured provider that cannot list models
   stops the start). To add it: start the proxy, then add a `kind: "openai-compatible"` entry (see README) with a
   `defaultModelId` from its `/models`, and run `npm run check`.
2. **Not supported as providers:** `PERPLEXITY_API_KEY`, `AZURE_AI_INFERENCE_*` and `ANTHROPIC_FOUNDRY_API_KEY` have no
   pi-ai built-in provider. Azure AI Inference / Foundry endpoints that speak the OpenAI chat API can be added as
   `openai-compatible` entries with explicit `models`. `TYPESAFE_API_KEY` is a classifier provider (no chat models).
3. **No sub-agents.** The grilling skill asks to dispatch a sub-agent for fact-finding; this host tells the model to look
   facts up itself with its tools. A pi-durable child-conversation tool could restore the original behaviour.
4. **Conversation delete is a tombstone.** pi-durable 1.7.0 cannot delete a conversation; deleted ones are hidden and
   their trace file removed, but transcript rows remain in `data/state.sqlite`.
5. **Fireworks** timed out once (ETIMEDOUT) in `npm run check` on 2026-12-01 and passed on the run before; watch it.

## Dependency vetting log

- 2026-12-01 — `@earendil-works/pi-durable@1.7.0`, `pi-ai@1.7.0`, `chord@1.7.0`, `pi-schema@1.7.0` (latest on npm,
  pinned exactly; the API is marked experimental). `npm audit`: 0 vulnerabilities.
- 2026-12-01 — dev: `typescript@7.0.2`, `@types/node@22.20.7`. `npm audit`: 0 vulnerabilities.
- DOCX and ZIP handling is in-house (`src/lib/zip.ts`, `docx-*.ts`, ported from deck-agent): no Office library added.
