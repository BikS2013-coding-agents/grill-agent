import { join } from "node:path";
import { int, obj, opt, str } from "@earendil-works/pi-schema";
import { defineExtension, defineTool, type Extension } from "@earendil-works/pi-durable";
import { bounded, text } from "../lib/output.js";

type Hit = { title: string; url: string; snippet: string };

async function tavilySearch(apiKey: string, query: string, maxResults: number, signal: AbortSignal): Promise<Hit[]> {
  const res = await fetch("https://api.tavily.com/search", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({ query, max_results: maxResults, search_depth: "basic" }),
    signal,
  });
  if (!res.ok) throw new Error(`Tavily search failed: HTTP ${res.status} ${(await res.text()).slice(0, 300)}`);
  const body = (await res.json()) as { results?: { title?: string; url?: string; content?: string }[] };
  return (body.results ?? []).map((r) => ({ title: r.title ?? "", url: r.url ?? "", snippet: r.content ?? "" }));
}

/** Dependency-free HTML → text: drops scripts and styles, keeps link targets. */
export function htmlToText(html: string): string {
  return html
    .replace(/<(script|style|noscript|svg)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<a\s[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi, "$2 ($1)")
    .replace(/<\/(p|div|h[1-6]|li|tr|section|article|header|footer)>/gi, "\n")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/[ \t]+/g, " ")
    .replace(/\n\s*\n\s*\n+/g, "\n\n")
    .trim();
}

/** `web_search` (Tavily) and `web_fetch`. The key is read at each call, so it is never stored in the transcript. */
export function webExtension(apiKeyEnv: string, dataDir: string): Extension {
  const tmpDir = join(dataDir, "tmp", "web");
  const key = (): string => {
    const v = process.env[apiKeyEnv];
    if (v === undefined || v === "") throw new Error(`${apiKeyEnv} is not set: web search is unavailable`);
    return v;
  };

  const webSearch = defineTool({
    name: "web_search",
    description: "Search the web. Returns titles, URLs and snippets; read a result with web_fetch. Use it for facts the user should not have to supply.",
    parameters: obj({
      query: str(),
      max_results: opt(int({ minimum: 1, maximum: 20, description: "How many results; 8 when omitted" })),
    }),
    replay: "safe",
    async execute(args) {
      const hits = await tavilySearch(key(), args.query, args.max_results ?? 8, AbortSignal.timeout(60_000));
      return text(hits.length === 0 ? "No results." : hits.map((h, i) => `${i + 1}. ${h.title}\n   ${h.url}\n   ${h.snippet}`).join("\n"));
    },
  });

  const webFetch = defineTool({
    name: "web_fetch",
    description: "Fetch an http(s) URL and return its readable text (HTML converted to text). Long pages are cut; the full text is saved to a file readable with read.",
    parameters: obj({ url: str({ description: "http(s) URL" }) }),
    replay: "safe",
    async execute(args) {
      const url = new URL(args.url);
      if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("only http and https URLs are supported");
      const res = await fetch(url, {
        headers: { "user-agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) grill-agent/1.0" },
        redirect: "follow",
        signal: AbortSignal.timeout(60_000),
      });
      const type = res.headers.get("content-type") ?? "";
      const raw = await res.text();
      const body = /html/i.test(type) ? htmlToText(raw) : raw;
      return bounded(`URL: ${res.url}\nHTTP ${res.status} ${type}\n\n${body}`, tmpDir, "web");
    },
  });

  return defineExtension({ name: "web", tools: [webSearch, webFetch] });
}
