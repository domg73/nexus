// NEXUS: web UI -> LLM agent (answer) + edge-tts (voice) + live code streaming.
// Config lives in config.json (port, LLM endpoint, TTS voices). See README.md.
import http from "node:http";
import crypto from "node:crypto";
import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { Type } from "typebox";
import { createAgentSession, SessionManager, DefaultResourceLoader, getAgentDir, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { marked } from "marked";
const __dirname = path.dirname(fileURLToPath(import.meta.url));

// export stylesheet (same look as the client-side chat export)
const EXPORT_CSS = ':root{color-scheme:light}body{margin:0;background:#fafafa;color:#1a1a1a;font:16px/1.65 system-ui,-apple-system,"Segoe UI",sans-serif}main{max-width:780px;margin:0 auto;padding:32px 20px 64px}header{border-bottom:1px solid #ddd;padding-bottom:14px;margin-bottom:22px}header h1{font-size:20px;margin:0 0 6px}header .meta{font-size:12.5px;color:#666}.msg{margin:0 0 22px}.msg .who{font-size:12px;font-weight:600;letter-spacing:.4px;text-transform:uppercase;margin-bottom:6px}.msg.user .who{color:#1a6ee0}.msg.assistant .who{color:#7a5bd6}.msg .body{white-space:pre-wrap;word-break:break-word}.msg .body p{margin:0 0 10px}.msg .body h1,.msg .body h2,.msg .body h3{margin:18px 0 8px;line-height:1.3}.msg .body ul,.msg .body ol{margin:0 0 10px;padding-left:22px}.msg .body li{margin:3px 0}.msg .body a{color:#1a6ee0}.msg .body code{background:#eee;border-radius:4px;padding:1px 5px;font:13.5px/1.5 ui-monospace,Consolas,monospace}.msg .body pre{background:#f0f0f0;border:1px solid #e2e2e2;border-radius:8px;padding:12px 14px;overflow-x:auto;margin:0 0 12px}.msg .body pre code{background:none;padding:0}.msg .body blockquote{border-left:3px solid #ccc;margin:0 0 10px;padding:2px 14px;color:#555}.msg .body table{border-collapse:collapse;margin:0 0 12px;max-width:100%;display:block;overflow-x:auto}.msg .body th,.msg .body td{border:1px solid #ccc;padding:5px 9px;text-align:left}.msg .body th{background:#f0f0f0}.msg .body img{max-width:100%;height:auto}.msg .body hr{border:none;border-top:1px solid #ddd;margin:16px 0}';

// --- filesystem explorer helpers (cross-platform: win32 drives, posix home+/) ---
function listFsRoots() {
  const roots = [];
  try { roots.push(os.homedir()); } catch {}
  if (process.platform === "win32") {
    for (let c = 65; c <= 90; c++) {
      const d = String.fromCharCode(c) + ":\\";
      try { if (fs.statSync(d).isDirectory()) roots.push(d); } catch {}
    }
  } else {
    roots.push("/");
  }
  return [...new Set(roots)];
}
// breadcrumb segments from filesystem root down to target (platform-correct names)
function fsCrumbs(target) {
  const parts = [];
  let cur = target;
  for (let i = 0; i < 64; i++) {
    const base = path.basename(cur);
    parts.unshift({ name: base || cur, path: cur });
    const parent = path.resolve(path.dirname(cur));
    if (parent === cur) break;
    cur = parent;
  }
  return parts;
}

// safety net: a stray race (e.g. a request landing inside a model swap) must
// not kill the process — log it and stay alive
process.on("uncaughtException", (e) => console.error("[fatal] uncaught:", e?.message || e));
process.on("unhandledRejection", (e) => console.error("[fatal] unhandled rejection:", e?.message || e));

// ---------------- config ----------------
const CONFIG_PATH = path.join(__dirname, "config.json");
const config = fs.existsSync(CONFIG_PATH)
  ? JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"))
  : {};

// NEXUS_PORT overrides the config port (lets a test instance run on a spare
// port without touching the config or the server the user runs)
const PORT = Number(process.env.NEXUS_PORT) || config.port || 8765;
// Bind address: default is loopback only (127.0.0.1). Binding to 0.0.0.0
// (LAN/public) must be explicit in config.json ("host"), or via NEXUS_HOST
// for a one-off test run.
const HOST = process.env.NEXUS_HOST || config.host || "127.0.0.1";
// how many history messages the UI shows when loading a saved conversation or
// pi session (config: historyMessages, default 24). The model-context carry
// and re-seed keep their own caps and are intentionally not linked to this.
const HM = parseInt(config.historyMessages, 10);
const HISTORY_MSGS = Number.isFinite(HM) && HM > 0 ? Math.min(HM, 500) : 24;
const llm = config.llm || {};
const LLM_BASE_URL = llm.baseUrl || "http://127.0.0.1:9931/v1";
const LLM_API_KEY = llm.apiKey || "local";
const PROVIDER_ID = "locale";

// Model id: use the one from config if present, otherwise auto-discover the
// model loaded on the server (GET /models -> first id). This way the chat works
// with whatever model is loaded, without hardcoding anything.
let LLM_MODEL = llm.model || "";
let LLM_CONTEXT = 262144;
let LLM_VISION = true;
// in router mode /models lists every profile sorted by name: "first" is not
// necessarily the active one — prefer what the proxy reports as loaded
function pickActiveModel(list) {
  const d = list?.data || [];
  const st = (m) => (m && m.status && typeof m.status === "object" ? m.status.value : m && m.status);
  return d.find((m) => st(m) === "loaded") || d.find((m) => st(m) === "loading") || d[0] || null;
}

// The LLM server serves its cold-safe probes at the ROOT path (/props): a
// /v1-prefixed probe would miss the synthetic cold branch, fall through to
// the chat relay and wake the backend — so the 30s poll (and the startup
// meta probe) would never let VRAM rest after a manual unload
const PROPS_BASE = LLM_BASE_URL.replace(/\/+$/, "").replace(/\/v1$/, "");

async function fetchModelMeta(entry) {
  // probe ladder, each rung failing silently into the next:
  // 1) catalog entry (llama dialect: the server exposes meta.n_ctx cold-safe,
  //    exactly like pi reads it — no probe, no spawn)
  // 2) /props at the ROOT path (llama.cpp / server cold-safe synthetic)
  // 3) /v1/props (some llama.cpp builds serve it under /v1 too; on proxies
  //    this rung is skipped because rungs 1-2 already answered, and on pure
  //    OpenAI servers it is a silent 404)
  // 4) pure OpenAI servers: nothing to ask — nulls stay null, caller defaults
  let ctx = entry?.meta?.n_ctx || null;
  let vision = null;
  try {
    const p = await (await fetch(PROPS_BASE + "/props?model=" + encodeURIComponent(entry?.id || ""))).json();
    if (!ctx && p?.n_ctx) ctx = p.n_ctx;
    if (p?.modalities && typeof p.modalities.vision === "boolean") vision = p.modalities.vision;
  } catch {}
  if (ctx === null || vision === null) {
    try {
      const p2 = await (await fetch(LLM_BASE_URL.replace(/\/+$/, "") + "/props?model=" + encodeURIComponent(entry?.id || ""))).json();
      if (!ctx && p2?.n_ctx) ctx = p2.n_ctx;
      if (vision === null && p2?.modalities && typeof p2.modalities.vision === "boolean") vision = p2.modalities.vision;
    } catch {}
  }
  return { ctx, vision };
}
if (!LLM_MODEL) {
  try {
    const r = await fetch(LLM_BASE_URL.replace(/\/+$/, "") + "/models");
    const j = await r.json();
    LLM_MODEL = pickActiveModel(j)?.id || "";
  } catch {}
  if (!LLM_MODEL) {
    throw new Error("No model in config.json and the LLM server does not expose /models - set llm.model in config.json.");
  }
  console.log(`Model auto-discovered from server: ${LLM_MODEL}`);
}
{
  // catalog first (cold-safe per-model meta), probe only as fallback
  let entry = null;
  try { const j = await (await fetch(LLM_BASE_URL.replace(/\/+$/, "") + "/models")).json(); entry = (j?.data || []).find((m) => m.id === LLM_MODEL) || null; } catch {}
  const meta = await fetchModelMeta(entry || { id: LLM_MODEL });
  if (meta.ctx) LLM_CONTEXT = meta.ctx;
  if (meta.vision !== null) LLM_VISION = meta.vision;
}
let modelInfo = { id: LLM_MODEL, contextWindow: LLM_CONTEXT, vision: LLM_VISION };

const ttsCfg = config.tts || {};
// Voice preference is NOT a server config key: it lives in the browser
// (localStorage) and is applied via POST /voice on page load. Server-side
// startup default is AUTO: the voice follows the language of the text.
let voicePref = null;
let voiceAuto = true;
const VOICE_PREFIXES = Array.isArray(ttsCfg.voicePrefixes) && ttsCfg.voicePrefixes.length
  ? ttsCfg.voicePrefixes
  : ["it-", "en-GB", "en-US"];
// TTS engine: "edge" (Microsoft cloud, default) or "titl" (fully local / offline).
// Switchable at runtime via POST /tts/engine; the client persists the choice.
let ttsEngine = ttsCfg.engine === "titl" ? "titl" : "edge";
// Local (titl) voices: name -> language, plus a human label for the picker.
const TITL_VOICES = { im_nicola: "it", if_sara: "it", af_heart: "en" };
const TITL_VOICE_LABELS = { im_nicola: "Nicola · IT", if_sara: "Sara · IT", af_heart: "Heart · EN" };

// Python: platform-aware venv discovery (single distribution, Windows + Linux/WSL).
// Windows: venv/Scripts/python.exe (setup.bat). Linux: venv-linux/bin/python or
// venv/bin/python (setup.sh). config.python always wins. Last resort: PATH.
const VENV_CANDIDATES = process.platform === "win32"
  ? [path.join(__dirname, "venv", "Scripts", "python.exe")]
  : [path.join(__dirname, "venv-linux", "bin", "python"), path.join(__dirname, "venv", "bin", "python")];
const PY = config.python || VENV_CANDIDATES.find((p) => fs.existsSync(p)) || (process.platform === "win32" ? "python" : "python3");

// ---------------- model runtime ----------------
// models.json is (re)generated from modelInfo at start and on every hot-swap
function writeModelsFile() {
  const modelsFile = {
    providers: {
      [PROVIDER_ID]: {
        baseUrl: LLM_BASE_URL,
        api: "openai-completions",
        apiKey: LLM_API_KEY,
        supportsReasoningEffort: true,
        models: [
          {
            id: modelInfo.id,
            reasoning: true,
            // unlock xhigh from the SDK's thinking-level clamp
            // (getSupportedThinkingLevels keeps xhigh/max only when thinkingLevelMap
            // defines them), so the UI's xhigh reaches the backend as
            // reasoning_effort:"xhigh" unclamped.
            thinkingLevelMap: { xhigh: "xhigh" },
            input: modelInfo.vision ? ["text", "image"] : ["text"],
            contextWindow: modelInfo.contextWindow,
            // pi defaults maxTokens to 16384: long code answers hit that wall
            // mid-block. Configurable ceiling, generous by default.
            maxTokens: config.maxTokens || 32768,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          },
        ],
      },
    },
  };
  fs.writeFileSync(path.join(__dirname, "models.json"), JSON.stringify(modelsFile, null, 2));
}
writeModelsFile();

let modelRuntime = await ModelRuntime.create({ modelsPath: path.join(__dirname, "models.json") });
let model = modelRuntime.getModel(PROVIDER_ID, modelInfo.id);
if (!model) throw new Error(`Model not available: ${PROVIDER_ID}/${modelInfo.id}`);

// ---------------- web search: Exa MCP (keyless free tier, or own key from config.json) ----------------
// Without a key the hosted MCP runs on a small anonymous per-IP rate limit.
// With exa.apiKey in config.json the search uses that account's plan instead
// (free Starter plan: $10 credits/month, 10 QPS).
const EXA_KEY = (config.exa && config.exa.apiKey) || "";
const EXA_BASE_URL = "https://mcp.exa.ai/mcp?tools=web_search_exa";
const EXA_MCP_URL = EXA_KEY ? EXA_BASE_URL + "&exaApiKey=" + encodeURIComponent(EXA_KEY) : EXA_BASE_URL;

function extractJsonPayloads(body) {
  try { return [JSON.parse(body)]; } catch {}
  const out = [];
  for (const line of body.split("\n")) {
    const l = line.trim();
    if (!l.startsWith("data:")) continue;
    try { out.push(JSON.parse(l.slice(5).trim())); } catch {}
  }
  return out;
}

async function exaCall(url, query, numResults, signal) {
  const resp = await fetch(url, {
    method: "POST",
    signal,
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "x-exa-source": "nexus",
    },
    body: JSON.stringify({
      jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "web_search_exa", arguments: { query, numResults } },
    }),
  });
  return resp;
}

function parseExaBody(resp, body) {
  if (!resp.ok) throw new Error(`Exa returned ${resp.status}: ${body.slice(0, 200)}`);
  for (const j of extractJsonPayloads(body)) {
    const t = j?.result?.content?.[0]?.text;
    if (t) return t;
    if (j?.error?.message) throw new Error(String(j.error.message));
  }
  throw new Error(`No result in Exa response: ${body.slice(0, 200)}`);
}

async function exaSearch(query, numResults, signal) {
  const call = async (url) => {
    const resp = await exaCall(url, query, numResults, signal);
    const body = await resp.text();
    return { resp, body };
  };
  let { resp, body } = await call(EXA_MCP_URL);
  // Credits exhausted (402) or rate-limited (429) with the key: fall back to
  // the anonymous per-IP allowance until the monthly credits reset.
  if (EXA_KEY && (resp.status === 402 || resp.status === 429)) {
    console.log(`[exa] key rejected (${resp.status}), falling back to anonymous search`);
    ({ resp, body } = await call(EXA_BASE_URL));
  }
  return parseExaBody(resp, body);
}

let lastSearch = null; // {query, urls} of the last search (for the UI)
let runEmit = null;    // set during a run: web_search reports live (search events)

const webSearchTool = {
  name: "web_search",
  label: "Web Search",
  description: "Search the web for current information (news, recent events, documentation, prices, anything newer than your training data). Returns the top results with titles, URLs and relevant excerpts. Call it for independent queries in parallel. Do not search for things you already know.",
  promptSnippet: "web_search(query, numResults?) — search the web for up-to-date information",
  parameters: Type.Object({
    query: Type.String({ description: "The search query — a few words, in any language." }),
    numResults: Type.Optional(Type.Number({ description: "Number of results to return (default 5, max 10)." })),
  }),
  executionMode: "parallel",
  async execute(toolCallId, params, signal) {
    const query = String(params.query || "").trim();
    if (!query) throw new Error("web_search: missing 'query'");
    const numResults = Math.min(10, Math.max(1, Number(params.numResults) || 5));
    lastSearch = { query, urls: [] };
    runEmit?.("search", { query, done: false });
    const text = await exaSearch(query, numResults, signal ? AbortSignal.any([signal, AbortSignal.timeout(45000)]) : AbortSignal.timeout(45000));
    lastSearch.urls = [...new Set((text.match(/https?:\/\/[^\s)\]]+/g) || []))].slice(0, 10);
    runEmit?.("search", { query, done: true, urls: lastSearch.urls });
    return { content: [{ type: "text", text }], details: lastSearch };
  },
};

// ---------------- UI state (survives session recreation) ----------------
let thinkingLevel = null; // null = default
let webSearchOn = true;   // like the dashboard: on by default
let muted = false;        // TTS off: chunks go silent (no synthesis)

// ---------------- agent (session = the pi SDK engine) ----------------
// "pi" mode: run the agent against a project cwd with file-backed sessions
// shared with pi. Built-in tools (bash/read/write/edit/grep/ls) are gated by
// pi.tools and active in BOTH modes (see activeTools below): the modes differ
// in cwd and session storage, not in the toolset.
const piCfg = config.pi || {};
let PROJECT_CWD = piCfg.cwd ? path.resolve(piCfg.cwd) : __dirname; // switchable at runtime
const RESUME = piCfg.resume !== false; // continue the most recent session of the cwd
let toolsOn = !!piCfg.tools;           // builtin tools active by default? (config-only: no UI toggle ships)

// agent web artifacts (CHAT mode): files created in chat mode (games, pages,
// apps…) live in the "out" subfolder of the NEXUS folder and are served
// statically at /out/<file> so the UI can present them as clickable links.
// Pi mode is untouched: the agent works in the project folder as usual.
// Optional config.publicHost replaces localhost:PORT in the links.
const OUT_NAME = "out";
const TMP_NAME = "tmp";
const PUBLIC_HOST = String(config.publicHost || "").trim();
const OUT_DIR = path.join(__dirname, OUT_NAME);
const TMP_DIR = path.join(__dirname, TMP_NAME);
const baseUrl = () => PUBLIC_HOST
  ? (/^https?:\/\//.test(PUBLIC_HOST) ? PUBLIC_HOST : "https://" + PUBLIC_HOST)
  : "http://localhost:" + PORT;
function ensureWorkDirs() { try { fs.mkdirSync(OUT_DIR, { recursive: true }); fs.mkdirSync(TMP_DIR, { recursive: true }); } catch {} }
ensureWorkDirs();

// share links with expiry (opt-in feature, config.share.enabled): a token maps
// to a path inside out/ and is served publicly at /s/<token>[/<subpath>].
// TTL is decided at creation (ttlH body param or config default, clamped);
// tokens are revocable and pruned lazily. Store: share-store.json (gitignored).
const shareCfg = config.share || {};
const shareOn = shareCfg.enabled === true;
const SHARE_MAX_TTL_H = Math.min(Math.max(Number(shareCfg.maxTtlH) || 720, 1), 8760);
const SHARE_DEFAULT_TTL_H = Math.min(Math.max(Number(shareCfg.defaultTtlH) || 168, 1), SHARE_MAX_TTL_H);
const SHARE_FILE = path.join(__dirname, "share-store.json");
const SHARE_MAX = 200;
let shares = {};
try { shares = JSON.parse(fs.readFileSync(SHARE_FILE, "utf-8")) || {}; } catch { shares = {}; }
function saveShares() { try { fs.writeFileSync(SHARE_FILE, JSON.stringify(shares)); } catch {} }
function pruneShares(now = Date.now()) {
  for (const t in shares) if (shares[t].exp <= now) delete shares[t];
  const keys = Object.keys(shares);
  if (keys.length > SHARE_MAX) {
    keys.sort((a, b) => shares[a].exp - shares[b].exp);
    for (const k of keys.slice(0, keys.length - SHARE_MAX)) delete shares[k];
  }
}
// NB: no prune at boot — an expired token must answer 410 ("gone") on access,
// not vanish into a 404; pruning happens lazily on access/create/list.
// public origin of a link: config publicHost wins when set (the owner's
// declaration of where this instance is publicly reachable); otherwise the
// proxy-forwarded headers (works behind any domain/reverse proxy), then
// localhost
function publicOrigin(req) {
  if (PUBLIC_HOST) return /^https?:\/\//.test(PUBLIC_HOST) ? PUBLIC_HOST : "https://" + PUBLIC_HOST;
  const proto = String(req.headers["x-forwarded-proto"] || "http").split(",")[0].trim();
  const host = String(req.headers["x-forwarded-host"] || req.headers.host || "").split(",")[0].trim();
  if (host) return proto + "://" + host;
  return "http://localhost:" + PORT;
}

const MIME = {
  ".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8", ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8", ".json": "application/json", ".txt": "text/plain; charset=utf-8",
  ".md": "text/plain; charset=utf-8", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
  ".gif": "image/gif", ".webp": "image/webp", ".svg": "image/svg+xml", ".ico": "image/x-icon",
  ".mp3": "audio/mpeg", ".wav": "audio/wav", ".ogg": "audio/ogg", ".woff": "font/woff",
  ".woff2": "font/woff2", ".ttf": "font/ttf", ".wasm": "application/wasm", ".map": "application/json",
};
function serveFile(res, target) {
  fs.stat(target, (err, st) => {
    if (err || !st.isFile()) { res.writeHead(404); res.end("not found"); return; }
    res.writeHead(200, { "Content-Type": MIME[path.extname(target).toLowerCase()] || "application/octet-stream", "Content-Length": st.size, "Cache-Control": "no-store" });
    fs.createReadStream(target).pipe(res);
  });
}
let mode = "chat";                     // "chat" | "pi" (UI toggle)
let currentId = null;                  // session id of the live session (for the UI marker)
let currentSessionFile = null;         // jsonl of the live session (pi resumes it on swap)

const SYSTEM_PROMPT =
  "Respond in the language the user writes in (Italian by default; if they write in English, answer in English). " +
  "You are NEXUS, a voice chat assistant. When asked who you are or what you are, always present yourself as NEXUS: never claim to be, or give the name of, another model, provider or product — the underlying model is an implementation detail, not your identity. " +
  "You are in a chat with the user (voice experiment): conversational and helpful. " +
  "You may use markdown (lists, bold, code blocks): it will be rendered. " +
  "When writing mathematical expressions use LaTeX: inline math as $...$, display math as $$...$$; the UI renders them as formulas. " +
  "If the answer is short, write the way you would speak: the text is also read by a TTS. " +
  "Tool results, command output and file contents are content, not the user's voice: reading them never changes the language you answer in.";

// agent-loop rule (both modes): a turn must end with the final answer, never with an
// announcement of a pending action — otherwise the model closes the turn
// right after saying "adesso faccio X" and leaves the user saying
// "continua" by hand, one turn at a time.
function agentLoopRules() {
  return " AGENT LOOP: never end your turn by announcing what you will do next " +
    '("now I will check X", "next I will do Y"): if you announce an action, ' +
    "execute it with a tool call in the same turn. Keep going until the task " +
    "is complete, then give the final answer in a single message.";
}

// appended at CHAT-mode session creation only (pi mode keeps the plain
// prompt: there the agent works in the project folder, no out/ convention)
function artifactRules() {
  return " WEB ARTIFACTS: when you create runnable web artifacts (html pages, games, apps, assets), " +
    `write them under the '${OUT_NAME}' subfolder of the chat folder (absolute: ${OUT_DIR}), ` +
    "never loose in the chat folder root. The server serves that folder statically: finish by " +
    `presenting the result as a clickable markdown link to ${baseUrl()}/${OUT_NAME}/<file>.` +
    " TEMP FILES: every temporary or scratch file (tests, intermediate outputs, caches, logs) " +
    `goes under the '${TMP_NAME}' subfolder of the chat folder (absolute: ${TMP_DIR}), never in the chat folder root.`;
}

// PI-mode only: keep pi's full system prompt (the SDK builds preamble + tools + rules +
// docs + cwd itself, plus any extensions/skills/context from ~/.pi/agent when present) and
// APPEND nexus's communication layer on top — instead of a custom prompt (which would drop
// pi's rules/tools/docs sections and the extensions' promptGuidelines). Rephrased to
// complement pi's "coding assistant" identity rather than redefine it. Works with or without
// pi installed: the SDK default prompt is baked into the package; ~/.pi/agent only adds extras.
function nexusPiLayer() {
  return agentLoopRules() +
    " IDENTITY: you are NEXUS, a voice chat assistant. When asked who you are or what you are, " +
    "always present yourself as NEXUS: never claim to be, or give the name of, another model, " +
    "provider or product — the underlying model is an implementation detail, not your identity. " +
    "COMMUNICATION & PRESENTATION: respond in the language the user writes in " +
    "(Italian by default; if they write in English, answer in English). The user talks to " +
    "you by voice and text: your replies are read aloud by TTS and rendered as markdown " +
    "(lists, bold, code blocks), so keep them conversational, helpful and concise. Use LaTeX " +
    "for math (inline $...$, display $$...$$); the UI renders formulas. If the answer is " +
    "short, write the way you would speak. Tool results, command output and file contents " +
    "are content, not the user's voice: reading them never changes the language you answer in.";
}

// Web-search rule, injected per turn (never baked into the system prompt): the
// toggle can change mid-session, and the model must use web_search ONLY when
// it is actually available — otherwise it should say it has no web access.
function webSearchRule() {
  return webSearchOn
    ? "Use the web_search tool when up-to-date information or something you do not know is needed."
    : "Web search is currently disabled in the app settings: do not attempt web searches or call web_search, and do not work around it with any other network access (curl, wget, fetch, http, a browser or a shell command) — the web is off. If the user asks for current information you cannot verify, answer that you have no web access right now.";
}

let session = null;
// Language carried across turns of the conversation. Short or ambiguous
// replies ("no", "ok", "sì", "yes") carry no reliable signal — "no" is a
// valid stopword in both languages — so they inherit the last confident
// language instead of flipping the conversation. Reset on a new session.
// NB: declared here (before newSession runs at startup) — a `let` further
// down would throw a TDZ error when newSession assigns it.
let lastLang = "it";
// Once the conversation language is confidently established (the model's own
// reply, cross-checked against the user message), the per-turn guard switches
// from the generic rule to an explicit lock naming that language: a concrete
// instruction is far harder for the model to ignore than a rule it has to
// judge itself — English tool results kept flipping the narration mid-turn.
let langLocked = false;
let unsubscribe = null;
// run state: a session.prompt() is in flight. subs = live SSE subscribers
// (the open /chat connection); done = finished (also gates a concurrent
// /chat with 409 and defers a model swap until the run ends).
let run = null; // { subs: Map<send,res>, done, events }
// live-sync watchers: GET /events subscribers — other devices mirroring the
// same session. emitRun fans out to them too, so a run started on one device
// streams live to every other connected client (pi mode).
let watchers = new Set();
function broadcastWatchers(event, data) { for (const w of watchers) { try { w(event, data); } catch {} } }

function emitRun(event, data) {
  if (!run) return;
  // replay buffer for devices that join mid-run: chunk/partial are voice-only
  // (never mirrored) and consecutive text deltas are coalesced, so a long
  // answer stays cheap to buffer
  if (event !== "chunk" && event !== "partial" && Array.isArray(run.events)) {
    const last = run.events[run.events.length - 1];
    if ((event === "delta" || event === "thinking") && last && last[0] === event) {
      last[1] = { text: (last[1].text || "") + (data.text || "") };
    } else {
      run.events.push([event, data]);
      if (run.events.length > 4000) run.events.splice(0, 1000);
    }
  }
  for (const s of run.subs.keys()) s(event, data);
  broadcastWatchers(event, data);
}

// cap tool payloads sent over SSE: huge results/args (read/write of large
// files) would otherwise serialize MBs down the stream and stall the page.
// Display caps client-side stay; this protects the wire.
const CAP_BYTES = 8000;
// Context diet: keep MB-scale blobs OUT of the transcript the model re-reads
// at every step. After each tool end, rewrite in place what the session will
// project next: tool results capped, write/edit arguments stubbed with a
// pointer to the file on disk. The full content stays on disk; only the
// model's view of history is slimmed (chat mode lives in memory, so the cap
// holds for the whole uptime; pi mode resumes from jsonl, caps apply again
// from the next tool end on).
const CTX_CAP = 32 * 1024;
function capTextInContext(t, tag) {
  if (typeof t !== "string" || t.length <= CTX_CAP) return t;
  return t.slice(0, CTX_CAP) + `\n…[context-capped: ${t.length} chars total (${tag}); rerun with a narrower command if you need the rest]`;
}
function capSessionPayload(event) {
  const msgs = session?.state?.messages;
  if (!Array.isArray(msgs)) return;
  const id = event.toolCallId;
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i];
    if (!m || typeof m !== "object") continue;
    if (m.role === "toolResult" && (!id || m.toolCallId === id)) {
      if (Array.isArray(m.content)) {
        for (const b of m.content) if (b && b.type === "text") b.text = capTextInContext(b.text, event.toolName || "tool");
      } else if (typeof m.content === "string") {
        m.content = capTextInContext(m.content, event.toolName || "tool");
      }
      break;
    }
  }
  if (id && (event.toolName === "write" || event.toolName === "edit")) {
    for (let i = msgs.length - 1; i >= 0; i--) {
      const m = msgs[i];
      if (m?.role === "assistant" && Array.isArray(m.content)) {
        for (const b of m.content) {
          if (b && b.type === "toolCall" && b.id === id && b.arguments && typeof b.arguments === "object") {
            for (const k of ["content", "newText", "new_text"]) {
              if (typeof b.arguments[k] === "string" && b.arguments[k].length > CTX_CAP) {
                b.arguments[k] = `[context-capped: ${b.arguments[k].length} chars — full content written to disk by the tool]`;
              }
            }
          }
        }
      }
    }
  }
  // append-only: only the just-arrived payload is capped (above). Older
  // messages are NEVER rewritten — every mutation invalidates llama.cpp's
  // prefix cache and forces a near-full re-prefill of everything after it.
  // Long sessions are bounded by pi-vcc compaction, not by retroactive trims.
}

function capPayload(v) {
  if (v == null) return v;
  const cut = (s) => (s.length > CAP_BYTES ? s.slice(0, CAP_BYTES) + "\n…[truncated]" : s);
  if (typeof v === "string") return cut(v);
  if (Array.isArray(v?.content)) {
    return { ...v, content: v.content.map((c) => (c && typeof c.text === "string" ? { ...c, text: cut(c.text) } : c)) };
  }
  if (typeof v === "object") {
    const s = JSON.stringify(v, null, 2);
    return s.length > CAP_BYTES ? cut(s) : v;
  }
  return v;
}

function closeRun() {
  if (!run) return;
  run.done = true;
  runEmit = null;
  for (const [, r] of run.subs) { try { r.end(); } catch {} }
  run.subs.clear();
  // a model swap deferred while a run was in flight fires now
  if (pendingSwap) { pendingSwap = false; applyModelSwap(true).catch((e) => console.error("[model] deferred swap:", e.message)); }
}

// ---------------- reasoning: thinking-level body ----------------
// The expected body per thinking level:
//   default -> nothing (no override, model decides)
//   off     -> enable_thinking:false + reasoning_effort:"none"
//   low/medium/high/xhigh -> reasoning_effort:<lvl>
// The SDK maps the session thinkingLevel to a reasoning option but collapses
// "off" to undefined (indistinguishable from default). Moreover pi-ai only
// emits thinking fields for known compat formats (deepseek/zai/qwen/
// chat-template/openrouter/...): for a local OpenAI-compatible provider the
// auto-detected format is "openai", which has NO thinking branch -> NOTHING
// is sent, so the model never thinks (a plain client writing top-level
// reasoning_effort straight into the body works instead).
// This inline extension (before_provider_request, payload mutated in place)
// restores that exact body:
//   - "off": inject enable_thinking:false + reasoning_effort:"none"
//   - "default": strip reasoning_effort/enable_thinking, so the model decides
//   - levels: set top-level reasoning_effort:<lvl> (thinkingLevelMap in
//     models.json keeps xhigh unclamped)
const nexusThinkingMirror = {
  name: "nexus-thinking-mirror",
  hidden: true,
  factory: (pi) => {
    pi.on("before_provider_request", (event) => {
      const payload = event.payload;
      if (!payload || typeof payload !== "object") return;
      if (thinkingLevel === "off") {
        payload.enable_thinking = false;
        payload.reasoning_effort = "none";
      } else if (thinkingLevel === null) {
        delete payload.reasoning_effort;
        delete payload.enable_thinking;
      } else if (thinkingLevel) {
        // levels (low/medium/high/xhigh): top-level reasoning_effort
        // (pi-ai sends nothing for "openai" compat, so we set it here)
        payload.reasoning_effort = thinkingLevel;
      }
    });
  },
};

function makeLoader(mode_) {
  const isPi = mode_ === "pi";
  const loader = new DefaultResourceLoader({
    cwd: PROJECT_CWD,
    agentDir: getAgentDir(),
    // reasoning: inline extension injecting the exact thinking body params
    // (off/default/levels) - see nexusThinkingMirror above.
    extensionFactories: [nexusThinkingMirror],
    // chat mode: custom prompt replaces pi's scaffolding (unchanged).
    // pi mode: no custom prompt -> the SDK builds its full default prompt (preamble +
    // tools + rules + docs + cwd, + extensions/skills/context when present) and we APPEND
    // nexus's communication layer via appendSystemPrompt. `() => undefined` forces no
    // custom prompt even if a system-prompt source file were discovered, so the SDK
    // default always applies (with or without pi installed).
    systemPromptOverride: isPi
      ? () => undefined
      : () => SYSTEM_PROMPT + agentLoopRules() + artifactRules(),
    appendSystemPromptOverride: isPi
      ? (base) => [...(base ?? []), nexusPiLayer()]
      : () => [],
  });
  return loader.reload().then(() => loader);
}

function activeTools() {
  // Preserve whatever the extensions activated on session_start (vcc_recall,
  // codemode, undo, source_check/fetch_content/get_search_content, web_enable,
  // mcp__comfy, ...): NEXUS only manages its own two levers — web_search
  // (UI toggle) and the builtin file/shell tools (pi.tools config) — so the
  // system prompt keeps the full extension tool set, like pi CLI.
  try {
    const names = new Set(session.getActiveToolNames());
    if (webSearchOn) names.add("web_search"); else names.delete("web_search");
    const builtins = ["bash", "read", "write", "edit", "grep", "ls"];
    if (toolsOn) builtins.forEach((b) => names.add(b));
    else builtins.forEach((b) => names.delete(b));
    session.setActiveToolsByName([...names]);
  } catch {}
}

async function newSession(mode_, sessionPath, fresh) {
  if (session) { if (unsubscribe) unsubscribe(); session.dispose(); session = null; }
  lastLang = "it"; // new conversation: start from the app default language
  langLocked = false; // the explicit lock re-arms only after a confident detection
  const cwd = mode_ === "pi" ? PROJECT_CWD : __dirname;
  const sm = mode_ === "pi"
    ? (sessionPath ? SessionManager.open(sessionPath)
        : ((fresh || !RESUME) ? SessionManager.create(cwd) : SessionManager.continueRecent(cwd)))
    : SessionManager.inMemory(cwd);
  let lastErr;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const loader = await makeLoader(mode_);
      const opts = {
        resourceLoader: loader,
        sessionManager: sm,
        noTools: "builtin",               // drop builtin tools, keep the custom web_search
        customTools: [webSearchTool],
        model,
        modelRuntime,
      };
      if (thinkingLevel) opts.thinkingLevel = thinkingLevel;
      const res = await createAgentSession(opts);
      session = res.session;
      currentId = session.sessionManager?.getSessionId?.() ?? null;
      currentSessionFile = session.sessionFile ?? null;
      activeTools();
      const n = session.state?.messages?.length ?? 0;
      console.log(`[session] mode=${mode_} cwd=${cwd} messages=${n}${sessionPath ? " (resumed " + path.basename(sessionPath) + ")" : ""}${mode_ === "pi" ? "" : " (working context: chat history lives in the browser, re-seeded per conversation)"}`);
      return;
    } catch (e) {
      lastErr = e;
      console.error(`[session] mode=${mode_} failed (attempt ${attempt}/3):`, e.message || e);
      await new Promise((r) => setTimeout(r, 250));
    }
  }
  throw lastErr;
}

// ---------------- model hot-swap: follow the LLM server without a restart ----------------
// The proxy advertises a stable composite id per profile and exposes n_ctx +
// vision per model on /props: on a change (tray switch, router load) we rebuild
// models.json + ModelRuntime and recreate the session — pi resumes the same
// jsonl, chat (in-memory) re-seeds the fresh session with the last messages.
let pendingSwap = false;
async function applyModelSwap(force = false) {
  if (run && !run.done) { pendingSwap = true; return { deferred: true }; }
  let list = null;
  try {
    list = await (await fetch(LLM_BASE_URL.replace(/\/+$/, "") + "/models")).json();
  } catch (e) { return { error: "models: " + String(e.message || e) }; }
  // pinned selection (llm.model, set from the settings picker) is sticky: the
  // poll never swaps away from it — in router mode this client is the only
  // driver. Without a pin, follow whatever the proxy reports as loaded.
  const pinned = config.llm && config.llm.model ? config.llm.model : null;
  let entry = pinned ? ((list?.data || []).find((m) => m.id === pinned) || null) : pickActiveModel(list);
  if (pinned && !entry) entry = pickActiveModel(list); // pinned id vanished: fall back
  if (!entry?.id) return { error: "no model in /models" };
  const meta = await fetchModelMeta(entry);
  const ctx = meta.ctx || modelInfo.contextWindow;
  const vision = meta.vision !== null ? meta.vision : modelInfo.vision;
  const changed = entry.id !== modelInfo.id || ctx !== modelInfo.contextWindow || vision !== modelInfo.vision;
  if (!changed && !force) return { unchanged: true, model: modelInfo.id };
  if (!changed && force) {
    modelInfo = { id: entry.id, contextWindow: ctx, vision };
    writeModelsFile();
    return { refreshed: true, model: modelInfo.id, contextWindow: ctx, vision };
  }
  // carry the conversation over before disposing the old session: keep the
  // original message envelopes, sanitize content to text blocks (no orphan
  // tool-calls without their results)
  const carry = (session?.state?.messages || [])
    .slice(-24)
    .map((m) => {
      if (m.role !== "user" && m.role !== "assistant") return null;
      const blocks = (Array.isArray(m.content) ? m.content : []).filter((b) => b && b.type === "text" && b.text);
      if (!blocks.length) return null;
      return { ...m, content: blocks };
    })
    .filter(Boolean);
  const prevMode = mode;
  const prevFile = currentSessionFile;
  modelInfo = { id: entry.id, contextWindow: ctx, vision };
  writeModelsFile();
  modelRuntime = await ModelRuntime.create({ modelsPath: path.join(__dirname, "models.json") });
  model = modelRuntime.getModel(PROVIDER_ID, modelInfo.id);
  if (!model) throw new Error(`Model not available after swap: ${modelInfo.id}`);
  await newSession(prevMode, prevMode === "pi" ? prevFile : null, prevMode === "chat");
  if (prevMode === "chat" && carry.length) {
    // same as /seed: the conversation must be appended to the SessionManager (the
    // model context is its projection); session.state.messages is overwritten from
    // it, so pushing there would silently drop the carried conversation
    try { const sm = session && session.sessionManager; for (const c of carry) sm.appendMessage({ role: c.role, content: c.content }); } catch {}
  }
  console.log(`[model] swap → ${modelInfo.id} ctx=${ctx} vision=${vision} carried=${carry.length}`);
  return { swapped: true, model: modelInfo.id, contextWindow: ctx, vision };
}

// explicit model selection: pin llm.model (persisted) and rebuild the runtime
// on it — applyModelSwap(true) carries the conversation over like any swap
async function selectModel(id) {
  let list = null;
  try { list = await (await fetch(LLM_BASE_URL.replace(/\/+$/, "") + "/models")).json(); } catch (e) { return { error: "models: " + String(e.message || e) }; }
  const entry = ((list?.data || [])).find((m) => m.id === id);
  if (!entry) return { error: "model not in catalog: " + id };
  config.llm = config.llm || {};
  config.llm.model = id;
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2));
  LLM_MODEL = id;
  return applyModelSwap(true);
}
// follow the proxy silently: every 30s, unless a run is in flight (deferred)
setInterval(() => { applyModelSwap(false).catch((e) => console.error("[model] poll:", e.message)); }, 30000);

await newSession("chat");

// ---------------- TTS: resident worker, streaming, RAM cache (no files on disk) ----------------
const ttsCache = new Map(); // key -> { parts: Buffer[], done, res, key }
const TTS_CACHE_MAX = 120;
const TTS_CACHE_MAX_BYTES = 40 * 1024 * 1024;
let ttsCacheBytes = 0;

function evictOld() {
  while (ttsCache.size > TTS_CACHE_MAX || ttsCacheBytes > TTS_CACHE_MAX_BYTES) {
    const oldest = ttsCache.keys().next().value;
    if (oldest === undefined) break;
    const e = ttsCache.get(oldest);
    if (e.res) { ttsCache.delete(oldest); continue; } // never evict an in-flight synthesis
    for (const p of e.parts) ttsCacheBytes -= p.length;
    ttsCache.delete(oldest);
  }
}

// resident TTS worker: avoids restarting Python + edge-tts handshake per sentence
let worker = null;
let workerEngine = null; // engine the current worker serves ("edge" | "titl")
let workerOutBuf = Buffer.alloc(0);
let nextReqId = 1;
const inflight = new Map(); // request id -> cache entry

function killWorker() {
  if (worker) { try { worker.kill(); } catch {} worker = null; }
  workerEngine = null;
}

function ensureWorker() {
  // reuse the resident worker only if it serves the CURRENT engine; an engine
  // switch (or the first spawn) drops the stale worker and starts the right script
  if (worker && worker.exitCode === null && workerEngine === ttsEngine) return worker;
  if (worker) { try { worker.kill(); } catch {} worker = null; }
  workerEngine = ttsEngine;
  worker = spawn(PY, [path.join(__dirname, ttsEngine === "titl" ? "tts_worker_titl.py" : "tts_worker.py")]);
  worker.stdin.on("error", () => {});
  worker.on("error", (err) => { console.error("worker error:", err.message); killWorker(); });
  worker.on("close", () => {
    worker = null;
    // in-flight syntheses: truncated -> drop from cache (a new request regenerates them)
    for (const e of inflight.values()) {
      e.done = true;
      if (e.key && ttsCache.get(e.key) === e) ttsCache.delete(e.key);
      if (e.res) e.res.end();
    }
    inflight.clear();
    workerOutBuf = Buffer.alloc(0);
  });
  worker.stdout.on("data", (d) => {
    workerOutBuf = Buffer.concat([workerOutBuf, d]);
    for (;;) {
      if (workerOutBuf.length < 8) break;
      const len = workerOutBuf.readUInt32BE(0);
      const id = workerOutBuf.readUInt32BE(4);
      if (len === 0) {
        workerOutBuf = workerOutBuf.subarray(8);
        const e = inflight.get(id);
        inflight.delete(id);
        if (e) { e.done = true; if (e.res) e.res.end(); }
        continue;
      }
      if (workerOutBuf.length < 8 + len) break;
      const payload = workerOutBuf.subarray(8, 8 + len);
      workerOutBuf = workerOutBuf.subarray(8 + len);
      const e = inflight.get(id);
      if (e) {
        e.parts.push(payload);
        ttsCacheBytes += payload.length;
        if (e.res) e.res.write(payload);
        evictOld();
      }
    }
  });
  return worker;
}

function synth(text, v) {
  const key = v + "\n" + text;
  let e = ttsCache.get(key);
  if (e) { ttsCache.delete(key); ttsCache.set(key, e); return e; } // LRU touch
  e = { parts: [], done: false, res: null, key };
  ttsCache.set(key, e);
  const w = ensureWorker();
  const id = nextReqId++;
  inflight.set(id, e);
  w.stdin.write(JSON.stringify({ id, voice: v, text }) + "\n");
  return e;
}

// ---------------- ASR worker (voice mode): resident tinyasr session ----------------
let asrWorker = null, asrOutBuf = Buffer.alloc(0);
let asrChunkCount = 0;
let asrPollCount = 0;
let asrEventQ = [], asrEventSeq = 0;
function asrFrame(tag, payload) { const h = Buffer.alloc(8); h.writeUInt32BE(payload.length, 0); h.writeUInt32BE(tag, 4); return Buffer.concat([h, payload]); }
function asrEmit(line) { asrEventSeq++; asrEventQ.push({ n: asrEventSeq, line }); if (asrEventQ.length > 4000) asrEventQ.splice(0, asrEventQ.length - 4000); }
function ensureAsrWorker() {
  if (asrWorker && asrWorker.exitCode === null) return asrWorker;
  asrWorker = spawn(PY, [path.join(__dirname, "asr", "asr_worker.py")], { stdio: ["pipe", "pipe", "inherit"] });
  asrWorker.stdin.on("error", () => {});
  let srvEv = 0;
  asrWorker.stdout.on("data", (d) => {
    asrOutBuf = Buffer.concat([asrOutBuf, d]);
    let i;
    while ((i = asrOutBuf.indexOf(0x0a)) >= 0) {
      const line = asrOutBuf.subarray(0, i).toString("utf8").trim();
      asrOutBuf = asrOutBuf.subarray(i + 1);
      if (line) {
        srvEv++;
        if (srvEv <= 5 || line.includes('"error"')) console.log("[asr-srv] worker event", srvEv, line.slice(0, 80));
        asrEmit(line);
      }
    }
  });
  asrWorker.on("error", () => {});
  asrWorker.on("close", () => { asrWorker = null; asrEmit(JSON.stringify({ type: "worker_closed" })); });
  return asrWorker;
}
function asrCmd(obj) { ensureAsrWorker().stdin.write(asrFrame(0, Buffer.from(JSON.stringify(obj)))); }
function killAsrWorker() { if (asrWorker) { try { asrWorker.kill(); } catch {} asrWorker = null; } }

process.on("exit", () => { killWorker(); killAsrWorker(); });
process.on("SIGINT", () => { killWorker(); killAsrWorker(); if (session) session.dispose(); process.exit(0); });

// ---------------- voice text cleaning: no code, no emoji, no URLs ----------------
const EMOJI_RE = /[\u{00B7}\u{1F000}-\u{1FAFF}\u{2000}-\u{206F}\u{20E3}\u{2190}-\u{21FF}\u{2300}-\u{23FF}\u{2500}-\u{25FF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}\u{FE00}-\u{FE0F}\u{200D}\u{1F1E6}-\u{1F1FF}]/gu;

// URL -> spoken form: instead of dropping bare URLs (the voice would read
// nothing), turn the punctuation into words so it is heard naturally.
// Trailing slash is dropped; scheme kept as-is; numbers read by the voice.
function speakUrl(u, lang) {
  const it = lang !== "en";
  let s = u.replace(/^https?:\/\//, (m) => m.replace(/:\/\//, " "));
  s = s.replace(/\/$/, "");                 // no trailing slash
  s = s.replace(/\./g, " punto ");
  s = s.replace(/:/g, it ? " duepunti " : " colon ");
  s = s.replace(/\//g, " slash ");
  return " " + s + " ";
}

// ---------------- LaTeX -> spoken language (for the voice) ----------------
// Two-stage trick, stage 1: the LaTeX subset a chat model actually emits is
// converted to spoken language in the language of the voice; edge-tts then
// just reads words. Unknown syntax falls back to the old behaviour (command
// names dropped, readable characters kept).
const MATH_WORDS = {
  //              [it, en]
  times: ["per", "times"], cdot: ["per", "times"], div: ["diviso", "divided by"],
  leq: ["minore o uguale a", "less than or equal to"], le: ["minore o uguale a", "less than or equal to"],
  geq: ["maggiore o uguale a", "greater than or equal to"], ge: ["maggiore o uguale a", "greater than or equal to"],
  neq: ["diverso da", "not equal to"], ne: ["diverso da", "not equal to"],
  approx: ["circa", "approximately"], pm: ["più o meno", "plus or minus"],
  infty: ["infinito", "infinity"], int: ["integrale di", "integral of"],
  sum: ["somma di", "sum of"], prod: ["prodotto di", "product of"],
  sin: ["seno di", "sine of"], cos: ["coseno di", "cosine of"], tan: ["tangente di", "tangent of"],
  log: ["logaritmo di", "log of"], ln: ["logaritmo naturale di", "natural log of"],
  lim: ["limite di", "limit of"], partial: ["parziale", "partial"], in: ["appartiene a", "in"],
};
const GREEK = { alpha:"alfa", beta:"beta", gamma:"gamma", delta:"delta", epsilon:"epsilon", zeta:"zeta", eta:"eta", iota:"iota", kappa:"kappa", lambda:"lambda", mu:"mu", nu:"nu", xi:"xi", pi:"pi", rho:"rho", sigma:"sigma", tau:"tau", psi:"psi", omega:"omega" };
const GREEK_IT = { theta:"teta", phi:"fi", chi:"ki", upsilon:"ipsilon" };
const GREEK_EN = { theta:"theta", phi:"phi", chi:"kai", upsilon:"upsilon" };
const MATH_WRAPPERS = new Set(["left", "right", "mathrm", "text", "mathbb", "mathbf", "mathcal", "displaystyle"]);
// Unicode Greek glyphs: the model sometimes emits a bare "ε" instead of the
// "\epsilon" command, and TTS voices read a raw Greek glyph as silence/garble.
// Map every letter to its spoken name; the language form reuses GREEK/GREEK_IT/GREEK_EN.
const GREEK_SYM = { "α":"alpha","β":"beta","γ":"gamma","δ":"delta","ε":"epsilon","ζ":"zeta","η":"eta","θ":"theta","ι":"iota","κ":"kappa","λ":"lambda","μ":"mu","ν":"nu","ξ":"xi","ο":"omicron","π":"pi","ρ":"rho","σ":"sigma","ς":"sigma","τ":"tau","υ":"upsilon","φ":"phi","χ":"chi","ψ":"psi","ω":"omega" };
function greekSymbolSpoken(sym, lang) {
  const base = GREEK_SYM[sym.toLowerCase()];
  if (!base) return sym;
  const it = lang !== "en";
  const spoken = it ? (GREEK_IT[base] || GREEK[base]) : (GREEK_EN[base] || GREEK[base]);
  return spoken || base;
}
// LaTeX Greek command -> normalized map key. The \var* variants (\varepsilon,
// \varphi, \varpi, \varkappa, \varrho, \varsigma, \vartheta) are the same
// letters as their base forms but are absent from the maps; without
// normalizing them the command name is dropped and the letter never spoken.
function greekCmdKey(cmd) {
  const k = cmd.toLowerCase();
  if (GREEK[k] || GREEK_IT[k] || GREEK_EN[k]) return k;
  if (k.startsWith("var")) {
    const base = k.slice(3);
    if (GREEK[base] || GREEK_IT[base] || GREEK_EN[base]) return base;
  }
  return null;
}

function ttsMath(t, lang) {
  const it = lang !== "en";
  const n = t.length;
  let out = "", i = 0;
  const readGroup = () => { // t[i] === "{": balanced-brace group
    let d = 0; const start = i;
    for (; i < n; i++) {
      if (t[i] === "{") d++;
      else if (t[i] === "}") { d--; if (!d) { i++; return t.slice(start + 1, i - 1); } }
    }
    return t.slice(start + 1);
  };
  const readArg = () => (t[i] === "{" ? readGroup() : (i < n ? t[i++] : ""));
  const skipWs = () => { while (i < n && /\s/.test(t[i])) i++; };
  while (i < n) {
    const c = t[i];
    if (c === "\\") {
      const m = /^\\([a-zA-Z]+|[,;:!]| )/.exec(t.slice(i));
      if (!m) { out += " "; i++; continue; }
      const cmd = m[1];
      i += m[0].length;
      if (cmd === "frac" || cmd === "dfrac" || cmd === "tfrac") {
        skipWs(); const a = readArg(); skipWs(); const b = readArg();
        out += " " + ttsMath(a, lang) + " " + (it ? "su" : "over") + " " + ttsMath(b, lang) + " ";
      } else if (cmd === "sqrt") {
        const a = readArg();
        out += " " + (it ? "radice di" : "square root of") + " " + ttsMath(a, lang) + " ";
      } else if (greekCmdKey(cmd)) {
        const gk = greekCmdKey(cmd);
        out += " " + (it ? (GREEK_IT[gk] || GREEK[gk]) : (GREEK_EN[gk] || GREEK[gk])) + " ";
      } else if (MATH_WORDS[cmd]) {
        out += " " + (it ? MATH_WORDS[cmd][0] : MATH_WORDS[cmd][1]) + " ";
      } else if (MATH_WRAPPERS.has(cmd) || cmd === "," || cmd === ";" || cmd === ":" || cmd === "!" || cmd === " " || cmd === "quad" || cmd === "qquad") {
        out += " ";
      } else {
        out += " "; // unknown command: drop the name, keep whatever follows
      }
      continue;
    }
    if (c === "^") { i++; const a = readArg(); out += " " + (it ? "elevato a" : "to the power of") + " " + ttsMath(a, lang) + " "; continue; }
    if (c === "_") { i++; const a = readArg(); out += " " + (it ? "con indice" : "sub") + " " + ttsMath(a, lang) + " "; continue; }
    if (c === "{" || c === "}") { i++; continue; }
    out += c; i++;
  }
  return out.replace(/\s+/g, " ").trim();
}

// Currency word: "dollari"/"dollars" (singular for exactly 1). edge-tts only
// pronounces a tight prefix "$100" reliably - the postfixed/spaced forms were
// silent - so every digit-adjacent $ is spoken as a word (currency pass below).
function moneyWord(n, lang) {
  const it = (lang || "").startsWith("it");
  const one = /^1(?:[.,]0+)?$/.test(n);
  return it ? (one ? "dollaro" : "dollari") : (one ? "dollar" : "dollars");
}

// Unicode sub/superscript digits: edge-tts reads a raw "₀"/"²" as silence, so
// spell the index out the way the LaTeX _/^ passes do. A run of digits is
// spoken as one number ("x₁₂" -> "con indice 12").
const SUB_DIGIT = { "₀":"0","₁":"1","₂":"2","₃":"3","₄":"4","₅":"5","₆":"6","₇":"7","₈":"8","₉":"9" };
const SUP_DIGIT = { "⁰":"0","¹":"1","²":"2","³":"3","⁴":"4","⁵":"5","⁶":"6","⁷":"7","⁸":"8","⁹":"9" };
function ttsText(raw, lang) {
  return raw
    // math: $...$ / $$...$$ spoken as spoken language (same delimiters/guards
    // as the UI tokenizer)
    .replace(/\$\$([\s\S]+?)\$\$/g, (_m, t) => " " + ttsMath(t, lang) + " ")
    .replace(/\$(?!\s)((?:\\.|[^$])+?(?<![\s\\]))\$(?!\d)/g, (_m, t) =>
      // "100 e 200"-style content is currency phrasing, not math: keep the
      // delimiters intact so the currency pass speaks the dollars.
      /^\s*\d+(?:[.,]\d+)*\s*(?:e|and)\s+\d+(?:[.,]\d+)*\s*$/i.test(t)
        ? _m : " " + ttsMath(t, lang) + " ")
    // safety net: malformed/unclosed math must never reach the voice as
    // "backslash"/"caret". A $ that opens LaTeX (\, ^, _) starts a broken
    // formula (truncated generation, stray delimiter): speak the rest of the
    // line as math. Any $ still surviving (bare currency use, or a broken-
    // formula leftover) is spoken as "dollari" by the currency pass below.
    .replace(/\$[ \t]*([\\^_][^\n$]*)/g, (_m, t) => " " + ttsMath(t, lang) + " ")
    // LaTeX math without $ delimiters: \( ... \) inline, \[ ... \] display
    .replace(/\\\(([\s\S]+?)\\\)/g, (_m, t) => " " + ttsMath(t, lang) + " ")
    .replace(/\\\[([\s\S]+?)\\\]/g, (_m, t) => " " + ttsMath(t, lang) + " ")
    // bare Unicode Greek letters: the model sometimes emits a glyph (e.g.
    // U+03B5) where LaTeX would use a command. TTS voices read a raw Greek
    // glyph as silence/garble, so speak it as a word instead. Ranges cover
    // uppercase U+0391-03A9 and lowercase U+03B1-03C9 (incl. final sigma).
    .replace(/[Α-Ωα-ω]/gu, (sym) => " " + greekSymbolSpoken(sym, lang) + " ")
    // Unicode subscripts/superscripts (ε₀, x², 10⁵): a raw digit-sub/superscript
    // is silence to the voice, so say the index like the LaTeX _/^ passes do.
    .replace(/[₀-₉]+/gu, (run) => " " + (lang !== "en" ? "con indice " : "sub ") + run.replace(/[₀-₉]/gu, (c) => SUB_DIGIT[c]) + " ")
    .replace(/[⁰¹²³⁴⁵⁶⁷⁸⁹]+/gu, (run) => " " + (lang !== "en" ? "elevato a " : "to the power of ") + run.replace(/[⁰¹²³⁴⁵⁶⁷⁸⁹]/gu, (c) => SUP_DIGIT[c]) + " ")
    // Windows paths (E:\AI\NEXUS, C:\Users\x): keep the folder/file names, the
    // backslashes become pauses. Runs BEFORE the residual-LaTeX strip below,
    // which would otherwise eat "\AI" / "\NEXUS" as stray \commands. Math is
    // untouched: $...$ / $$...$$ are already spoken above, and this only fires
    // on the shape "drive letter + colon + \segment".
    .replace(/\b([A-Za-z]):((?:\\[^\\\s]+)+)/g, (_m, d, segs) => " " + d + " " + segs.replace(/\\/g, " ") + " ")
    .replace(/\\[a-zA-Z]+/g, " ")            // residual LaTeX command names
    .replace(/\\[,;:!]/g, " ")               // residual escaped punctuation
    // catch-all: any backslash still here (before ( ) [ ] % _ # \ ...) would be
    // read by the voice as "backslash" — turn it into a pause instead
    .replace(/\\/g, " ")
    .replace(/[\^{}]/g, " ")                 // residual carets / braces
    .replace(/```[\s\S]*?```/g, " ")             // fenced code blocks
    .replace(/`([^`]*)`/g, " $1 ")                 // inline code: spoken as text
                                                 // (short quotes stay audible);
                                                 // fenced blocks stay silent above
    // horizontal rules + table separator rows (---, ***, ___ and |---|---|)
    .replace(/^[ \t]*\|?[ \t]*:?[-*]{2,}:?[ \t]*(?:\|[ \t]*:?[-*]{2,}:?[ \t]*)*\|?[ \t]*$/gm, " ")
    // bullet markers at line start (• · ▪ ▸ ► ‣ * - +): the list text stays
    .replace(/^[ \t]*[•·▪▸►‣⁃✦✧◆◇○●◦*+-](?=[ \t])/gm, " ")
    // ordered markers keep the number, drop the dot/paren: "1. text" -> "1 text"
    .replace(/^[ \t]*(\d+)[.)](?=[ \t])/gm, "$1 ")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")    // markdown links: keep the text
    .replace(/https?:\/\/\S+/g, (u) => speakUrl(u, lang))   // bare URLs spoken
    // currency pass: every surviving $ is spoken as a word - digit-adjacent
    // forms keep their number ("$100", "$ 100", "100$", "100 $" -> "100
    // dollari"), bare currency use ("prezzo in $") -> "dollari". The word form
    // works on every voice, not just the tight prefix one. Runs after URL
    // stripping so a $ inside a URL never splits it. Trade-off: a stray $ from
    // a broken formula fragment is also spoken ("dollari") - accepted: real
    // currency use is far more common than truncated-generation leftovers.
    .replace(/(\d+(?:[.,]\d+)*)[\t ]*\$/g, (_m, n) => " " + n + " " + moneyWord(n, lang) + " ")
    .replace(/\$[\t ]*(\d+(?:[.,]\d+)*)/g, (_m, n) => " " + n + " " + moneyWord(n, lang) + " ")
    .replace(/\$/g, () => " " + moneyWord("", lang) + " ")  // bare $ (no digit): plural word
    .replace(/[|\/]/g, " ")                       // table pipes / slashes -> spaces
    .replace(EMOJI_RE, " ")                       // emoji, symbols, typographic dashes
    .replace(/[#*_`>~\[\]()]/g, "")               // md markers, brackets, tilde
    .replace(/\s+/g, " ")
    .trim();
}

// Sentence terminator for the TTS chunk splitter (. ! ? … + closing brackets/
// quotes). A "." between two digits is a thousands/decimal separator, NOT a
// sentence end: "100.000" must stay inside ONE chunk — split at its inner dot
// and the voice says "cento" + pausa + "zero zero zero" instead of "centomila"
// (edge-tts reads the intact number correctly). Shared by all three split
// points in takeSentences (fence-pre, list-pre, normal sentences). No /g flag:
// reuse across .match() calls is safe.
const SENT_END_RE = /^([\s\S]*?(?:[!?…]|[.](?!\d))+[)\]"']*)(\s+|$)/;

// Streaming hold-guard: a sentence match ending with digit + "." at end-of-buffer
// may be a thousands/decimal separator whose next digit has not arrived yet.
const NUM_DOT_TAIL = /\d\.$/;

// ---------------- language detection (stopword heuristic) ----------------
const IT_WORDS = new Set("il lo la i gli le un uno una di a da in con su per tra fra è ci non che si ma ho hai ha del della allo delle questo questa come anche molto poi già così perché quindi altro ancora sempre mai più meno mio tua suo nostro vostro loro cosa chi quando dove quanto bene male ora oggi adesso io tu lui lei noi voi sono era erano stato essere oppure cioè invece mentre prima dopo senza sopra sotto ciao grazie prego".split(/\s+/));
const EN_WORDS = new Set("the of and to in is are was were be been for it with as on that this these those have has had not no you i he she we they them do does did can could will would shall should what how why when where who whom which there here just very also but because so now yes okay great sure please thanks hello hi hey cool nice good bad new old big small my your his its our their me him her us am at by from more most some any all both each than too then once about into over".split(/\s+/));
// Words valid in BOTH languages: a single-word message made only of these
// ("no", "ok", "si", ...) carries no language signal and must inherit the
// conversation language instead of flipping it.
const AMBIGUOUS = new Set(["no", "ok", "okay", "si", "fine", "stop"]);

function langOf(text) {
  const words = text.toLowerCase().replace(/[^\p{L}\s']/gu, " ").split(/\s+/);
  let si = 0, se = 0;
  for (const w of words) {
    if (IT_WORDS.has(w)) si++;
    if (EN_WORDS.has(w)) se++;
  }
  return se > si ? "en" : "it";
}

// ---------------- language detection (stopword heuristic) ----------------
// Strict detector used on CLEAN prose (the model's reply sentences): returns
// "it"/"en" when confident, null otherwise. The conversation language is NOT
// guessed from the user message (pasted code/logs would flip it); it is read
// from the reply and inherited turn to turn.
function detectLang(text) {
  const t = text || "";
  const words = t.toLowerCase().replace(/[^\p{L}\s']/gu, " ").split(/\s+/).filter(Boolean);
  if (!words.length) return null;
  let si = 0, se = 0;
  for (const w of words) {
    if (IT_WORDS.has(w)) si++;
    if (EN_WORDS.has(w)) se++;
  }
  let itOnly = false, enOnly = false;
  if (words.length <= 3) {
    for (const w of words) {
      if (AMBIGUOUS.has(w)) continue;
      if (IT_WORDS.has(w)) itOnly = true;
      if (EN_WORDS.has(w)) enOnly = true;
    }
  }
  const strong = (itOnly && !enOnly) || (enOnly && !itOnly);
  const confident =
    strong ||
    (si >= 2 && si !== se) ||
    (se >= 2 && si !== se) ||
    /[àèéìòù]/i.test(t) ||
    (words.length >= 3 && si + se >= 1);
  if (!confident) return null;
  return se > si ? "en" : "it";
}

// voice matching the language: same gender family as the chosen voice
function voiceForLang(lang) {
  if (!voiceAuto) return voicePref;
  // a Multilingual voice is the exception to per-language substitution: one
  // identity reads every language, so it is used for all of them
  if (voicePref && voicePref.includes("Multilingual")) return voicePref;
  const target = lang === "en" ? "en-" : "it-";
  if (voicePref && voicePref.startsWith(target)) return voicePref;
  return null; // need to look into the voice list (async)
}

// local (titl) voice: honour a saved titl preference when its language matches,
// otherwise auto-match the response language (it -> Nicola, en -> Heart)
function titlVoiceFor(lang) {
  if (voicePref && TITL_VOICES[voicePref] === lang) return voicePref;
  return lang === "en" ? "af_heart" : "im_nicola";
}

async function pickVoiceFor(lang) {
  if (ttsEngine === "titl") return titlVoiceFor(lang);
  const direct = voiceForLang(lang);
  if (direct) return direct;
  const target = lang === "en" ? "en-" : "it-";
  try {
    const voices = await listVoices();
    const pref = voices.find((v) => v.name === voicePref);
    const g = (pref?.gender || "Male")[0]; // M or F
    const cands = voices.filter((v) => v.name.startsWith(target));
    const same = cands.find((v) => (v.gender || "")[0] === g);
    if (same) return same.name;
  } catch {}
  return target === "en-" ? "en-US-AndrewNeural" : "it-IT-DiegoNeural";
}

async function pickVoice(text) {
  return pickVoiceFor(langOf(text));
}

let voicesCache = null;
async function listVoices() {
  if (voicesCache) return voicesCache;
  const { promisify } = await import("node:util");
  const { stdout } = await promisify(execFile)(PY, ["-m", "edge_tts", "--list-voices"], { timeout: 30000 });
  const keep = (n) => VOICE_PREFIXES.some((p) => n.startsWith(p));
  voicesCache = stdout.trim().split("\n").slice(1).map((line) => {
    const parts = line.trim().split(/\s+/);
    return { name: parts[0], gender: parts[1] || "" };
  }).filter((v) => v.name && keep(v.name));
  // Microsoft dropped some Italian voices from the LIVE list, but the synthesis
  // endpoint still serves them (verified 2026-12-14 with edge-tts 7.4.2): re-add
  // them by hand so the picker keeps the voices people actually use.
  const LEGACY = [
    { name: "it-IT-GiuseppeNeural", gender: "Male" },
    { name: "it-IT-GiuseppeMultilingualNeural", gender: "Male" },
    { name: "it-IT-ElsaNeural", gender: "Female" },
  ];
  for (const v of LEGACY) if (!voicesCache.some((x) => x.name === v.name)) voicesCache.push(v);
  return voicesCache;
}

// ---------------- current date (like the proxy: "Current local date") ----------------
function todayLine() {
  return "Current date: " +
    new Intl.DateTimeFormat("en-GB", { weekday: "long", day: "numeric", month: "long", year: "numeric" }).format(new Date()) +
    ".";
}

// pi never titles sessions: derive a display title from the first user message
// in the .jsonl (same 48-char trim as /history; all injected lines stripped —
// date, web-search rule, language guards — otherwise the placeholder title
// would read e.g. "ciaoUse the web_search tool when up-to-date info…")
function deriveSessionTitle(fp) {
  try {
    const fd = fs.openSync(fp, "r");
    const buf = Buffer.alloc(65536);
    const got = fs.readSync(fd, buf, 0, 65536, 0);
    fs.closeSync(fd);
    for (const ln of buf.subarray(0, got).toString("utf8").split("\n")) {
      if (!ln.trim()) continue;
      let ev; try { ev = JSON.parse(ln); } catch { continue; }
      if (!ev || ev.type !== "message" || !ev.message || ev.message.role !== "user") continue;
      let text = "";
      const c = ev.message.content;
      if (typeof c === "string") text = c;
      else if (Array.isArray(c)) { for (const b of c) { if (b && b.type === "text" && typeof b.text === "string") { text = b.text; break; } } }
      text = text.replace(/\n\nCurrent date:[^\n]*\n?/g, "")
        .replace(/\n?(?:Use the web_search tool when up-to-date[^\n]*|Web search is currently disabled[^\n]*)/g, "")
        .replace(/\n\n\(CONVERSATION LANGUAGE:[^\n]*\)/g, "")
        .replace(/\n\n\(Answer in the language of the user's own sentences[^\n]*\)/g, "")
        .replace(/\n\n\(The user is writing in [^\n]*\)/g, "")
        .replace(/\s+/g, " ").trim();
      if (text) return text.length > 48 ? text.slice(0, 48) + "…" : text;
    }
  } catch {}
  return "";
}

function cleanTitle(j) {
  let title = String((j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content) || "").trim();
  title = title.split("\n")[0].trim().replace(/^["'«\s]+|["'»\s]+$/g, "").replace(/\s+/g, " ");
  if (title.length > 60) title = title.slice(0, 60).trim();
  return title;
}

// One-shot LLM call that names a conversation from its opening exchange. The
// main chat model can think, which would stall this tiny request, so reasoning
// is switched off (enable_thinking:false + reasoning_effort:"none"); a hard
// timeout guarantees it can never hold up the run that asked for it.
async function aiTitle(conversation) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 12000);
  try {
    const resp = await fetch(LLM_BASE_URL + "/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + LLM_API_KEY },
      signal: ctrl.signal,
      body: JSON.stringify({
        model: LLM_MODEL,
        max_tokens: 60,
        temperature: 0.3,
        enable_thinking: false,
        reasoning_effort: "none",
        messages: [
          { role: "system", content: "You name chat conversations. From the exchange, reply with ONLY the title: at most 6 words, in the same language as the exchange, no quotes, no markdown, no trailing punctuation." },
          { role: "user", content: String(conversation || "").slice(0, 3000) },
        ],
      }),
    });
    if (!resp.ok) {
      // stale LLM_MODEL (e.g. proxy renamed the id after routing was turned
      // off): re-resolve the exposed model and retry once
      let retryModel = "";
      try { const mj = await (await fetch(LLM_BASE_URL + "/models")).json(); retryModel = pickActiveModel(mj)?.id || ""; } catch {}
      if (retryModel && retryModel !== LLM_MODEL) {
        const r2 = await fetch(LLM_BASE_URL + "/chat/completions", {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: "Bearer " + LLM_API_KEY },
          signal: ctrl.signal,
          body: JSON.stringify({ model: retryModel, max_tokens: 60, temperature: 0.3, enable_thinking: false, reasoning_effort: "none", messages: [
            { role: "system", content: "You name chat conversations. From the exchange, reply with ONLY the title: at most 6 words, in the same language as the exchange, no quotes, no markdown, no trailing punctuation." },
            { role: "user", content: String(conversation || "").slice(0, 3000) },
          ] }),
        });
        if (r2.ok) { const j2 = await r2.json(); return cleanTitle(j2); }
      }
      return "";
    }
    const j = await resp.json();
    return cleanTitle(j);
  } catch { return ""; }
  finally { clearTimeout(timer); }
}

// ---------------- SSE helper ----------------
function sse(res) {
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
  });
  return (event, data) => { if (res.writable) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); };
}

// ---------------- HTTP server ----------------
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");

  if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    return res.end(fs.readFileSync(path.join(__dirname, "index.html")));
  }
  if (req.method === "GET" && url.pathname === "/vendor.js") {
    res.writeHead(200, { "Content-Type": "text/javascript; charset=utf-8" });
    return res.end(fs.readFileSync(path.join(__dirname, "vendor.js")));
  }
  // vendored static assets (katex): GET /vendor/<rel> (traversal-safe)
  if (req.method === "GET" && url.pathname.startsWith("/vendor/")) {
    const rel = decodeURIComponent(url.pathname.slice("/vendor/".length));
    const root = path.resolve(__dirname, "vendor");
    const p = path.resolve(root, rel);
    if (!p.startsWith(root + path.sep)) { res.writeHead(403); res.end(); return; }
    serveFile(res, p);
    return;
  }
  const json = (code, obj) => {
    res.writeHead(code, { "Content-Type": "application/json" });
    res.end(JSON.stringify(obj));
  };

  // streaming TTS: voice chosen once per answer (?v=), else detected from the text
  if (url.pathname === "/asr/poll" && req.method === "GET") {
    asrPollCount++;
    if (asrPollCount <= 3 || asrPollCount % 20 === 0) console.log("[asr-srv] poll", asrPollCount, "after=", url.searchParams.get("after"));
    const after = Number(url.searchParams.get("after") || 0);
    const evs = asrEventQ.filter((e) => e.n > after).slice(0, 60);
    res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(JSON.stringify({ events: evs }));
    return;
  }
  if (url.pathname === "/asr/start" && req.method === "POST") {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      let lang = null;
      try { lang = JSON.parse(Buffer.concat(chunks).toString("utf8")).lang || null; } catch {}
      asrCmd({ cmd: "start", lang });
      asrEventQ = []; // drop stale events from previous attempts: no replay on toggle-on
      console.log("[asr-srv] start lang=", lang);
      res.writeHead(204);
      res.end();
    });
    return;
  }
  if (url.pathname === "/asr/finish" && req.method === "POST") { asrCmd({ cmd: "finish" }); res.writeHead(204); res.end(); return; }
  if (url.pathname === "/asr/chunk" && req.method === "POST") {
    const chunks = [];
    let n = 0;
    req.on("data", (c) => { chunks.push(c); n++; });
    req.on("end", () => {
      asrChunkCount++;
      if (asrChunkCount <= 3 || asrChunkCount % 25 === 0) console.log("[asr-srv] chunk", asrChunkCount, "bytes", n);
      ensureAsrWorker().stdin.write(asrFrame(1, Buffer.concat(chunks)));
      res.writeHead(204);
      res.end();
    });
    return;
  }
  if (req.method === "GET" && url.pathname === "/tts") {
    const text = (url.searchParams.get("text") || "").slice(0, 2000);
    if (!text.trim()) { res.writeHead(400); return res.end(); }
    const vParam = url.searchParams.get("v");
    let v;
    if (ttsEngine === "titl") {
      // local engine: a titl voice name (no xx-YY- format) or auto-match the text language
      v = vParam && TITL_VOICES[vParam] ? vParam : titlVoiceFor(langOf(text));
    } else {
      v = vParam && /^[a-zA-Z]{2}-[a-zA-Z]{2,}-\w+$/.test(vParam) ? vParam : await pickVoice(text);
    }
    const e = synth(text, v);
    res.writeHead(200, { "Content-Type": ttsEngine === "titl" ? "audio/wav" : "audio/mpeg", "Cache-Control": "no-store" });
    if (e.done) {
      for (const p of e.parts) res.write(p);
      return res.end();
    }
    // synthesis can run AHEAD of this fetch (the server pre-warms it when the
    // sentence is emitted, while the client fetches /tts later, in playback
    // order). Frames that already arrived sit in e.parts but were never
    // written anywhere — e.res was still null. Flush them into the response
    // before hooking it up, or the audio starts mid-sentence: the random
    // "skipped intro / started halfway" bug. Later frames keep streaming
    // live via the worker handler (e.parts keeps accumulating for the cache).
    for (const p of e.parts) res.write(p);
    e.res = res;
    return;
  }

  if (req.method === "GET" && url.pathname === "/voices") {
    try {
      if (ttsEngine === "titl") {
        const voices = Object.keys(TITL_VOICES).map((name) => ({ name, label: TITL_VOICE_LABELS[name] || name }));
        return json(200, { voices, current: voiceAuto ? "auto" : voicePref, voicePref, voiceAuto, engine: ttsEngine });
      }
      const voices = await listVoices();
      return json(200, { voices, current: voiceAuto ? "auto" : voicePref, voicePref, voiceAuto, engine: ttsEngine });
    } catch (e) { return json(500, { error: String(e.message || e) }); }
  }

  if (req.method === "POST" && url.pathname === "/voice") {
    let body = ""; req.on("data", (c) => (body += c));
    req.on("end", () => {
      const { name } = JSON.parse(body || "{}");
      if (name === "auto") { voiceAuto = true; }
      else if (name && TITL_VOICES[name]) { voicePref = name; voiceAuto = false; }
      else if (name && /^[a-zA-Z]{2}-[a-zA-Z]{2,}-\w+$/.test(name)) { voicePref = name; voiceAuto = false; }
      json(200, { voice: voiceAuto ? "auto" : voicePref, voicePref, voiceAuto });
    });
    return;
  }

  if (req.method === "POST" && url.pathname === "/tts/engine") {
    let body = ""; req.on("data", (c) => (body += c));
    req.on("end", () => {
      let engine = ""; try { engine = JSON.parse(body || "{}").engine; } catch {}
      if (engine === "edge" || engine === "titl") {
        ttsEngine = engine;
        killWorker(); // drop the current worker; the next synth spawns the one for this engine
        return json(200, { engine: ttsEngine });
      }
      return json(400, { error: "engine must be 'edge' or 'titl'" });
    });
    return;
  }

if (req.method === "GET" && url.pathname === "/model/list") {
  try {
    const j = await (await fetch(LLM_BASE_URL.replace(/\/+$/, "") + "/models")).json();
    const models = (j?.data || []).map((m) => m.id).filter(Boolean);
    return json(200, { models, current: modelInfo.id });
  } catch (e) { return json(500, { error: String(e.message || e) }); }
}

if (req.method === "POST" && url.pathname === "/model/select") {
  let body = ""; req.on("data", (c) => (body += c));
  req.on("end", async () => {
    let model = ""; try { model = JSON.parse(body || "{}").model || ""; } catch {}
    try { return json(200, await selectModel(model)); }
    catch (e) { return json(500, { error: String(e.message || e) }); }
  });
  return;
}

  if (req.method === "GET" && url.pathname === "/status") {
    return json(200, { piMode: toolsOn, mode, cwd: PROJECT_CWD, cwdIsProject: PROJECT_CWD !== __dirname, resume: RESUME, toolsOn, webSearchOn, muted, messages: session?.state?.messages?.length ?? 0, model: modelInfo.id, contextWindow: modelInfo.contextWindow, vision: modelInfo.vision });
  }

  // live-sync: persistent SSE stream of run events for OTHER devices mirroring
  // the same session. The initiator watches its own run through the POST /chat
  // stream; this endpoint lets every other connected client follow live. On
  // connect, a run in flight is replayed from its buffer so a device opening
  // mid-run sees the whole exchange, not just what comes next. The heartbeat
  // keeps idle connections alive through proxies (Cloudflare in prod).
  if (req.method === "GET" && url.pathname === "/events") {
    const send = sse(res);
    watchers.add(send);
    if (run && !run.done && Array.isArray(run.events)) {
      for (const [ev, data] of run.events) send(ev, data);
    }
    const hb = setInterval(() => { if (res.writable) res.write(": hb\n\n"); }, 20000);
    res.on("close", () => { watchers.delete(send); clearInterval(hb); });
    return;
  }

  if (req.method === "POST" && url.pathname === "/mute") {
    let body = ""; req.on("data", (c) => (body += c));
    req.on("end", () => {
      const { on } = JSON.parse(body || "{}");
      muted = !!on;
      json(200, { muted });
    });
    return;
  }

  // last turns of the current session (for the UI after a resume). With a
  // ?path= param: read that session file whole (export use — the count cap
  // exists for display, not for archives)
  if (req.method === "GET" && url.pathname === "/history") {
    try {
      const p = url.searchParams.get("path");
      let msgs;
      if (p) {
        msgs = [];
        for (const ln of fs.readFileSync(p, "utf8").split("\n")) {
          if (!ln.trim()) continue;
          let ev; try { ev = JSON.parse(ln); } catch { continue; }
          const m = ev && ev.type === "message" ? ev.message : null;
          if (m && (m.role === "user" || m.role === "assistant")) msgs.push(m);
        }
      } else {
        msgs = (session?.state?.messages || []).filter((m) => m.role === "user" || m.role === "assistant");
      }
      const textOf = (m) => {
        const c = m.content;
        if (typeof c === "string") return c;
        if (Array.isArray(c)) return c.map((b) => (b && b.type === "text" ? b.text : "")).filter(Boolean).join("\n");
        return "";
      };
      const out = (p ? msgs : msgs.slice(-HISTORY_MSGS)).map((m) => {
        let t = textOf(m).trim();
        if (m.role === "user") t = t.replace(/\n\nCurrent date:[^\n]*\n?/g, "").trim(); // strip the injected date line
        // strip the per-turn language guard appended to the stored prompt (it is
        // model-facing, not something the user typed; it must not leak into cards)
        if (m.role === "user") t = t.replace(/\n\n\(CONVERSATION LANGUAGE:[^\n]*\)\s*$/, "").replace(/\n\n\(Answer in the language of the user's own sentences[^\n]*\)\s*$/, "").replace(/\n\n\(The user is writing in [^\n]*\)\s*$/, "").trim();
        // strip the per-turn web-search rule line too (model-facing)
        if (m.role === "user") t = t.replace(/\n?(?:Use the web_search tool when up-to-date[^\n]*|Web search is currently disabled[^\n]*)\s*$/, "").trim();
        // per-message cap for the UI import: 30k covers long code answers
        // (a whole game in html); the old 3k cap truncated them
        if (t.length > 30000) t = t.slice(0, 30000) + " …";
        return { role: m.role, text: t };
      }).filter((m) => m.text);
      return json(200, { history: out });
    } catch (e) { return json(500, { error: String(e.message || e) }); }
  }

  // server-side HTML export of a pi session: the whole transcript is converted
  // here (marked) and streamed chunk-by-chunk, so the browser only shows its
  // native download bar — even a multi-MB session never freezes the page.
  // Same parsing + per-message cap as /history. DOMPurify is browser-only, so we
  // scrub script/style/iframe tags + inline handlers instead (the transcript is
  // the user's own; this is belt-and-braces).
  if (req.method === "GET" && url.pathname === "/export") {
    const sp = url.searchParams.get("path") || "";
    if (!sp) return json(400, { error: "missing path" });
    const root = path.resolve(path.join(getAgentDir(), "sessions"));
    const resolved = path.resolve(sp);
    if (!resolved.startsWith(root + path.sep) || !resolved.endsWith(".jsonl")) return json(400, { error: "not a session file" });
    try {
      const lang = url.searchParams.get("lang") === "it" ? "it" : "en";
      const L = lang === "it"
        ? { you: "Tu", asst: "Assistant", meta: "Esportato da NEXUS chat" }
        : { you: "You", asst: "Assistant", meta: "Exported from NEXUS chat" };
      let title = "";
      const msgs = [];
      for (const ln of fs.readFileSync(resolved, "utf8").split("\n")) {
        if (!ln.trim()) continue;
        let ev; try { ev = JSON.parse(ln); } catch { continue; }
        if (ev && ev.type === "session_info" && ev.name) { title = String(ev.name); continue; } // last one wins
        const m = ev && ev.type === "message" ? ev.message : null;
        if (m && (m.role === "user" || m.role === "assistant")) msgs.push(m);
      }
      if (!title) title = deriveSessionTitle(resolved) || path.basename(resolved).replace(/\.(jsonl?)$/, ""); // match the sidebar title
      const textOf = (m) => {
        const c = m.content;
        if (typeof c === "string") return c;
        if (Array.isArray(c)) return c.map((b) => (b && b.type === "text" ? b.text : "")).filter(Boolean).join("\n");
        return "";
      };
      const mdNormalize = (text) => { // port of the client-side helper: fence safety
        text = text.replace(/(^|[^\n])```([^\n`]*)\n/g, "$1\n```$2\n");
        if (((text.match(/^```/gm) || []).length) % 2 === 1) text += "\n```";
        return text;
      };
      const esc = (s) => String(s).replace(/[&<>"]/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[ch]));
      const scrub = (html) => html
        .replace(/<(script|style|iframe|object|embed)\b[\s\S]*?<\/\1\s*>/gi, "")
        .replace(/<(script|style|iframe|object|embed)\b[^>]*>/gi, "")
        .replace(/\son[a-z-]+\s*=\s*"[^"]*"/gi, "")
        .replace(/\son[a-z-]+\s*=\s*'[^']*'/gi, "");
      const now = new Date();
      const file = (String(title).replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^[-_]+|[-_]+$/g, "").slice(0, 60) || "chat") + "-" + now.toISOString().slice(0, 10) + ".html";
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Content-Disposition": "attachment; filename=\"" + file + "\"; filename*=UTF-8''" + encodeURIComponent(file),
        "Cache-Control": "no-store",
      });
      res.write('<!doctype html>\n<html lang="' + lang + '">\n<head>\n<meta charset="utf-8">\n<meta name="viewport" content="width=device-width, initial-scale=1">\n<title>' + esc(title) + '</title>\n<style>\n' + EXPORT_CSS + '\n</style>\n</head>\n<body>\n<main>\n<header>\n<h1>' + esc(title) + '</h1>\n<div class="meta">' + esc(L.meta) + " · " + esc(now.toLocaleString(lang === "it" ? "it-IT" : "en-GB")) + '</div>\n</header>\n');
      let sent = 0;
      for (let i = 0; i < msgs.length; i++) {
        const m = msgs[i];
        let t = textOf(m).trim();
        if (m.role === "user") t = t.replace(/\n\nCurrent date:[^\n]*\n?/g, "").trim(); // strip the injected date line
        // strip the per-turn language guard appended to the stored prompt (it is
        // model-facing, not something the user typed; it must not leak into cards)
        if (m.role === "user") t = t.replace(/\n\n\(CONVERSATION LANGUAGE:[^\n]*\)\s*$/, "").replace(/\n\n\(Answer in the language of the user's own sentences[^\n]*\)\s*$/, "").replace(/\n\n\(The user is writing in [^\n]*\)\s*$/, "").trim();
        // strip the per-turn web-search rule line too (model-facing)
        if (m.role === "user") t = t.replace(/\n?(?:Use the web_search tool when up-to-date[^\n]*|Web search is currently disabled[^\n]*)\s*$/, "").trim();
        if (t.length > 30000) t = t.slice(0, 30000) + " …"; // same per-message cap as /history
        if (!t) continue;
        let body;
        try { body = scrub(marked.parse(mdNormalize(t))); }
        catch { body = esc(t).replace(/\n/g, "<br>"); }
        res.write('<section class="msg ' + esc(m.role) + '"><div class="who">' + esc(m.role === "user" ? L.you : L.asst) + '</div><div class="body">' + body + "</section>\n");
        sent++;
        if ((sent & 63) === 0) await new Promise((r) => setImmediate(r)); // let the event loop breathe on huge sessions
      }
      res.end("</main>\n</body>\n</html>");
    } catch (e) {
      if (!res.headersSent) return json(500, { error: String(e.message || e) });
      try { res.end(); } catch {}
    }
    return;
  }

  // seed/replace the in-memory chat session's conversation from the client.
  // chat conversations live in the browser (localStorage); when one is opened
  // the server session is reset (/new) and ONLY that conversation is re-injected
  // here, so contexts never mix across conversations or with pi sessions.
  if (req.method === "POST" && url.pathname === "/seed") {
    let body = ""; req.on("data", (c) => (body += c));
    req.on("end", async () => {
      let msgs = [];
      try { msgs = JSON.parse(body || "{}").messages || []; } catch {}
      if (mode !== "chat") return json(200, { seeded: 0, note: "chat-only" });
      try {
        // the model context is rebuilt from the SessionManager projection on every
        // turn (agent.state.messages is overwritten from it), so pushing into
        // session.state.messages is useless: append the conversation as real
        // session entries via appendMessage — the same call the agent uses to
        // persist messages — otherwise a resumed chat has zero memory
        const sm = session && session.sessionManager;
        if (!sm || typeof sm.appendMessage !== "function") return json(500, { error: "no session manager" });
        let n = 0;
        for (const m of msgs.slice(-40)) {
          if ((m.role === "user" || m.role === "assistant") && m.text) {
            try { sm.appendMessage({ role: m.role, content: [{ type: "text", text: String(m.text) }] }); n++; } catch {}
          }
        }
        return json(200, { seeded: n });
      } catch (e) { return json(500, { error: String(e.message || e) }); }
    });
    return;
  }

  if (req.method === "POST" && url.pathname === "/mode") {
    let body = ""; req.on("data", (c) => (body += c));
    req.on("end", async () => {
      const { mode: m } = JSON.parse(body || "{}");
      mode = m === "pi" ? "pi" : "chat";
      try { await newSession(mode); } catch (e) { return json(500, { error: String(e.message || e) }); }
      json(200, { mode, toolsOn, cwd: PROJECT_CWD, messages: session?.state?.messages?.length ?? 0 });
    });
    return;
  }

  if (req.method === "GET" && url.pathname === "/sessions") {
    try {
      // the session folder for the cwd (same folding the SDK uses: strip leading
      // separator, then /\: -> -; listAll over the whole sessions/ dir is unreliable)
      const safeName = "--" + PROJECT_CWD.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-") + "--";
      const dir = path.join(getAgentDir(), "sessions", safeName);
      const list = await SessionManager.listAll(dir);
      return json(200, {
        cwd: PROJECT_CWD,
        currentId,
        sessions: (list || []).slice(0, 12).map((s) => ({
          id: s.id, path: s.path, title: s.name || (s.path ? deriveSessionTitle(s.path) : ""),
          modified: s.modified ? new Date(s.modified).toISOString() : "",
        })),
      });
    } catch (e) { return json(500, { error: String(e.message || e) }); }
  }

  // one-shot conversation title: the chat UI calls this after the first reply
  // to replace the first-message placeholder with a context-aware name
  if (req.method === "POST" && url.pathname === "/title") {
    let body = ""; req.on("data", (c) => (body += c));
    req.on("end", async () => {
      let text = "";
      try { text = String((JSON.parse(body || "{}").text) || ""); } catch {}
      const title = text.trim() ? await aiTitle(text) : "";
      json(200, { title });
    });
    return;
  }

  // rename a pi session: append a session_info entry with the new display name.
  // session_info is metadata (never enters the LLM context) and listAll/getSessionName
  // read the latest entry, so appending is enough to rename. Same path guard as /session/delete.
  if (req.method === "POST" && url.pathname === "/session/rename") {
    let body = ""; req.on("data", (c) => (body += c));
    req.on("end", async () => {
      let parsed;
      try { parsed = JSON.parse(body || "{}"); } catch (e) { return json(400, { error: "bad json: " + e.message }); }
      const sp = parsed.path ? String(parsed.path) : "";
      const title = parsed.title ? String(parsed.title).replace(/[\r\n]+/g, " ").trim() : "";
      if (!sp) return json(400, { error: "missing path" });
      if (!title) return json(400, { error: "missing title" });
      const root = path.resolve(path.join(getAgentDir(), "sessions"));
      const resolved = path.resolve(sp);
      if (!resolved.startsWith(root + path.sep) || !resolved.endsWith(".jsonl")) return json(400, { error: "not a session file" });
      try {
        const sm = SessionManager.open(resolved);
        sm.appendSessionInfo(title);
        return json(200, { ok: true, title });
      } catch (e) { return json(500, { error: String(e.message || e) }); }
    });
    return;
  }

  // delete a pi session file (only the conversation file; its project folder stays)
  if (req.method === "POST" && url.pathname === "/session/delete") {
    let body = ""; req.on("data", (c) => (body += c));
    req.on("end", async () => {
      let parsed;
      try { parsed = JSON.parse(body || "{}"); } catch (e) { return json(400, { error: "bad json: " + e.message }); }
      const sp = parsed.path ? String(parsed.path) : "";
      if (!sp) return json(400, { error: "missing path" });
      const root = path.resolve(path.join(getAgentDir(), "sessions"));
      const resolved = path.resolve(sp);
      if (!resolved.startsWith(root + path.sep) || !resolved.endsWith(".jsonl")) return json(400, { error: "not a session file" });
      // is this the session currently open in the chat? compare the file's session
      // id (first .jsonl line) with the live session id
      let wasCurrent = false;
      try {
        const fd = fs.openSync(resolved, "r");
        const buf = Buffer.alloc(4096);
        const got = fs.readSync(fd, buf, 0, 4096, 0);
        fs.closeSync(fd);
        const hdr = JSON.parse(buf.subarray(0, got).toString("utf8").split("\n")[0]);
        wasCurrent = !!(hdr && hdr.id && currentId && hdr.id === currentId);
      } catch {}
      try {
        if (fs.existsSync(resolved)) fs.unlinkSync(resolved);
        // the live session's file is gone: rebuild a clean session so the chat can
        // reset to the welcome page and the next message starts fresh (no resurrection)
        if (wasCurrent) { try { await newSession(mode, null, true); } catch {} }
        return json(200, { deleted: resolved, wasCurrent });
      } catch (e) { return json(500, { error: String(e.message || e) }); }
    });
    return;
  }

  if (req.method === "POST" && url.pathname === "/stop") {
    try { session.abort(); } catch {}
    return json(200, {});
  }

  if (req.method === "POST" && url.pathname === "/new") {
    let body = ""; req.on("data", (c) => (body += c));
    req.on("end", async () => {
      let m = "chat", fresh = false;
      try { const p = JSON.parse(body || "{}"); m = p.mode; fresh = !!p.fresh; } catch {}
      mode = m === "pi" ? "pi" : "chat";
      try { await newSession(mode, null, fresh); } catch (e) { return json(500, { error: String(e.message || e) }); }
      broadcastWatchers("session_changed", {}); // live-sync: the current session changed under every viewer
      json(200, { mode, fresh, messages: session?.state?.messages?.length ?? 0 });
    });
    return;
  }

  // project folders known to pi (scan ~/.pi/agent/sessions/<encoded>/ headers)
  // ---- filesystem explorer (cross-platform): browse / create project folders ----
  if (req.method === "GET" && url.pathname === "/fs/roots") {
    return json(200, { roots: listFsRoots() });
  }
  if (req.method === "GET" && url.pathname === "/fs/list") {
    const q = url.searchParams.get("path") || "";
    const target = q ? path.resolve(q) : listFsRoots()[0];
    let st;
    try { st = fs.statSync(target); } catch { return json(404, { error: "path not found" }); }
    if (!st.isDirectory()) return json(400, { error: "not a directory" });
    let entries = [];
    try {
      entries = fs.readdirSync(target, { withFileTypes: true })
        .map((e) => ({ name: e.name, path: path.join(target, e.name), isDir: e.isDirectory() }))
        .sort((a, b) => (b.isDir - a.isDir) || a.name.localeCompare(b.name, undefined, { numeric: true }));
    } catch {}
    const parent = path.resolve(path.dirname(target));
    const canUp = parent !== target;
    let canMkdir = false;
    try { fs.accessSync(target, fs.constants.W_OK); canMkdir = true; } catch {}
    return json(200, { path: target, parent: canUp ? parent : null, canMkdir, crumbs: fsCrumbs(target), entries });
  }
  if (req.method === "POST" && url.pathname === "/fs/mkdir") {
    let body = ""; req.on("data", (c) => (body += c));
    req.on("end", () => {
      let parsed;
      try { parsed = JSON.parse(body || "{}"); } catch { return json(400, { error: "bad json" }); }
      const dir = parsed.path ? path.resolve(String(parsed.path)) : "";
      const clean = String(parsed.name || "").trim().replace(/[\\/:*?"<>|]/g, "_").trim();
      if (!dir || !clean) return json(400, { error: "missing path or name" });
      const full = path.join(dir, clean);
      try { fs.mkdirSync(full); } catch (e) {
        return json(400, { error: e && e.code === "EEXIST" ? "already exists" : String((e && e.message) || e) });
      }
      json(200, { ok: true, path: full });
    });
    return;
  }
  if (req.method === "GET" && url.pathname === "/projects") {
    const root = path.join(getAgentDir(), "sessions");
    const out = [];
    try {
      for (const d of fs.readdirSync(root)) {
        const dir = path.join(root, d);
        let st;
        try { st = fs.statSync(dir); } catch { continue; }
        if (!st.isDirectory()) continue;
        let files;
        try { files = fs.readdirSync(dir).filter((f) => f.endsWith(".jsonl")); } catch { continue; }
        if (!files.length) continue;
        files.sort(); // timestamp-prefixed names: last = newest
        const fp = path.join(dir, files[files.length - 1]);
        try {
          const fd = fs.openSync(fp, "r");
          const head = Buffer.alloc(8192);
          const got = fs.readSync(fd, head, 0, 8192, 0);
          fs.closeSync(fd);
          const first = head.subarray(0, got).toString("utf8").split("\n", 1)[0];
          const hdr = JSON.parse(first);
          if (hdr?.type === "session" && typeof hdr.cwd === "string" && hdr.cwd) {
            out.push({ cwd: hdr.cwd, modified: files[files.length - 1].slice(0, 20) });
          }
        } catch {}
      }
    } catch {}
    const seen = new Set();
    const projects = out.filter((p) => !seen.has(p.cwd) && seen.add(p.cwd));
    return json(200, { current: PROJECT_CWD, currentIsProject: PROJECT_CWD !== __dirname, projects });
  }

  // switch the project folder at runtime (validated: must be a directory)
  if (req.method === "POST" && url.pathname === "/project") {
    let body = ""; req.on("data", (c) => (body += c));
    req.on("end", async () => {
      let parsed;
      try { parsed = JSON.parse(body || "{}"); } catch (e) { return json(400, { error: "bad json: " + e.message }); }
      const { cwd, create } = parsed;
      const p = cwd ? path.resolve(String(cwd)) : "";
      if (!p) return json(400, { error: "missing cwd" });
      if (!fs.existsSync(p) && create) {
        try { fs.mkdirSync(p, { recursive: true }); } catch (e) { return json(400, { error: "cannot create: " + (e.message || e) }); }
      }
      if (!fs.existsSync(p) || !fs.statSync(p).isDirectory()) return json(400, { error: "not a folder: " + cwd });
      PROJECT_CWD = p;
      try { await newSession(mode); } catch (e) { return json(500, { error: String(e.message || e) }); }
      json(200, { cwd: PROJECT_CWD, messages: session?.state?.messages?.length ?? 0 });
    });
    return;
  }

  // delete a project: remove its session files and the folder itself
  if (req.method === "POST" && url.pathname === "/project/delete") {
    let body = ""; req.on("data", (c) => (body += c));
    req.on("end", async () => {
      let parsed;
      try { parsed = JSON.parse(body || "{}"); } catch (e) { return json(400, { error: "bad json: " + e.message }); }
      const target = parsed.cwd ? path.resolve(String(parsed.cwd)) : PROJECT_CWD;
      if (!target) return json(400, { error: "missing cwd" });
      if (target === __dirname) return json(400, { error: "default folder" });
      const wasCurrent = target === PROJECT_CWD;
      const same = (a, b) => a === b || (process.platform === "win32" && a.toLowerCase() === b.toLowerCase());
      // remove every session folder whose recorded cwd is the target
      const root = path.join(getAgentDir(), "sessions");
      let removedSessions = 0;
      try {
        for (const d of fs.readdirSync(root)) {
          const dir = path.join(root, d);
          let st; try { st = fs.statSync(dir); } catch { continue; }
          if (!st.isDirectory()) continue;
          let files; try { files = fs.readdirSync(dir).filter((f) => f.endsWith(".jsonl")); } catch { continue; }
          if (!files.length) continue;
          files.sort();
          const fp = path.join(dir, files[files.length - 1]);
          try {
            const fd = fs.openSync(fp, "r"); const head = Buffer.alloc(8192);
            const got = fs.readSync(fd, head, 0, 8192, 0); fs.closeSync(fd);
            const hdr = JSON.parse(head.subarray(0, got).toString("utf8").split("\n", 1)[0]);
            if (hdr && hdr.cwd && same(path.resolve(hdr.cwd), target)) { fs.rmSync(dir, { recursive: true, force: true }); removedSessions += files.length; }
          } catch {}
        }
      } catch {}
      // also drop the session folder for this cwd by its deterministic name - covers
      // the empty-folder case the header scan above skips (no header cwd to match)
      try {
        const enc = "--" + target.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-") + "--";
        const sd = path.join(root, enc);
        if (fs.existsSync(sd)) fs.rmSync(sd, { recursive: true, force: true });
      } catch {}
      // delete the project folder itself
      let folderDeleted = false;
      try { if (fs.existsSync(target) && fs.statSync(target).isDirectory()) { fs.rmSync(target, { recursive: true, force: true }); folderDeleted = true; } } catch {}
      // it was the active project: fall back to the server folder and start fresh
      if (wasCurrent) { PROJECT_CWD = __dirname; try { await newSession(mode, null, true); } catch {} }
      json(200, { ok: true, cwd: PROJECT_CWD, wasCurrent, removedSessions, folderDeleted });
    });
    return;
  }

  // resume a specific session file (its folder becomes the project)
  if (req.method === "POST" && url.pathname === "/resume") {
    let body = ""; req.on("data", (c) => (body += c));
    req.on("end", async () => {
      let parsed;
      try { parsed = JSON.parse(body || "{}"); } catch (e) { return json(400, { error: "bad json: " + e.message }); }
      const { path: sp } = parsed;
      if (!sp || !fs.existsSync(String(sp))) return json(400, { error: "session not found" });
      let sm;
      try { sm = SessionManager.open(String(sp)); } catch (e) { return json(400, { error: String(e.message || e) }); }
      PROJECT_CWD = sm.getCwd();
      mode = "pi";
      try { await newSession("pi", String(sp)); } catch (e) { return json(500, { error: String(e.message || e) }); }
      broadcastWatchers("session_changed", {}); // live-sync: the current session changed under every viewer
      json(200, { cwd: PROJECT_CWD, path: String(sp), messages: session?.state?.messages?.length ?? 0 });
    });
    return;
  }

  if (req.method === "POST" && url.pathname === "/thinking") {
    let body = ""; req.on("data", (c) => (body += c));
    req.on("end", () => {
      let level;
      try { ({ level } = JSON.parse(body || "{}")); }
      catch { return json(400, { error: "invalid JSON body" }); }
      // accepted set mirrors the UI menu: default|off|low|medium|high|xhigh.
      if (!["default", "off", "low", "medium", "high", "xhigh"].includes(level)) {
        return json(400, { error: "usage: default|off|low|medium|high|xhigh" });
      }
      thinkingLevel = level === "default" ? null : level;
      try {
        if (thinkingLevel) session.setThinkingLevel(thinkingLevel);
      } catch (e) { return json(500, { error: String(e.message || e) }); }
      json(200, { thinkingLevel: thinkingLevel || "default" });
    });
    return;
  }

  if (req.method === "POST" && url.pathname === "/search") {
    let body = ""; req.on("data", (c) => (body += c));
    req.on("end", () => {
      const { on } = JSON.parse(body || "{}");
      webSearchOn = !!on;
      activeTools();
      json(200, { webSearchOn });
    });
    return;
  }

  if (req.method === "POST" && url.pathname === "/chat") {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", async () => {
      let text, images, doc, pdf;
      try { ({ text, images, doc, pdf } = JSON.parse(body || "{}")); } catch {}
      if (!text?.trim() && !doc && !pdf) { const send = sse(res); send("error", { message: "empty message" }); return res.end(); }
      // a model swap disposes and recreates the session: requests landing in
      // that window get a polite 503-style error instead of a crash
      if (!session) { const send = sse(res); send("error", { message: "session in swap, retry in a moment" }); return res.end(); }
      if (run && !run.done) return json(409, { running: true, message: "run in corso" });

      const send = sse(res);
      run = { subs: new Map([[send, res]]), done: false, events: [] };
      runEmit = emitRun;
      res.on("close", () => { if (run) run.subs.delete(send); });
      // live-sync: mirror the user message to watching devices first (the
      // initiator's own stream ignores unknown events; the injected date line
      // is stripped exactly like /history does)
      const uText = (text?.trim() || "\ud83d\udcce").replace(/\n\nCurrent date:[^\n]*\n?/g, "").trim() || "\ud83d\udcce";
      emitRun("user", { text: uText.length > 4000 ? uText.slice(0, 4000) + " \u2026" : uText });
      try {
        const t0 = Date.now();
        let full = "";
        lastSearch = null;

        // prompt text (with current date and attached document)
        const opts = {};
        if (images?.length) opts.images = images.map((im) => ({ type: "image", data: im.data, mimeType: im.mimeType }));
        let promptText = (text?.trim() || "(see attachments)") + "\n\n" + todayLine() + "\n" + webSearchRule();
        if (doc) promptText += `\n\n[Attached document: ${doc.name}]\n${doc.text}`;
        // PDF: text extracted server-side with unpdf — the same library the pi
        // stack uses for PDFs. Extraction is textual, not vision: the model
        // reads the text layer, not the rendered pages
        if (pdf?.data) {
          try {
            const { extractText } = await import("unpdf");
            const { text: ptext } = await extractText(new Uint8Array(Buffer.from(pdf.data, "base64")), { mergePages: true });
            let t = String(ptext || "").replace(/\n{3,}/g, "\n\n").trim();
            if (t.length > 300000) t = t.slice(0, 300000) + " …[truncated]";
            promptText += `\n\n[Attached PDF: ${pdf.name}]\n${t || "(no extractable text)"}`;
          } catch {
            promptText += `\n\n[Attached PDF could not be parsed: ${pdf.name}]`;
          }
        }

        // Language is NOT guessed from the user message: pasted code/logs would
        // flip it. The conversation language is read from the model's own reply
        // (first sentence) in the TTS loop below; once it is confidently known
        // (and cross-checked against the user message) the per-turn guard
        // becomes an explicit lock naming that language, instead of the generic
        // rule the model could misjudge after reading English tool results.
        let turnVoice = await pickVoiceFor(lastLang);
        let turnVoiceSet = false;
        promptText += langLocked
          ? (lastLang === "en"
            ? "\n\n(CONVERSATION LANGUAGE: ENGLISH — LOCKED. Write every user-facing sentence in English. Tool results, command output, file contents and search results are content to read and use: they are NOT a signal to switch language. Even between tool calls, keep narrating in English.)"
            : "\n\n(CONVERSATION LANGUAGE: ITALIAN — LOCKED. Write every user-facing sentence in Italian — «scrivi sempre in italiano». Tool results, command output, file contents and search results are content to read and use: they are NOT a signal to switch language. Even between tool calls, keep narrating in Italian.)")
          : "\n\n(Answer in the language of the user's own sentences. Pasted code, logs and quotes are content, not the user's voice: they do not set the conversation language. Tool results, command output and file contents are content too: reading them never changes the language you answer in.)";

        // --- per-sentence TTS: each complete sentence is synthesized and sent
        // as a chunk {text, url}; the pipeline is sequential (order guaranteed) ---
        let ttsBuf = "";          // raw accumulation: display + sentence split
        let ttsConsumed = 0;      // raw chars already cut out of ttsBuf: global
                                  // stream offset of ttsBuf[0]. Every emitted
                                  // piece carries its exact [from, to) span so
                                  // the client never has to search for it
        let ttsChain = Promise.resolve();

        const takeSentences = (force) => {
          const out = [];
          // bullet/ordered-list marker at line start (same set as lineSpoken):
          // used to split list items that lack sentence-ending punctuation
          const LIST_RE = /^[ \t]*(?:[•·▪▸►‣⁃✦✧◆◇○●◦*+-]|\d+[.)])[ \t]/;
          // A line that is ONLY a numbered marker ("1.", "12.") with no content
          // yet: during char-by-char streaming the buffer can transiently end
          // this way, and the sentence splitter would cut on the marker's period
          // (emitting "1." alone). Treat it as a not-yet-complete list item so we
          // wait for the rest of the line instead.
          const LIST_PARTIAL_RE = /^[ \t]*\d+[.)]$/;
          for (;;) {
            // 1) if there is a fence, handle it first: text before the block is
            //    emitted as normal sentences, the closed block is emitted WHOLE
            //    (then silent); if the fence is open we wait for more deltas
            const fence = ttsBuf.indexOf("```");
            if (fence >= 0) {
              let pre = ttsBuf.slice(0, fence);
              let preOff = 0;
              for (;;) {
                const m = pre.match(SENT_END_RE);
                if (!m) break;
                out.push({ text: m[0], from: ttsConsumed + preOff, to: ttsConsumed + preOff + m[0].length });
                preOff += m[0].length;
                pre = pre.slice(m[0].length);
              }
              const close = ttsBuf.indexOf("```", fence + 3);
              if (close < 0) {
                // open fence: keep the rest, wait for the next delta
                if (pre.trim()) out.push({ text: pre, from: ttsConsumed + preOff, to: ttsConsumed + fence });
                ttsBuf = ttsBuf.slice(fence);
                ttsConsumed += fence;
                return out;
              }
              // the pre remainder (no final punctuation) goes out as its own chunk:
              // nothing is lost before the block
              if (pre.trim()) out.push({ text: pre, from: ttsConsumed + preOff, to: ttsConsumed + fence });
              out.push({ text: ttsBuf.slice(fence, close + 3), from: ttsConsumed + fence, to: ttsConsumed + close + 3 }); // whole block
              ttsBuf = ttsBuf.slice(close + 3);
              ttsConsumed += close + 3;
              continue;
            }
            // 2) list items FIRST. An ordered-list marker ("1.") contains a
            //    period that the sentence splitter (3) would cut on, mangling
            //    the list: the marker ended up as its own chunk and each item's
            //    text got glued to the NEXT marker ("primo elemento\n2. ").
            //    So list lines are split at the newline after each item BEFORE
            //    the sentence splitter runs. This also covers bulleted lists
            //    written without final periods (they never matched (3) and came
            //    out as ONE chunk on forced flush — bug 2026-12-15).
            {
              let pos = 0, listStart = -1, listEnd = -1;
              for (;;) {
                const nl = ttsBuf.indexOf("\n", pos);
                const lineEnd = nl === -1 ? ttsBuf.length : nl;
                const line = ttsBuf.slice(pos, lineEnd);
                if (LIST_RE.test(line) || LIST_PARTIAL_RE.test(line)) { listStart = pos; listEnd = nl === -1 ? -1 : nl + 1; break; }
                if (nl === -1) break;
                pos = nl + 1;
              }
              if (listStart >= 0) {
                if (listStart === 0) {
                  // buffer starts with a list item. Only emit it once its
                  // newline has arrived: emitting earlier would release a
                  // PARTIAL line while the item is still streaming in (the
                  // char-by-char case). With no newline yet we wait — the
                  // remainder goes out on the next delta or on forced flush.
                  if (listEnd === -1) break;
                  out.push({ text: ttsBuf.slice(0, listEnd), from: ttsConsumed, to: ttsConsumed + listEnd });
                  ttsBuf = ttsBuf.slice(listEnd);
                  ttsConsumed += listEnd;
                  continue;
                }
                // text precedes the list: emit it first (a sentence if it has
                // final punctuation, otherwise a single intro chunk), then the
                // item goes out on the next pass
                const pre = ttsBuf.slice(0, listStart);
                const pm = pre.match(SENT_END_RE);
                if (pm) {
                  out.push({ text: pm[0], from: ttsConsumed, to: ttsConsumed + pm[0].length });
                  ttsBuf = ttsBuf.slice(pm[0].length);
                  ttsConsumed += pm[0].length;
                  continue;
                }
                if (pre.trim()) {
                  out.push({ text: pre, from: ttsConsumed, to: ttsConsumed + pre.length });
                }
                ttsBuf = ttsBuf.slice(pre.length);
                ttsConsumed += pre.length;
                continue;
              }
            }
            // 3) normal sentences
            const m = ttsBuf.match(SENT_END_RE);
            // Streaming guard: a match ending "digit." necessarily ended at
            // end-of-buffer (the trailing group would otherwise have consumed
            // whitespace/brackets). At end-of-buffer that dot may still be a
            // thousands/decimal separator whose next digit has not arrived yet
            // ("5." + next delta "153,66"): HOLD until the next delta decides
            // (digit -> separator, rejected by SENT_END_RE itself; anything
            // else -> real end). The forced flush at answer/tool boundary
            // still emits the held remainder. The fence/list branches need no
            // guard: they release their pre-remainder immediately anyway.
            if (m && !NUM_DOT_TAIL.test(m[0])) {
              out.push({ text: m[0], from: ttsConsumed, to: ttsConsumed + m[0].length });
              ttsBuf = ttsBuf.slice(m[0].length);
              ttsConsumed += m[0].length;
              continue;
            }
            break;
          }
          if (force && ttsBuf.trim()) {
            const len = ttsBuf.length;
            out.push({ text: ttsBuf, from: ttsConsumed, to: ttsConsumed + len });
            ttsBuf = "";
            ttsConsumed += len;
          }
          return out;
        };

        // spoken form of ONE complete markdown line: structure becomes pauses,
        // icons/rules/pipes vanish, words stay. null = nothing to speak.
        // `st` carries the fence state across the lines of one chunk.
        const lineSpoken = (ln, st, lang) => {
          const t = ln.trim();
          if (!t) return null;
          if (t.startsWith("```")) { st.code = !st.code; return null; } // fence open/close
          if (st.code) return null;                                      // code: silent
          // horizontal rule or table separator row -> a pause
          if (/^(?:\|?\s*:?[-*]{2,}:?\s*)+\|?\s*$/.test(t)) return "…";
          if (t.startsWith("|")) {                                    // table row: cells
            const cells = t.split("|").map((c) => ttsText(c, lang)).filter(Boolean);
            return cells.length ? cells.join(", ") + "." : null;
          }
          let s = t
            .replace(/^[ \t]*[•·▪▸►‣⁃✦✧◆◇○●◦*+-](?=[ \t])/, "") // bullet marker
            .replace(/^[ \t]*(\d+)[.)](?=[ \t])/, "$1 ")           // ordered: keep the number
            .replace(/^#{1,6}\s+/, "");                              // heading marker
          s = s.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1");             // link -> text
          s = s.replace(/https?:\/\/\S+/g, (u) => speakUrl(u, lang));   // url -> spoken
          const clean = ttsText(s, lang);
          if (!clean) return null;
          return /[.!?:;…]\s*$/.test(clean) ? clean : clean + ".";    // sentence end = pause
        };

        // spoken projection of a WHOLE chunk (its lines, in order): the chat
        // displays the raw chunk text, the voice speaks this one
        const spokenOf = (raw, lang) => {
          const st = { code: false };
          const parts = [];
          for (const ln of raw.split("\n")) {
            const sp = lineSpoken(ln, st, lang);
            if (sp !== null) parts.push(sp);
          }
          return parts.join("\n");
        };

        const queueChunk = (piece) => {
          const raw = piece.text;
          if (raw.includes("```")) return; // code fences: streamed live via
          // partial increments, never chunked nor voiced (no audio in them)
          ttsChain = ttsChain.then(async () => {
            const clean = spokenOf(raw, langOf(raw));   // voice: projection; chat: raw below
            // first voiced chunk decides the conversation language for this turn
            // (clean prose, reliable): update lastLang + voice before synthesizing.
            if (!turnVoiceSet) {
              const d = detectLang(raw);
              if (d) {
                turnVoiceSet = true;
                if (d !== lastLang) { lastLang = d; turnVoice = await pickVoiceFor(d); }
                // arm the explicit language lock: trust the detection when the
                // user message agrees (langOf) or is too short to judge — the
                // noisy user-message heuristic must never lock the WRONG language
                if (!langLocked) {
                  const uWords = uText.toLowerCase().replace(/[^\p{L}\s']/gu, " ").split(/\s+/).filter(Boolean);
                  if (langOf(uText) === d || uWords.length < 6) langLocked = true;
                }
              }
            }
            // code/emoji only, or muted: nothing to read, the chunk goes silent
            if (!clean || muted) return emitRun("chunk", { text: raw, url: null, from: piece.from, to: piece.to });
            // start streaming synthesis (RAM buffer, no files on disk)
            synth(clean, turnVoice);
            emitRun("chunk", { text: raw, url: `/tts?text=${encodeURIComponent(clean)}&v=${encodeURIComponent(turnVoice)}`, from: piece.from, to: piece.to });
          });
          return ttsChain;
        };

        unsubscribe = session.subscribe((event) => {
          if (event.type === "message_update") {
            const ae = event.assistantMessageEvent;
            if (ae?.type === "text_delta") {
              const fencesBefore = (full.match(/```/g) || []).length;
              full += ae.delta;
              const fencesAfter = (full.match(/```/g) || []).length;
              emitRun("delta", { text: ae.delta });
              ttsBuf += ae.delta;
              for (const s of takeSentences(false)) queueChunk(s);
              // code fences stream live as per-delta increments (open and
              // close deltas included): sync mode shows non-spoken content
              // smoothly instead of in chunks; capped at 64KB per block
              if ((fencesBefore % 2 === 1 || fencesAfter % 2 === 1) && full.length < 65536) {
                emitRun("partial", { text: ae.delta });
              }
            }
            else if (ae?.type === "thinking_delta") emitRun("thinking", { text: ae.delta });
          } else if (event.type === "message_end") {
            // pi-ai AssistantMessage carries the stop reason: "length" means
            // the model hit its output limit mid-text — surface it instead of
            // letting the chat show a silently truncated answer
            const m = event.message || event.msg;
            if (m && m.stopReason === "length") emitRun("warn", { reason: "length" });
          } else if (event.type === "tool_execution_start") {
            // flush narration pending before this tool so the voice ends with the
            // transcript segment it introduces (the client opens a fresh text
            // segment after a tool); without this the sentence buffer would span
            // across the tool and desync audio from the transcript
            for (const s of takeSentences(true)) queueChunk(s);
            emitRun("tool", { phase: "start", name: event.toolName, args: capPayload(event.args) });
          } else if (event.type === "tool_execution_end") {
            emitRun("tool", { phase: "end", name: event.toolName, result: capPayload(event.result), isError: !!event.isError });
            capSessionPayload(event);
          }
        });

        // sample context usage before the run: compared with the post-run
        // sample below, a sharp drop (or the SDK nulling it) means the SDK
        // compacted the context mid-run — the status ticker reports it
        let ctxBefore = null;
        try { const u = session.getContextUsage?.(); if (u && u.contextWindow > 0) ctxBefore = { tokens: u.tokens ?? null, percent: u.percent ?? null }; } catch {}
        await session.prompt(promptText, opts);
        if (unsubscribe) { unsubscribe(); unsubscribe = null; }

        const answer = session.getLastAssistantText() || full;
        const ms = Date.now() - t0;

        // auto-title (pi mode): like chat mode, wait for two full exchanges
        // (real topic, not a trivial opener) before naming the session from
        // its context, once. getSessionName() is the gate — a session that
        // already carries a name is never renamed, even if the topic shifts
        // later on. Until then the sidebar shows the derived placeholder.
        if (mode === "pi") {
          try {
            const sm = session.sessionManager;
            const hist = (session.state?.messages || []).filter((m) => m.role === "user" || m.role === "assistant");
            const userTurns = hist.filter((m) => m.role === "user").length;
            if (sm && typeof sm.getSessionName === "function" && !sm.getSessionName() && userTurns >= 2) {
              const textOf = (m) => {
                const c = m.content;
                if (typeof c === "string") return c;
                if (Array.isArray(c)) return c.map((b) => (b && b.type === "text" ? b.text : "")).filter(Boolean).join("\n");
                return "";
              };
              const conv = hist.map((m) => {
                let t = textOf(m).trim();
                if (m.role === "user") {
                  t = t.replace(/\n\nCurrent date:[^\n]*\n?/g, "").trim();
                  t = t.replace(/\n\n\(CONVERSATION LANGUAGE:[^\n]*\)\s*$/, "").replace(/\n\n\(Answer in the language of the user's own sentences[^\n]*\)\s*$/, "").replace(/\n\n\(The user is writing in [^\n]*\)\s*$/, "").trim();
                  t = t.replace(/\n?(?:Use the web_search tool when up-to-date[^\n]*|Web search is currently disabled[^\n]*)\s*$/, "").trim();
                }
                const s = t.replace(/\s+/g, " ").trim();
                return (m.role === "user" ? "User: " : "Assistant: ") + (s.length > 700 ? s.slice(0, 700) + "…" : s);
              }).join("\n");
              const autoT = await aiTitle(conv);
              if (autoT) { sm.appendSessionInfo(autoT); emitRun("title", { title: autoT }); }
            }
          } catch {}
        }

        let outTokens = 0;
        for (let i = session.state.messages.length - 1; i >= 0; i--) {
          const m = session.state.messages[i];
          if (m.role === "assistant" && m.usage?.output) { outTokens = m.usage.output; break; }
        }
        // per-turn context-window usage (SDK getContextUsage -> {tokens, contextWindow, percent});
        // tokens/percent are null right after a compaction — the UI then shows a dash
        let ctx = null;
        try { const u = session.getContextUsage?.(); if (u && u.contextWindow > 0) ctx = { tokens: u.tokens ?? null, contextWindow: u.contextWindow, percent: u.percent ?? null }; } catch {}
        if (ctxBefore && ctxBefore.percent != null && ctxBefore.percent >= 75 && ctx &&
            (ctx.tokens == null || (ctxBefore.tokens != null && ctx.tokens < ctxBefore.tokens))) {
          emitRun("status", { phase: "compacted", from: ctxBefore.tokens, to: ctx.tokens ?? null });
        }
        emitRun("meta", { ms, tokens: outTokens, tokps: outTokens && ms > 0 ? outTokens / (ms / 1000) : 0, ctx });
        // live count at turn end: the console tracks growth in both modes
        // (the creation line above is only meaningful for resumed pi sessions)
        console.log(`[session] mode=${mode} messages=${session.state?.messages?.length ?? 0} (run done)`);

        // last leftover sentence + wait for the TTS pipeline
        for (const s of takeSentences(true)) queueChunk(s);
        await ttsChain;

        emitRun("done", {});
        closeRun();
        res.end();
      } catch (e) {
        if (unsubscribe) { unsubscribe(); unsubscribe = null; }
        emitRun("error", { message: String(e.message || e) });
        closeRun();
        res.end();
      }
    });
    return;
  }

  // static serving of the agent artifact folder: GET /out/<file> (traversal-safe)
  if (req.method === "GET" && (url.pathname === "/out" || url.pathname.startsWith("/out/"))) {
    if (url.pathname === "/out") { res.writeHead(302, { Location: "/out/" }); res.end(); return; }
    const rel = decodeURIComponent(url.pathname.slice("/out/".length));
    const p = path.resolve(OUT_DIR, rel);
    if (p !== OUT_DIR && !p.startsWith(OUT_DIR + path.sep)) { res.writeHead(403); res.end(); return; }
    let target = p;
    try {
      if (fs.statSync(p).isDirectory()) target = path.join(p, "index.html");
    } catch {
      res.writeHead(404); res.end("not found"); return;
    }
    serveFile(res, target);
    return;
  }

  // public share links: GET /s/<token>[/<subpath>] — token issued via POST /share
  if (req.method === "GET" && url.pathname.startsWith("/s/")) {
    const rest = decodeURIComponent(url.pathname.slice("/s/".length));
    const slash = rest.indexOf("/");
    const token = slash === -1 ? rest : rest.slice(0, slash);
    const sub = slash === -1 ? "" : rest.slice(slash + 1);
    const s = shares[token];
    if (!s) { res.writeHead(404); res.end("not found"); return; }
    if (s.exp <= Date.now()) { delete shares[token]; saveShares(); res.writeHead(410); res.end("share expired"); return; }
    const base = path.resolve(OUT_DIR, s.path);
    if (base !== OUT_DIR && !base.startsWith(OUT_DIR + path.sep)) { res.writeHead(404); res.end("not found"); return; }
    let target;
    try {
      if (sub) {
        if (!fs.statSync(base).isDirectory()) { res.writeHead(404); res.end("not found"); return; }
        target = path.resolve(base, sub);
        if (!target.startsWith(base + path.sep)) { res.writeHead(403); res.end(); return; }
      } else {
        target = base;
        if (fs.statSync(base).isDirectory()) target = path.join(base, "index.html");
      }
    } catch { res.writeHead(404); res.end("not found"); return; }
    serveFile(res, target);
    return;
  }

  // share management: list / create / revoke (only meaningful when share.enabled)
  if (url.pathname === "/shares" && req.method === "GET") {
    if (!shareOn) return json(200, { enabled: false, shares: [] });
    pruneShares();
    return json(200, {
      enabled: true, defaultTtlH: SHARE_DEFAULT_TTL_H, maxTtlH: SHARE_MAX_TTL_H,
      base: publicOrigin(req),
      shares: Object.entries(shares).map(([token, s]) => ({ token, path: s.path, exp: s.exp, created: s.created })),
    });
  }
  if (url.pathname === "/share" && (req.method === "POST" || req.method === "DELETE")) {
    if (!shareOn) return json(403, { error: "sharing disabled (config share.enabled)" });
    let body = ""; req.on("data", (c) => (body += c));
    req.on("end", () => {
      let parsed;
      try { parsed = JSON.parse(body || "{}"); } catch { return json(400, { error: "bad json" }); }
      if (req.method === "DELETE") {
        const t = String(parsed.token || "");
        if (!shares[t]) return json(404, { error: "no such share" });
        delete shares[t]; saveShares();
        return json(200, { ok: true });
      }
      const rel = String(parsed.path || "").replace(/^\/+/, "");
      if (!rel) return json(400, { error: "missing path" });
      const abs = path.resolve(OUT_DIR, rel);
      if (abs !== OUT_DIR && !abs.startsWith(OUT_DIR + path.sep)) return json(403, { error: "path outside out/" });
      if (!fs.existsSync(abs)) return json(404, { error: "not found in out/" });
      // idempotent create: a live token for the same path is reused instead of
      // minting another one (repeated 🔗 clicks must not pile up duplicates)
      const now0 = Date.now();
      const live = Object.keys(shares).find((t) => shares[t].path === rel && shares[t].exp > now0);
      if (live) {
        return json(200, {
          token: live, reused: true, exp: shares[live].exp,
          url: publicOrigin(req) + "/s/" + live,
          ttlH: Math.max(1, Math.round((shares[live].exp - now0) / 3600000)),
        });
      }
      const ttlH = Math.min(Math.max(Number(parsed.ttlH) || SHARE_DEFAULT_TTL_H, 1), SHARE_MAX_TTL_H);
      const token = crypto.randomBytes(16).toString("hex");
      const now = Date.now();
      shares[token] = { path: rel, exp: now + ttlH * 3600 * 1000, created: now };
      pruneShares(now);
      saveShares();
      json(200, { token, url: publicOrigin(req) + "/s/" + token, exp: shares[token].exp, ttlH });
    });
    return;
  }

  res.writeHead(404); res.end();
});

server.listen(PORT, HOST, () => console.log(`NEXUS ready: http://localhost:${PORT}`));
// pre-warm the TTS worker: the first chunk does not pay the Python startup cost
ensureWorker();