# grill-agent

The **grill-with-docs** skill (mattpocock/skills) as a durable agent on
[`@earendil-works/pi-durable`](https://www.npmjs.com/package/@earendil-works/pi-durable) 1.7.0, with a web front end.
It interviews you relentlessly about a plan or design, one round of numbered questions at a time, and writes
`GLOSSARY.md` and ADRs (`docs/adr/`) into the conversation's working folder as decisions settle.

## Run

```bash
npm install
npm run build
npm run configure      # once: writes config/settings.json from the API keys in your environment
npm run check          # one-word test request to every configured provider
npm start              # http://127.0.0.1:4517
```

Run these from a terminal whose environment has your API keys (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, …). Key values are
never written to disk: the settings name the providers; the keys are read from the environment at start.

## What the page has

| Area | What it does |
|---|---|
| Sidebar | Conversations, newest first. Click to continue one; ✎ renames; 🗑 deletes (click twice). Collapse/expand with ⟨ / ☰ or Ctrl+B; drag its edge to resize (double-click resets; ←/→ on the focused edge). Width and state are remembered. |
| Conversation tab | The transcript (Markdown), live streaming, tool chips (click one to open it in Tools & LLM). ▲/▼ buttons, ↑/↓ (when the input box is empty or not focused) and Alt+↑/↓ (always) move between your previous and next prompts. Stop, Continue (after a failed run), steer. |
| Tools & LLM tab | Every tool call (arguments, result, details, duration) and every LLM request/response (full provider request body, answer, tokens, cache, cost, duration), in time order, filterable. |
| Memory tab | Long-term memory shared by all conversations (search, delete), memory read/write activity, the conversation's context-window use and compactions, tokens and cost per model, and the Node process's RAM (RSS / heap) over the last hour. |
| Settings tab | The configured providers and models, the agent's defaults, its tools. |
| Theme | ◐ / ☀ / ☾ in the header: follow the system, light, or dark. Remembered per browser. |
| Header | Model dropdown (every model of every configured provider; applies from the next request) and thinking level. |

## Agent tools

`read`, `write`, `edit`, `bash` (pi-durable). `write`/`edit` are refused outside the working folder by a `beforeTool`
gate; `bash` starts in the working folder and is time-bounded, but is **not** confined to it (it can read and write
anywhere your user can). Its environment has every variable whose name looks like a key, token, secret or password
removed, so credentials never reach the LLM or the trace files ·
`document_read` (.md, .txt, .docx) · `document_write` (.md, or .docx converted from Markdown) · `web_search` (Tavily) ·
`web_fetch` · `memory_save` / `memory_search` / `memory_update` / `memory_delete`.

## Configuration — `config/settings.json`

Every field is required; a missing or invalid one stops the start with a message naming it (no defaults).
`config/settings.json` is not in the repository: generate it with `npm run configure`, or copy
`config/settings.example.json` to it and edit it (set `skillsRoot` to your clone of mattpocock/skills, keep only
providers whose keys you have). `~/` is expanded in paths.

An OpenAI-compatible provider entry (e.g. a local Ollama, keyless) looks like:

```json
{ "id": "ollama", "kind": "openai-compatible", "name": "Ollama", "baseUrlEnv": "OLLAMA_HOST", "apiKeyEnv": null,
  "models": null, "contextWindow": 32768, "maxTokens": 8192, "defaultModelId": "llama3.3" }
```

| Field | Meaning |
|---|---|
| `server.host`, `server.port` | Loopback only. |
| `dataDir` | SQLite store (`state.sqlite`), LLM traces (`traces/<conversation>.jsonl`), temp files. |
| `skillsRoot` | The `skills/` folder of mattpocock/skills; the skill files are re-read on every request, so a `git pull` applies at once. |
| `workspaceRoot` | Where the New-conversation dialog proposes working folders. |
| `defaultModel`, `thinkingLevel` | For new conversations. |
| `providers[]` | `kind: "builtin"` (a pi-ai provider: `id`, `defaultModelId`, `models` = list or `null` for the whole catalog) or `kind: "openai-compatible"` (LiteLLM, vLLM, Ollama…: `baseUrlEnv`, `apiKeyEnv`, `models` or `null` to ask `/models`, `contextWindow`, `maxTokens`, `defaultModelId`). |
| `envAliases` | `{ "XAI_API_KEY": "GROK_API_KEY" }`: pi-ai's variable takes its value from the one you have. |
| `envOverrides` | Non-secret values for this process only, e.g. `AZURE_OPENAI_API_VERSION: "v1"` (pi-ai's Azure provider uses `/openai/v1`). |
| `webSearch.apiKeyEnv` | Tavily key variable. |
| `bash`, `compaction` | Bash timeouts (s); compaction thresholds (tokens). |

## Durability

Conversations, tool calls and memory are pi-durable commits in `data/state.sqlite`. Kill the process mid-answer and
start it again: the interrupted request is retried and the run finishes. Deleting a conversation hides it from the
list and removes its LLM trace file; pi-durable has no delete, so its transcript rows stay in the SQLite file.

## Layout

```
src/main.ts         serve / check / configure
src/config.ts       settings loader (strict)
src/models.ts       pi-ai catalog + OpenAI-compatible providers, credential checks
src/server.ts       HTTP API, Server-Sent Events, static files
src/state.ts        conversation index, folder, memory documents
src/trace.ts        LLM request/response capture (generation hooks) + JSONL store
src/ext/*.ts        extensions: grill (skill prompt), files, documents, web, memory
src/lib/*.ts        zip, docx read/write, markdown→docx, paths, output
public/             index.html, app.css, app.js (no build step)
test/               unit tests (npm test)
```

## License

MIT — see [LICENSE](LICENSE).
