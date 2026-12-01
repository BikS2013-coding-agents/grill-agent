"use strict";
/* Grill Agent — front end. No framework, no build step. */

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const store = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch { /* private mode */ } },
};

const S = {
  cfg: null,
  convs: [],
  current: null,           // conversation id
  info: null,              // index row of the current conversation
  agent: null,             // resolved agent of the current conversation
  entries: [],             // all entries, ascending
  entryIds: new Set(),
  live: null, usage: null, inbox: null,
  traces: [],
  memory: { items: [], events: [], process: [], usage: null },
  es: null,
  tab: store.get("grill.tab") || "chat",
  filter: "all",
  selected: null,
  promptIndex: -1,
  htmlCache: new Map(),
};

/* ---------------- utilities ---------------- */

async function api(path, opts = {}) {
  const res = await fetch(path, {
    method: opts.method || "GET",
    headers: { "content-type": "application/json", "x-grill": "1" },
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
  const text = await res.text();
  const data = text ? JSON.parse(text) : {};
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const fmtTime = (t) => (t ? new Date(t).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" }) : "");
const fmtDate = (t) => {
  if (!t) return "";
  const d = new Date(t), now = new Date();
  return d.toDateString() === now.toDateString() ? d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : d.toLocaleDateString([], { day: "2-digit", month: "short" });
};
const fmtMs = (ms) => (ms == null ? "" : ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(1)} s`);
const fmtBytes = (b) => (b == null ? "" : b < 1024 ? `${b} B` : b < 1048576 ? `${(b / 1024).toFixed(1)} KB` : `${(b / 1048576).toFixed(1)} MB`);
const fmtNum = (n) => (n == null ? "" : Number(n).toLocaleString());
const fmtCost = (c) => (c == null ? "" : `$${Number(c).toFixed(c < 0.01 ? 4 : 3)}`);
const json = (v) => esc(JSON.stringify(v, null, 2));
const basename = (p) => String(p || "").split("/").filter(Boolean).pop() || p;

function textOf(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((b) => (b.type === "text" ? b.text : b.type === "image" ? "[image]" : "")).join("");
}

/* Safe Markdown: everything is escaped first; only the syntax below becomes markup. Links must be http(s). */
function md(src) {
  const lines = esc(src).replace(/\r\n?/g, "\n").split("\n");
  const out = [];
  let i = 0;
  const inline = (s) =>
    s
      .replace(/`([^`]+)`/g, "<code>$1</code>")
      .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
      .replace(/(^|[^*])\*([^*\s][^*]*)\*/g, "$1<em>$2</em>")
      .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>')
      .replace(/(^|[\s(])(https?:\/\/[^\s<)]+)/g, '$1<a href="$2" target="_blank" rel="noopener noreferrer">$2</a>');
  while (i < lines.length) {
    const line = lines[i];
    const t = line.trim();
    if (t.startsWith("```")) {
      const code = [];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith("```")) code.push(lines[i++]);
      i++;
      out.push(`<pre><code>${code.join("\n")}</code></pre>`);
      continue;
    }
    if (t === "") { i++; continue; }
    let m;
    if ((m = /^(#{1,6})\s+(.*)$/.exec(t))) { const l = Math.min(4, m[1].length); out.push(`<h${l}>${inline(m[2])}</h${l}>`); i++; continue; }
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(t)) { out.push("<hr>"); i++; continue; }
    if (t.startsWith("&gt;")) {
      const q = [];
      while (i < lines.length && lines[i].trim().startsWith("&gt;")) q.push(lines[i++].trim().replace(/^&gt;\s?/, ""));
      out.push(`<blockquote>${md(q.join("\n").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'"))}</blockquote>`);
      continue;
    }
    if (/^[-*+]\s+/.test(t)) {
      const items = [];
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) items.push(lines[i++].trim().replace(/^[-*+]\s+/, ""));
      out.push(`<ul>${items.map((x) => `<li>${inline(x)}</li>`).join("")}</ul>`);
      continue;
    }
    if (/^\d+[.)]\s+/.test(t)) {
      const items = [];
      const start = parseInt(t, 10);
      while (i < lines.length && /^\s*\d+[.)]\s+/.test(lines[i])) items.push(lines[i++].trim().replace(/^\d+[.)]\s+/, ""));
      out.push(`<ol start="${start}">${items.map((x) => `<li>${inline(x)}</li>`).join("")}</ol>`);
      continue;
    }
    if (t.startsWith("|")) {
      const rows = [];
      while (i < lines.length && lines[i].trim().startsWith("|")) rows.push(lines[i++].trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim()));
      const sep = rows.findIndex((r) => r.every((c) => /^:?-{2,}:?$/.test(c)));
      const head = sep === 1 ? rows[0] : null;
      const body = rows.filter((_, k) => k !== sep && !(head && k === 0));
      out.push(`<table>${head ? `<thead><tr>${head.map((c) => `<th>${inline(c)}</th>`).join("")}</tr></thead>` : ""}<tbody>${body.map((r) => `<tr>${r.map((c) => `<td>${inline(c)}</td>`).join("")}</tr>`).join("")}</tbody></table>`);
      continue;
    }
    const para = [];
    while (i < lines.length && lines[i].trim() !== "" && !/^(#{1,6}\s|```|[-*+]\s|\d+[.)]\s|\||&gt;|-{3,}$)/.test(lines[i].trim())) para.push(lines[i++]);
    if (para.length === 0) para.push(lines[i++]);
    out.push(`<p>${inline(para.join("<br>"))}</p>`);
  }
  return out.join("\n");
}

/* ---------------- sidebar: collapse, resize, list ---------------- */

function setupSidebar() {
  const app = $("#app");
  const w = parseInt(store.get("grill.sidebarWidth") || "", 10);
  if (w >= 200 && w <= 560) document.documentElement.style.setProperty("--sidebar-w", `${w}px`);
  if (store.get("grill.collapsed") === "1") app.classList.add("collapsed");
  const toggle = () => {
    app.classList.toggle("collapsed");
    store.set("grill.collapsed", app.classList.contains("collapsed") ? "1" : "0");
  };
  $("#collapse").onclick = toggle;
  $("#expand").onclick = toggle;
  document.addEventListener("keydown", (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "b") { e.preventDefault(); toggle(); }
  });

  const resizer = $("#resizer");
  const setWidth = (px) => {
    const clamped = Math.max(200, Math.min(560, Math.round(px)));
    document.documentElement.style.setProperty("--sidebar-w", `${clamped}px`);
    store.set("grill.sidebarWidth", String(clamped));
  };
  resizer.addEventListener("pointerdown", (e) => {
    e.preventDefault();
    resizer.setPointerCapture(e.pointerId);
    resizer.classList.add("dragging");
    const left = $("#sidebar").getBoundingClientRect().left;
    const move = (ev) => setWidth(ev.clientX - left);
    const up = () => {
      resizer.classList.remove("dragging");
      resizer.removeEventListener("pointermove", move);
      resizer.removeEventListener("pointerup", up);
    };
    resizer.addEventListener("pointermove", move);
    resizer.addEventListener("pointerup", up);
  });
  resizer.addEventListener("dblclick", () => setWidth(280));
  resizer.addEventListener("keydown", (e) => {
    const cur = $("#sidebar").getBoundingClientRect().width;
    if (e.key === "ArrowLeft") setWidth(cur - 20);
    if (e.key === "ArrowRight") setWidth(cur + 20);
  });
  $("#conv-filter").addEventListener("input", renderConvs);
}

async function loadConvs() {
  S.convs = (await api("/api/conversations")).conversations;
  renderConvs();
}

function renderConvs() {
  const q = $("#conv-filter").value.trim().toLowerCase();
  const list = S.convs.filter((c) => !q || c.title.toLowerCase().includes(q) || c.folder.toLowerCase().includes(q));
  const ul = $("#conv-list");
  ul.innerHTML = list.length
    ? list
        .map(
          (c) => `<li class="conv${c.id === S.current ? " active" : ""}" data-id="${c.id}" tabindex="0" title="${esc(c.folder)}">
        <div class="t">${c.busy ? '<span class="busy-dot" title="working"></span>' : ""}${esc(c.title)}</div>
        <div class="m">${esc(basename(c.folder))} · ${fmtDate(c.updatedAt)}</div>
        <div class="acts"><button class="ren" title="Rename">✎</button><button class="del" title="Delete">🗑</button></div>
      </li>`,
        )
        .join("")
    : `<li class="muted pad">${q ? "No match." : "No conversations yet."}</li>`;
  $("#sidebar-foot").textContent = `${S.convs.length} conversation(s)`;
  for (const li of $$(".conv", ul)) {
    const id = Number(li.dataset.id);
    li.addEventListener("click", (e) => {
      if (e.target.closest(".acts")) return;
      openConversation(id);
    });
    li.addEventListener("keydown", (e) => { if (e.key === "Enter" && e.target === li) openConversation(id); });
    $(".ren", li).onclick = () => renameConv(li, id);
    const del = $(".del", li);
    del.onclick = async () => {
      // Two-step confirm without a browser dialog: the first click arms, the second deletes.
      if (!li.classList.contains("confirming")) {
        li.classList.add("confirming");
        del.textContent = "Delete?";
        setTimeout(() => { li.classList.remove("confirming"); del.textContent = "🗑"; }, 3500);
        return;
      }
      await api(`/api/conversations/${id}`, { method: "DELETE" });
      if (S.current === id) closeConversation();
      await loadConvs();
    };
  }
}

function renameConv(li, id) {
  const c = S.convs.find((x) => x.id === id);
  const t = $(".t", li);
  t.innerHTML = `<input value="${esc(c.title)}" style="width:100%">`;
  const input = $("input", t);
  input.focus();
  input.select();
  const done = async (save) => {
    if (save && input.value.trim() && input.value.trim() !== c.title) {
      await api(`/api/conversations/${id}`, { method: "PATCH", body: { title: input.value.trim() } });
      if (S.current === id) $("#conv-title").textContent = input.value.trim();
    }
    await loadConvs();
  };
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") done(true);
    if (e.key === "Escape") done(false);
  });
  input.addEventListener("blur", () => done(true));
}

/* ---------------- new conversation ---------------- */

function stamp() {
  const d = new Date(), p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
}
const slug = (s) => s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9α-ω]+/g, "-").replace(/^-|-$/g, "").slice(0, 40);

function fillModelSelect(sel, current) {
  sel.innerHTML = S.cfg.providers
    .map((p) => `<optgroup label="${esc(p.name)} (${p.id})">${p.models.map((m) => `<option value="${esc(`${p.id}\u0001${m.id}`)}">${esc(m.name)}${m.id !== m.name ? ` — ${esc(m.id)}` : ""}</option>`).join("")}</optgroup>`)
    .join("");
  if (current) sel.value = `${current.provider}\u0001${current.modelId}`;
}

function openNewDialog() {
  const dlg = $("#new-dialog");
  const folder = $("#new-folder");
  const title = $("#new-title");
  title.value = "";
  folder.dataset.touched = "";
  const suggest = () => {
    if (folder.dataset.touched) return;
    folder.value = `${S.cfg.workspaceRoot}/${slug(title.value) || "conversation"}-${stamp()}`;
  };
  suggest();
  title.oninput = suggest;
  folder.oninput = () => (folder.dataset.touched = "1");
  fillModelSelect($("#new-model"), S.cfg.defaultModel);
  $("#new-error").hidden = true;
  dlg.showModal();
  title.focus();
}

async function createFromDialog(e) {
  if (e.submitter?.value !== "create") return;
  e.preventDefault();
  const [provider, modelId] = $("#new-model").value.split("\u0001");
  try {
    const { id } = await api("/api/conversations", { method: "POST", body: { title: $("#new-title").value, folder: $("#new-folder").value, provider, modelId } });
    $("#new-dialog").close();
    await loadConvs();
    openConversation(id);
    setTimeout(() => $("#input").focus(), 50);
  } catch (err) {
    $("#new-error").textContent = err.message;
    $("#new-error").hidden = false;
  }
}

/* ---------------- opening a conversation ---------------- */

function closeConversation() {
  S.current = null;
  S.es?.close();
  connect(null);
  S.entries = []; S.entryIds = new Set(); S.live = null; S.traces = []; S.htmlCache.clear();
  history.replaceState(null, "", location.pathname);
  $("#conv-title").textContent = "No conversation";
  $("#conv-folder").textContent = "";
  $("#composer").hidden = true;
  $("#nav-prompts").hidden = true;
  $("#empty").hidden = false;
  $("#transcript").innerHTML = "";
  $("#model-select").disabled = $("#thinking-select").disabled = true;
  renderAll();
}

async function openConversation(id) {
  S.current = id;
  S.entries = []; S.entryIds = new Set(); S.live = null; S.usage = null; S.traces = []; S.selected = null; S.promptIndex = -1; S.htmlCache.clear();
  history.replaceState(null, "", `#c=${id}`);
  renderConvs();
  $("#empty").hidden = true;
  $("#composer").hidden = false;
  $("#nav-prompts").hidden = false;
  try {
    const [{ info, agent }, { entries }, { records }] = await Promise.all([
      api(`/api/conversations/${id}`),
      api(`/api/conversations/${id}/entries`),
      api(`/api/conversations/${id}/trace`),
    ]);
    if (S.current !== id) return;
    S.info = info; S.agent = agent; S.traces = records;
    addEntries(entries);
    $("#conv-title").textContent = info.title;
    $("#conv-folder").textContent = info.folder;
    fillModelSelect($("#model-select"), agent.model);
    $("#thinking-select").value = agent.thinkingLevel || S.cfg.thinkingLevel;
    $("#model-select").disabled = $("#thinking-select").disabled = false;
    connect(id);
    renderAll();
    scrollToBottom(true);
  } catch (err) {
    $("#transcript").innerHTML = `<div class="msg note error">${esc(err.message)}</div>`;
  }
}

function addEntries(list) {
  let added = false;
  for (const e of list) {
    if (S.entryIds.has(e.id)) continue;
    S.entryIds.add(e.id);
    S.entries.push(e);
    added = true;
  }
  if (added) S.entries.sort((a, b) => a.id - b.id);
  return added;
}

function connect(id) {
  S.es?.close();
  const es = new EventSource(`/api/events${id ? `?conversation=${id}` : ""}`);
  S.es = es;
  es.addEventListener("view", (ev) => {
    if (S.current !== id) return;
    const v = JSON.parse(ev.data);
    addEntries(v.entries);
    S.live = v.live; S.inbox = v.inbox; S.usage = v.usage;
    if (v.agent && v.agent.model) {
      const sel = $("#model-select");
      const want = `${v.agent.model.provider}\u0001${v.agent.model.modelId}`;
      if (sel.value !== want && document.activeElement !== sel) sel.value = want;
      if (S.agent) S.agent.model = v.agent.model;
    }
    renderChat();
    if (S.tab === "tools") renderActivity();
    if (S.tab === "memory") renderMemory();
    renderStatus();
  });
  es.addEventListener("trace", (ev) => {
    if (S.current !== id) return;
    const r = JSON.parse(ev.data);
    if (!S.traces.some((t) => t.n === r.n)) S.traces.push(r);
    if (S.tab === "tools") renderActivity();
    if (S.tab === "memory") renderMemory();
  });
  es.addEventListener("conversations", () => loadConvs());
  es.addEventListener("memory", () => { if (S.tab === "memory") loadMemory(); });
  es.addEventListener("process", (ev) => {
    S.memory.process.push(JSON.parse(ev.data));
    if (S.memory.process.length > 720) S.memory.process.shift();
    if (S.tab === "memory") renderRam();
  });
}

/* ---------------- conversation tab ---------------- */

function toolResults() {
  const map = new Map();
  for (const e of S.entries) {
    const m = e.model?.[0];
    if (m?.role === "toolResult") map.set(m.toolCallId, { msg: m, entryId: e.id });
  }
  return map;
}

function chip(call, result, running) {
  const brief = JSON.stringify(call.arguments ?? {}).slice(0, 80);
  const cls = running ? "run" : result?.msg.isError ? "err" : "";
  return `<span class="chip ${cls}" data-call="${esc(call.id)}" title="Open in Tools &amp; LLM">${running ? "⏳ " : result?.msg.isError ? "✘ " : "✔ "}${esc(call.name)} ${esc(brief)}</span>`;
}

function renderEntry(e, results) {
  const m = e.model?.[0];
  if (e.kind === "pi.user" || (m?.role === "user" && !e.kind.startsWith("pi.system"))) {
    if (!m) return "";
    return `<div class="msg user" data-entry="${e.id}"><div class="who">You</div>${esc(textOf(m.content))}</div>`;
  }
  if (m?.role === "assistant") {
    const parts = [];
    const calls = [];
    for (const b of m.content || []) {
      if (b.type === "thinking" && b.thinking) parts.push(`<div class="thinking">${esc(b.thinking)}</div>`);
      if (b.type === "text" && b.text) parts.push(`<div class="body md">${md(b.text)}</div>`);
      if (b.type === "toolCall") calls.push(b);
    }
    if (calls.length) parts.push(`<div class="chips">${calls.map((c) => chip(c, results.get(c.id), false)).join("")}</div>`);
    if (m.stopReason === "error" || m.stopReason === "aborted") parts.push(`<div class="msg note error">${esc(m.stopReason)}: ${esc(m.errorMessage || "")}</div>`);
    if (!parts.length) return "";
    return `<div class="msg assistant" data-entry="${e.id}"><div class="who">Grill · ${esc(m.model)}</div>${parts.join("")}</div>`;
  }
  if (m?.role === "toolResult" || e.kind === "pi.system") return "";
  if (e.kind === "pi.compaction") return `<div class="msg note">Context compacted. <details><summary>Summary</summary><div class="md">${md(String(e.data?.summary ?? textOf(m?.content) ?? ""))}</div></details></div>`;
  if (e.kind === "pi.reset") return `<div class="msg note">Context reset.</div>`;
  return "";
}

function renderChat() {
  if (S.current == null) return;
  const box = $("#transcript");
  const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 120;
  const results = toolResults();
  const live = S.live || {};
  const parts = [];
  for (const e of S.entries) {
    // Entries never change, but an assistant entry's chips depend on its results arriving later.
    const key = `${e.id}:${results.size}`;
    let html = S.htmlCache.get(e.id);
    if (!html || html.key !== key) {
      html = { key, html: renderEntry(e, results) };
      S.htmlCache.set(e.id, html);
    }
    parts.push(html.html);
  }
  const gen = live.generation;
  if (gen?.message) {
    const m = gen.message;
    const inner = (m.content || [])
      .map((b) => (b.type === "thinking" ? `<div class="thinking">${esc(b.thinking)}</div>` : b.type === "text" ? `<div class="body md">${md(b.text)}</div>` : b.type === "toolCall" ? `<div class="chips"><span class="chip run">⏳ ${esc(b.name)}</span></div>` : ""))
      .join("");
    parts.push(`<div class="msg assistant live"><div class="who">Grill · ${esc(m.model || "")} · writing</div>${inner}<span class="cursor"></span></div>`);
  } else if (live.run && !(live.tools || []).length) {
    parts.push(`<div class="msg note"><span class="cursor">Thinking</span></div>`);
  }
  if (gen?.retry) parts.push(`<div class="msg note error">Retrying at ${fmtTime(gen.retry.at)}: ${esc(gen.retry.error)}</div>`);
  if ((live.tools || []).length) {
    parts.push(`<div class="msg note">Running tools: <div class="chips">${live.tools.map((t) => `<span class="chip ${t.status === "done" ? "" : "run"}" data-call="${esc(t.callId)}">${t.status === "done" ? "✔" : "⏳"} ${esc(t.name)}</span>`).join("")}</div></div>`);
  }
  for (const c of live.compactions || []) parts.push(`<div class="msg note">Compacting context (${esc(c.trigger)})…</div>`);
  if (live.runFailure) parts.push(`<div class="msg note error">The run ended without an answer: ${esc(live.runFailure.reason)}${live.runFailure.detail ? ` — ${esc(live.runFailure.detail)}` : ""}. Press Continue to retry.</div>`);
  const queued = (S.inbox?.items || S.inbox?.queue || []).length;
  if (queued) parts.push(`<div class="msg note">${queued} message(s) queued.</div>`);
  box.innerHTML = parts.join("");
  for (const el of $$(".chip[data-call]", box)) el.onclick = () => { switchTab("tools"); selectActivity(`tool:${el.dataset.call}`); };
  for (const el of $$(".msg.user", box)) el.onclick = () => focusPrompt($$(".msg.user", box).indexOf(el), false);
  $("#continue").hidden = !(live.runFailure && !live.run);
  updatePromptPos();
  if (nearBottom) scrollToBottom();
}

function scrollToBottom(instant) {
  const box = $("#transcript");
  if (instant) box.style.scrollBehavior = "auto";
  box.scrollTop = box.scrollHeight;
  if (instant) requestAnimationFrame(() => (box.style.scrollBehavior = ""));
}

function renderStatus() {
  const busy = !!S.live?.run;
  const st = $("#status");
  st.textContent = busy ? `working · turn ${S.live.run.turns ?? 0}` : S.live?.runFailure ? "stopped" : "idle";
  st.className = `status ${busy ? "busy" : S.live?.runFailure ? "failed" : "idle"}`;
  $("#stop").disabled = !busy;
  const conv = S.convs.find((c) => c.id === S.current);
  if (conv && conv.busy !== busy) { conv.busy = busy; renderConvs(); }
}

/* Prompt navigation: ▲/▼, Alt+↑/↓ anywhere, ↑/↓ in an empty box or when nothing editable has focus. */
function focusPrompt(index, scroll = true) {
  const users = $$(".msg.user", $("#transcript"));
  if (!users.length) return;
  S.promptIndex = Math.max(0, Math.min(users.length - 1, index));
  users.forEach((u, k) => u.classList.toggle("focused", k === S.promptIndex));
  if (scroll) users[S.promptIndex].scrollIntoView({ block: "center", behavior: "smooth" });
  updatePromptPos();
}
function stepPrompt(dir) {
  const users = $$(".msg.user", $("#transcript"));
  if (!users.length) return;
  if (S.promptIndex < 0 || S.promptIndex >= users.length) S.promptIndex = dir < 0 ? users.length : -1;
  focusPrompt(S.promptIndex + dir);
}
function updatePromptPos() {
  const n = $$(".msg.user", $("#transcript")).length;
  $("#prompt-pos").textContent = n ? `${S.promptIndex >= 0 && S.promptIndex < n ? S.promptIndex + 1 : "–"}/${n}` : "0/0";
}

function setupComposer() {
  const input = $("#input");
  $("#composer").addEventListener("submit", async (e) => {
    e.preventDefault();
    const text = input.value.trim();
    if (!text || S.current == null) return;
    input.value = "";
    try {
      await api(`/api/conversations/${S.current}/messages`, { method: "POST", body: { text, mode: $("#steer").checked ? "steer" : "followUp" } });
      S.promptIndex = -1;
      scrollToBottom();
    } catch (err) {
      input.value = text;
      alertNote(err.message);
    }
  });
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); $("#composer").requestSubmit(); return; }
    if ((e.key === "ArrowUp" || e.key === "ArrowDown") && (e.altKey || input.value === "")) {
      e.preventDefault();
      stepPrompt(e.key === "ArrowUp" ? -1 : 1);
    }
    if (e.key === "Escape") { S.promptIndex = -1; $$(".msg.user.focused").forEach((u) => u.classList.remove("focused")); updatePromptPos(); }
  });
  document.addEventListener("keydown", (e) => {
    if (S.tab !== "chat" || S.current == null) return;
    const t = e.target;
    const editing = t instanceof HTMLElement && (t.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(t.tagName));
    if ((e.key === "ArrowUp" || e.key === "ArrowDown") && (e.altKey || !editing) && t !== input) {
      if ($("#new-dialog").open) return;
      e.preventDefault();
      stepPrompt(e.key === "ArrowUp" ? -1 : 1);
    }
  });
  $("#prev-prompt").onclick = () => stepPrompt(-1);
  $("#next-prompt").onclick = () => stepPrompt(1);
  $("#stop").onclick = () => S.current != null && api(`/api/conversations/${S.current}/abort`, { method: "POST" }).catch((e) => alertNote(e.message));
  $("#continue").onclick = () => S.current != null && api(`/api/conversations/${S.current}/continue`, { method: "POST" }).catch((e) => alertNote(e.message));
  $("#model-select").addEventListener("change", async (e) => {
    const [provider, modelId] = e.target.value.split("\u0001");
    try {
      S.agent = (await api(`/api/conversations/${S.current}/model`, { method: "POST", body: { provider, modelId } })).agent;
      alertNote(`Model: ${provider}/${modelId} — applies from the next request.`, true);
      if (S.tab === "memory") renderMemory();
    } catch (err) { alertNote(err.message); }
  });
  $("#thinking-select").addEventListener("change", async (e) => {
    try { S.agent = (await api(`/api/conversations/${S.current}/thinking`, { method: "POST", body: { level: e.target.value } })).agent; }
    catch (err) { alertNote(err.message); }
  });
}

function alertNote(text, ok) {
  const box = $("#transcript");
  const div = document.createElement("div");
  div.className = `msg note${ok ? "" : " error"}`;
  div.textContent = text;
  box.appendChild(div);
  scrollToBottom();
  setTimeout(() => div.remove(), 6000);
}

/* ---------------- tools & LLM tab ---------------- */

function activityItems() {
  const items = [];
  const results = toolResults();
  for (const e of S.entries) {
    const m = e.model?.[0];
    if (m?.role !== "assistant") continue;
    for (const b of m.content || []) {
      if (b.type !== "toolCall") continue;
      const r = results.get(b.id);
      items.push({
        key: `tool:${b.id}`, kind: "tool", name: b.name, call: b, result: r?.msg,
        at: r?.msg.timestamp ?? (m.timestamp + (m.durationMs || 0)), model: m.model,
      });
    }
  }
  for (const s of S.live?.tools || []) {
    if (!items.some((i) => i.key === `tool:${s.callId}`)) items.push({ key: `tool:${s.callId}`, kind: "tool", name: s.name, slot: s, at: Date.now() });
  }
  for (const t of S.traces) items.push({ key: `trace:${t.n}`, kind: t.type === "request" ? "req" : "res", trace: t, at: t.at });
  items.sort((a, b) => a.at - b.at);
  return items;
}

function renderActivity() {
  const all = activityItems();
  const items = all.filter((i) => S.filter === "all" || (S.filter === "tool" ? i.kind === "tool" : i.kind !== "tool"));
  const counts = {};
  for (const i of all) if (i.kind === "tool") counts[i.name] = (counts[i.name] || 0) + 1;
  const req = all.filter((i) => i.kind === "req").length;
  $("#tool-stats").textContent = `${Object.values(counts).reduce((a, b) => a + b, 0)} tool call(s) · ${req} LLM request(s)` + (Object.keys(counts).length ? " · " + Object.entries(counts).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k}×${v}`).join(" ") : "");
  const ul = $("#activity");
  const atBottom = ul.scrollHeight - ul.scrollTop - ul.clientHeight < 40;
  ul.innerHTML = items.length
    ? items
        .map((i) => {
          if (i.kind === "tool") {
            const status = i.slot ? i.slot.status : i.result ? (i.result.isError ? "error" : "ok") : "pending";
            return `<li class="act${S.selected === i.key ? " selected" : ""}" data-key="${esc(i.key)}"><span class="k ${status === "error" ? "err" : "tool"}">tool</span><span class="d">${esc(i.name)} ${esc(JSON.stringify(i.call?.arguments ?? i.slot?.arguments ?? {}).slice(0, 120))}</span><span class="r">${status} ${fmtMs(i.result?.durationMs)}</span></li>`;
          }
          const t = i.trace;
          if (i.kind === "req") return `<li class="act${S.selected === i.key ? " selected" : ""}" data-key="${esc(i.key)}"><span class="k req">LLM →</span><span class="d">${esc(t.model)} · ${t.messages ?? "?"} msg · ${t.tools ?? 0} tools</span><span class="r">${fmtBytes(t.bytes)} ${fmtTime(t.at)}</span></li>`;
          return `<li class="act${S.selected === i.key ? " selected" : ""}" data-key="${esc(i.key)}"><span class="k ${t.stopReason === "error" ? "err" : "res"}">LLM ←</span><span class="d">${esc(t.model)} · ${esc(t.stopReason)} · in ${fmtNum(t.input)} / out ${fmtNum(t.output)}${t.cacheRead ? ` / cache ${fmtNum(t.cacheRead)}` : ""}</span><span class="r">${fmtMs(t.durationMs)} ${fmtCost(t.cost)}</span></li>`;
        })
        .join("")
    : `<li class="muted pad">${S.current == null ? "Open a conversation." : "Nothing yet."}</li>`;
  for (const li of $$(".act", ul)) li.onclick = () => selectActivity(li.dataset.key);
  if (atBottom) ul.scrollTop = ul.scrollHeight;
  if (S.selected?.startsWith("tool:")) renderDetail(all.find((i) => i.key === S.selected));
}

async function selectActivity(key) {
  S.selected = key;
  for (const li of $$(".act")) li.classList.toggle("selected", li.dataset.key === key);
  const item = activityItems().find((i) => i.key === key);
  if (!item) { renderActivity(); return; }
  $(`.act[data-key="${CSS.escape(key)}"]`)?.scrollIntoView({ block: "nearest" });
  await renderDetail(item);
}

function section(title, body, open) {
  return `<details${open ? " open" : ""}><summary>${esc(title)}</summary><pre>${body}</pre></details>`;
}

async function renderDetail(item) {
  const pane = $("#activity-detail");
  if (!item) return;
  if (item.kind === "tool") {
    const r = item.result;
    const s = item.slot;
    pane.innerHTML = `<div class="detail"><h3>Tool call · ${esc(item.name)}</h3>
      <dl class="kv"><dt>call id</dt><dd>${esc(item.call?.id ?? s?.callId)}</dd>
      <dt>status</dt><dd>${r ? (r.isError ? "error" : "ok") : esc(s?.status ?? "pending")}</dd>
      ${r?.durationMs != null ? `<dt>duration</dt><dd>${fmtMs(r.durationMs)}</dd>` : ""}
      ${r ? `<dt>finished</dt><dd>${new Date(r.timestamp).toLocaleString()}</dd>` : ""}
      ${item.model ? `<dt>asked by</dt><dd>${esc(item.model)}</dd>` : ""}</dl>
      ${section("Arguments (the call)", json(item.call?.arguments ?? s?.arguments ?? {}), true)}
      ${r ? section("Result (what the model saw)", esc(textOf(r.content)), true) : s?.output ? section("Output so far", esc(s.output), true) : ""}
      ${r?.details !== undefined ? section("Details", json(r.details)) : ""}
      ${r?.nestedCalls ? section("Nested calls", json(r.nestedCalls)) : ""}
      ${r?.usage ? section("Usage", json(r.usage)) : ""}</div>`;
    return;
  }
  pane.innerHTML = `<div class="detail muted">Loading…</div>`;
  const rec = await api(`/api/conversations/${S.current}/trace/${item.trace.n}`);
  if (S.selected !== item.key) return;
  if (rec.type === "request") {
    const p = rec.payload || {};
    const { messages, input, contents, tools, system, instructions, ...rest } = p;
    const msgs = messages ?? input ?? contents;
    pane.innerHTML = `<div class="detail"><h3>LLM request → ${esc(rec.model)}</h3>
      <dl class="kv"><dt>time</dt><dd>${new Date(rec.at).toLocaleString()}</dd><dt>API</dt><dd>${esc(rec.api)}</dd><dt>body</dt><dd>${fmtBytes(rec.bytes)}</dd>
      <dt>messages</dt><dd>${Array.isArray(msgs) ? msgs.length : "–"}</dd><dt>tools</dt><dd>${Array.isArray(tools) ? tools.length : 0}</dd><dt>task</dt><dd>${esc(rec.taskId)}</dd></dl>
      ${system !== undefined || instructions !== undefined ? section("System prompt", esc(typeof (system ?? instructions) === "string" ? system ?? instructions : JSON.stringify(system ?? instructions, null, 2))) : ""}
      ${msgs !== undefined ? section(`Messages (${Array.isArray(msgs) ? msgs.length : "?"})`, json(msgs), true) : ""}
      ${tools !== undefined ? section(`Tool definitions (${Array.isArray(tools) ? tools.length : "?"})`, json(tools)) : ""}
      ${section("Other parameters", json(rest))}
      ${section("Full request body (as sent to the provider)", json(p))}</div>`;
  } else {
    const u = rec.usage || {};
    pane.innerHTML = `<div class="detail"><h3>LLM response ← ${esc(rec.model)}</h3>
      <dl class="kv"><dt>time</dt><dd>${new Date(rec.at).toLocaleString()}</dd><dt>stop</dt><dd>${esc(rec.stopReason)}</dd>
      ${rec.errorMessage ? `<dt>error</dt><dd>${esc(rec.errorMessage)}</dd>` : ""}
      <dt>duration</dt><dd>${fmtMs(rec.durationMs)}</dd>${rec.responseModel ? `<dt>served by</dt><dd>${esc(rec.responseModel)}</dd>` : ""}${rec.responseId ? `<dt>response id</dt><dd>${esc(rec.responseId)}</dd>` : ""}
      <dt>tokens in</dt><dd>${fmtNum(u.input)}</dd><dt>tokens out</dt><dd>${fmtNum(u.output)}${u.reasoning ? ` (reasoning ${fmtNum(u.reasoning)})` : ""}</dd>
      <dt>cache read / write</dt><dd>${fmtNum(u.cacheRead)} / ${fmtNum(u.cacheWrite)}</dd><dt>cost</dt><dd>${fmtCost(u.cost?.total)}</dd></dl>
      ${section("Answer", json(rec.message?.content), true)}
      ${section("Usage", json(u))}
      ${section("Full message", json(rec.message))}</div>`;
  }
}

function setupTools() {
  for (const b of $$(".seg-btn")) b.onclick = () => {
    S.filter = b.dataset.filter;
    $$(".seg-btn").forEach((x) => x.classList.toggle("active", x === b));
    renderActivity();
  };
}

/* ---------------- memory tab ---------------- */

async function loadMemory() {
  const m = await api("/api/memory");
  const proc = S.memory.process.length > m.process.length ? S.memory.process : m.process;
  S.memory = { ...m, process: proc };
  renderMemory();
}

function renderMemory() {
  const q = $("#mem-filter").value.trim().toLowerCase();
  const items = S.memory.items.filter((i) => !q || i.text.toLowerCase().includes(q) || i.tags.join(" ").toLowerCase().includes(q));
  $("#mem-items").innerHTML = items.length
    ? items.map((i) => `<li><span class="id">${esc(i.id)}</span><div>${esc(i.text)}${i.tags.length ? `<div class="tags">${i.tags.map(esc).join(" · ")}</div>` : ""}<div class="tags">saved ${fmtDate(i.createdAt)}${i.updatedAt !== i.createdAt ? `, updated ${fmtDate(i.updatedAt)}` : ""} · conversation ${i.conversationId}</div></div><button class="small danger" data-del="${esc(i.id)}" title="Delete this memory">✕</button></li>`).join("")
    : `<li class="muted">${q ? "No match." : "The agent has not saved anything yet. It saves durable facts with memory_save."}</li>`;
  for (const b of $$("[data-del]", $("#mem-items"))) b.onclick = async () => {
    if (b.dataset.armed) { await api(`/api/memory/${b.dataset.del}`, { method: "DELETE" }); loadMemory(); return; }
    b.dataset.armed = "1"; b.textContent = "Delete?"; setTimeout(() => { delete b.dataset.armed; b.textContent = "✕"; }, 3000);
  };
  $("#mem-events").innerHTML = S.memory.events.length
    ? S.memory.events.slice(0, 120).map((e) => `<li><span class="op">${esc(e.op)}</span>${esc(e.detail)} <span class="muted">· ${fmtDate(e.at)} ${fmtTime(e.at)} · conv ${e.conversationId || "user"}</span></li>`).join("")
    : `<li class="muted">No memory reads or writes yet.</li>`;
  renderContext();
  renderUsage();
  renderRam();
}

function renderContext() {
  const box = $("#ctx-gauge");
  if (S.current == null) { box.innerHTML = `<p class="muted">Open a conversation.</p>`; return; }
  let last = null;
  for (const e of S.entries) { const m = e.model?.[0]; if (m?.role === "assistant" && m.usage) last = m; }
  const win = S.agent?.contextWindow;
  const used = last ? (last.usage.input || 0) + (last.usage.cacheRead || 0) + (last.usage.cacheWrite || 0) + (last.usage.output || 0) : 0;
  const pct = win ? Math.min(100, (used / win) * 100) : 0;
  const compactions = S.entries.filter((e) => e.kind === "pi.compaction").length;
  const live = (S.live?.compactions || []).length;
  box.innerHTML = `<div class="gauge ${pct > 85 ? "bad" : pct > 65 ? "warn" : ""}"><div style="width:${pct.toFixed(1)}%"></div></div>
    <dl class="kv"><dt>in context</dt><dd>${fmtNum(used)} tokens${win ? ` of ${fmtNum(win)} (${pct.toFixed(1)}%)` : ""}</dd>
    <dt>model</dt><dd>${esc(S.agent?.model ? `${S.agent.model.provider}/${S.agent.model.modelId}` : "–")}</dd>
    <dt>entries</dt><dd>${S.entries.length} (${S.entries.filter((e) => e.kind === "pi.user").length} prompts)</dd>
    <dt>compactions</dt><dd>${compactions}${live ? ` · ${live} running` : ""}</dd>
    ${S.live?.compactionFailure ? `<dt>last failure</dt><dd>${esc(S.live.compactionFailure.error)}</dd>` : ""}</dl>
    <p class="muted small-text">Measured from the last answer's usage. Older turns are summarised automatically when the window fills up.</p>
    <button class="small" id="compact-now">Compact now</button>`;
  $("#compact-now").onclick = () => api(`/api/conversations/${S.current}/compact`, { method: "POST" }).then(() => alertNote("Compaction started.", true)).catch((e) => alertNote(e.message));
}

function renderUsage() {
  const box = $("#usage-table");
  const u = S.usage;
  if (!u || (!Object.keys(u.models || {}).length && !Object.keys(u.tools || {}).length)) { box.innerHTML = `<p class="muted">No usage yet.</p>`; return; }
  const row = (k, v) => `<tr><td class="mono">${esc(k)}</td><td class="n">${fmtNum(v.input)}</td><td class="n">${fmtNum(v.output)}</td><td class="n">${fmtNum(v.cacheRead)}</td><td class="n">${fmtCost(v.cost?.total)}</td></tr>`;
  const all = [...Object.entries(u.models || {}), ...Object.entries(u.tools || {})];
  const total = all.reduce((a, [, v]) => a + (v.cost?.total || 0), 0);
  box.innerHTML = `<table class="t"><thead><tr><th>model / tool</th><th class="n">in</th><th class="n">out</th><th class="n">cache</th><th class="n">cost</th></tr></thead><tbody>${all.map(([k, v]) => row(k, v)).join("")}</tbody><tfoot><tr><th>total</th><th></th><th></th><th></th><th class="n">${fmtCost(total)}</th></tr></tfoot></table>`;
}

function renderRam() {
  const pts = S.memory.process;
  const now = pts[pts.length - 1];
  $("#ram-now").innerHTML = now
    ? `<dt>RSS</dt><dd>${fmtBytes(now.rss)}</dd><dt>heap used / total</dt><dd>${fmtBytes(now.heapUsed)} / ${fmtBytes(now.heapTotal)}</dd><dt>external</dt><dd>${fmtBytes(now.external)}</dd><dt>array buffers</dt><dd>${fmtBytes(now.arrayBuffers)}</dd><dt>pid</dt><dd>${S.cfg.pid}</dd>`
    : "";
  if (pts.length < 2) { $("#ram-chart").innerHTML = `<p class="muted">Collecting samples (every 5 s)…</p>`; return; }
  const W = 600, H = 160, P = 4;
  const max = Math.max(...pts.map((p) => p.rss)) * 1.1;
  const t0 = pts[0].at, t1 = pts[pts.length - 1].at || t0 + 1;
  const path = (f) => pts.map((p, k) => `${k ? "L" : "M"}${(P + ((p.at - t0) / Math.max(1, t1 - t0)) * (W - 2 * P)).toFixed(1)},${(H - P - (f(p) / max) * (H - 2 * P)).toFixed(1)}`).join("");
  const style = getComputedStyle(document.documentElement);
  const c1 = style.getPropertyValue("--accent").trim(), c2 = style.getPropertyValue("--ok").trim(), c3 = style.getPropertyValue("--muted").trim();
  $("#ram-chart").innerHTML = `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="Process memory over time">
      <path d="${path((p) => p.rss)}" fill="none" stroke="${c1}" stroke-width="2" vector-effect="non-scaling-stroke"/>
      <path d="${path((p) => p.heapTotal)}" fill="none" stroke="${c3}" stroke-width="1.5" stroke-dasharray="4 3" vector-effect="non-scaling-stroke"/>
      <path d="${path((p) => p.heapUsed)}" fill="none" stroke="${c2}" stroke-width="2" vector-effect="non-scaling-stroke"/></svg>
    <div class="legend"><span><i class="sw" style="background:${c1}"></i>RSS</span><span><i class="sw" style="background:${c3}"></i>heap total</span><span><i class="sw" style="background:${c2}"></i>heap used</span><span>max ${fmtBytes(max / 1.1)} · ${fmtTime(t0)}–${fmtTime(t1)}</span></div>`;
}

/* ---------------- settings tab ---------------- */

function renderSettings() {
  const c = S.cfg;
  const total = c.providers.reduce((a, p) => a + p.models.length, 0);
  $("#settings").innerHTML = `
    <h2>Configured LLM providers <small class="muted">${c.providers.length} provider(s), ${total} model(s) in the dropdown</small></h2>
    <p class="muted">Detected from the API keys in this machine's environment. Keys are read from the environment at start and are never written to disk. Edit <code>config/settings.json</code> and restart to change the list; <code>npm run check</code> sends a one-word test request to each provider.</p>
    <table class="t"><thead><tr><th>provider</th><th>default model</th><th class="n">models</th><th>credentials</th></tr></thead><tbody>
    ${c.providers.map((p) => `<tr><td>${esc(p.name)} <span class="muted mono">${esc(p.id)}</span></td><td class="mono">${esc(p.defaultModelId)}</td><td class="n">${p.models.length}</td><td class="ok">✔ found</td></tr>`).join("")}
    </tbody></table>
    <h2>Agent</h2>
    <dl class="kv"><dt>default model</dt><dd>${esc(c.defaultModel.provider)}/${esc(c.defaultModel.modelId)}</dd>
    <dt>thinking level</dt><dd>${esc(c.thinkingLevel)}</dd>
    <dt>skill</dt><dd>grill-with-docs = grilling + domain-modeling, from ${esc(c.skillsRoot)}</dd>
    <dt>web search</dt><dd>${esc(c.webSearch)}</dd>
    <dt>new folders under</dt><dd>${esc(c.workspaceRoot)}</dd>
    <dt>env aliases</dt><dd>${Object.entries(c.envAliases).map(([k, v]) => `${esc(k)} ← ${esc(v)}`).join(", ") || "none"}</dd></dl>
    <h2>Tools the agent has</h2>
    <p class="muted mono">${S.agent ? S.agent.tools.map(esc).join(" · ") : "open a conversation to list them"}</p>`;
}

/* ---------------- tabs & boot ---------------- */

function switchTab(tab) {
  S.tab = tab;
  store.set("grill.tab", tab);
  $$(".tab").forEach((t) => t.classList.toggle("active", t.dataset.tab === tab));
  $$(".tabpanel").forEach((p) => p.classList.toggle("active", p.id === `tab-${tab}`));
  renderAll();
}

function renderAll() {
  if (S.tab === "chat") renderChat();
  if (S.tab === "tools") renderActivity();
  if (S.tab === "memory") loadMemory();
  if (S.tab === "settings") renderSettings();
  renderStatus();
}

/* Theme: system (follow the OS), light or dark; remembered per browser. */
function applyTheme(choice) {
  if (choice === "light" || choice === "dark") document.documentElement.dataset.theme = choice;
  else delete document.documentElement.dataset.theme;
  store.set("grill.theme", choice);
  for (const b of $$("[data-theme-choice]")) b.setAttribute("aria-pressed", String(b.dataset.themeChoice === choice));
  if (S.tab === "memory") renderRam(); // the chart reads its colours from the theme
}

function setupTheme() {
  const saved = store.get("grill.theme");
  applyTheme(saved === "light" || saved === "dark" ? saved : "system");
  for (const b of $$("[data-theme-choice]")) b.onclick = () => applyTheme(b.dataset.themeChoice);
  window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => {
    if (!document.documentElement.dataset.theme && S.tab === "memory") renderRam();
  });
}

async function boot() {
  setupTheme();
  S.cfg = await api("/api/state");
  setupSidebar();
  setupComposer();
  setupTools();
  $$(".tab").forEach((t) => (t.onclick = () => switchTab(t.dataset.tab)));
  $("#new-conv").onclick = openNewDialog;
  $("#empty-new").onclick = openNewDialog;
  $("#new-form").addEventListener("submit", createFromDialog);
  $("#mem-filter").addEventListener("input", renderMemory);
  await loadConvs();
  switchTab(S.tab);
  openFromHash();
  window.addEventListener("hashchange", openFromHash);
}

/* A link or Back/Forward to #c=<id> opens that conversation. */
function openFromHash() {
  const id = Number((/#c=(\d+)/.exec(location.hash) || [])[1]);
  if (id && id === S.current) return;
  if (id && S.convs.some((c) => c.id === id)) openConversation(id);
  else if (S.current == null || !id) closeConversation();
}

boot().catch((e) => { document.body.innerHTML = `<pre style="padding:20px;color:#b3261e">Grill Agent failed to start: ${esc(e.message)}</pre>`; });
