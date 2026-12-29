![NEXUS banner](assets/banner.jpeg)

# NEXUS

> 🎧 **Live demo (non-interactive):** [ai.domg73.cc/nexus](https://ai.domg73.cc/nexus/) — a simulated NEXUS conversation (user input, agent reasoning, code generation, web search, voice synced to the text) that plays automatically. It does not accept input — to run the interactive NEXUS yourself, see [Setup](#setup-portable).

Portable local voice chat: a web UI that streams answers from a local LLM, with low-latency streaming voice — cloud (**edge-tts**) or fully local/offline (**Teacher in the Loop**), switched in ⚙️ settings.

## Features

- 💬 Chat with SSE streaming, markdown, thinking levels, web search (Exa)
- 🔊 Streaming TTS: text is revealed in sync with the spoken voice (no audio files on disk — a resident Python worker streams audio through RAM). **Two engines** in ⚙️ settings → Voice engine: **edge-tts** (Microsoft cloud, higher quality) or **Teacher in the Loop** (fully local/offline, distilled Kokoro voices) — see *Text-to-speech engines*
- 🎙️ **Voice mode (local ASR)**: mic toggle next to send — live caption inside the input area, duplex with automatic turn-closing, on-device recognition (tinyasr, italiano/English/IT+EN) — see *Voice mode (local ASR)*
- 🧭 **Model management**: catalog of the models the backend exposes, explicit selection (persisted in `config.json`), ⚙️ settings → Model. Loading stays on-demand: a proxy that lets the client choose (router mode) wakes whatever model a request names; with a single-backend setup the app follows the loaded model
- 📎 Attachments: images, text documents (up to 300 KB) and PDFs (up to 15 MB, text extracted server-side with unpdf — the same library the pi stack uses for PDF reading)
- 🌍 Multilingual (Italian / English): by default the voice follows the language of the text (AUTO); a specific voice can be picked in ⚙️ settings — the choice is stored in the browser, not in config.json
- 🧩 Code blocks and other non-spoken content stream live, even while long answers
- 🛠️ **Two working modes** (the sidebar Chat/Pi switch — a first-class part of the app, not a side extra): **chat mode** — conversations live in the browser (localStorage), isolated per conversation, artifacts go to `out/`; **pi mode** — the agent runs against a project folder with file-backed sessions shared with your pi install (same agent dir, same extensions), resumable across restarts (folder + session picker in ⚙️ settings). Agent tools (`bash/read/write/edit/grep/ls`) work in **both** modes once enabled via `pi.tools` — see *Chat mode vs pi mode* below
- 🛠️ **Tool activity**: the chat stays clean — a compact live trace in the footer status line (sticky until the next call or the run-end tally, which lists counts) plus a collapsible **tool console** chip above the composer (🛠 N) listing every call of the run with arguments and results; ⚙️ settings → Tool details additionally re-enables per-call expandable cards inline in the chat (choice stored in the browser)
- 📐 **Math rendering**: inline `$...$` and display `$$...$$` are rendered as formulas with vendored KaTeX (offline, ~600 KB incl. fonts); plain text, currency and code spans are left untouched. For the voice, the LaTeX subset a model emits (`\frac`, `\sqrt`, `^`, `_`, `\int`, greek, operators…) is converted to spoken words in the language of the voice before synthesis; unknown syntax falls back to plain characters
- 📥 **Chat export**: standalone HTML transcript per saved conversation/session (download button in the sidebar) — text only, no thinking or tool calls
- 📦 **Artifact folder `out/`**: in **chat mode** the generated web artifacts (html games, pages, apps) go into the `out/` subfolder inside the NEXUS folder — served statically at `http://localhost:8765/out/…` (or via `publicHost`) and presented as clickable links — while any temporary/scratch file goes into `tmp/`. Pi mode is unaffected: the agent works in the project folder as usual

## Chat mode vs pi mode

The sidebar switch (Chat / Pi) moves between two working modes. It changes *where the agent works* and *where conversations are stored* — **not** the toolset: agent tools (`bash`, `read`, `write`, `edit`, `grep`, `ls`) work in **both** modes whenever they are enabled via `pi.tools`; web search is available in both either way.

| | chat mode (default) | pi mode |
|---|---|---|
| Conversations live in | the browser (localStorage), one isolated context per conversation | server-side session files (`.jsonl`), shared with your pi install |
| Server context | disposable working copy: rebuilt from the browser copy each time a conversation is opened (`/new` + `/seed`), nothing persisted server-side | durable: resumes across restarts (session picker in ⚙️ settings) |
| Agent cwd | the NEXUS folder — web artifacts go to `out/`, scratch to `tmp/` | the project folder (`pi.cwd`) — the agent works there as usual |
| Best for | everyday chat, generated artifacts, voice-first use | real coding sessions against a project, continuity with pi |

So in chat mode the in-memory session on the server is only the scratch context for the current turn — the durable history is the one in your browser. That is what the server console prints at run start ("working context: chat history lives in the browser, re-seeded per conversation"): there is no server-side chat history to lose on restart.

## Requirements

- Node.js 18+
- Python 3.10+
- An **OpenAI-compatible** LLM endpoint — e.g. a llama.cpp server directly, or a proxy fronting one, exposed at a `/v1` base URL. llama.cpp is the tested reference; any server speaking the OpenAI chat-completions API works, though context-size/vision detection and cold/warm handling use llama.cpp-style extras when available

## Setup (portable)

1. Copy **all files listed in Files** below into a folder.
2. Double-click `setup.bat`: it creates the `venv`, installs `edge-tts` plus the optional local engine `teacher-in-the-loop` (Teacher in the Loop) and the npm dependency — **always the latest SDK** (re-run `setup.bat` anytime to refresh it, or delete `node_modules` first) — and, if `config.json` is missing, generates it interactively (defaults shown, changeable on the spot: port / llm / public host / bind address; `pi.tools` is **not** asked — safety gate, see below).
3. Double-click `run.bat`, then open http://localhost:8765.

**Linux / WSL:** use `setup.sh` / `run.sh` instead of the `.bat` pair. Freshly copied or unzipped scripts often lose the executable bit — restore it first with `chmod +x setup.sh run.sh` (no `sudo` needed for your own files; add it only on *Permission denied*), then run `./setup.sh` and `./run.sh`.

To customize in advance, prepare `config.json` yourself before the setup (see below): `setup.bat` will keep it as it is.

## Configuration (`config.json`)

| Field | Meaning |
|---|---|
| `port` | HTTP port of the chat UI (default 8765) |
| `host` | Bind address of the server (default `127.0.0.1` — loopback only). Set `0.0.0.0` to expose it on the LAN; the setup prompt asks for it |
| `publicHost` | Optional: hostname (port included if needed) used in artifact links instead of `localhost:PORT` — e.g. `nexus.lan:8765` or a domain behind a reverse proxy |
| `llm.baseUrl` | OpenAI-compatible endpoint (e.g. a llama.cpp server), e.g. `http://127.0.0.1:9931/v1` |
| `llm.model` | Optional: model id to use. If omitted, the app follows whatever the backend reports as loaded. When the proxy lets the client choose (router mode), the picker in ⚙️ settings → Model selects the model explicitly and persists it here (sticky: the background poll never swaps away from a pinned model) |
| `llm.apiKey` | API key (use `local` for local servers) |
| `exa.apiKey` | Optional: your own Exa API key for web search — uses your account's plan instead of the anonymous per-IP tier (empty by default; on 402/429 the app falls back to the anonymous tier automatically) |
| `tts.voicePrefixes` | Voice families shown in the picker (default: Italian, UK English, US English) |
| `python` | Optional: force a specific Python interpreter (default: `venv` if present) |
| `pi.cwd` | Optional: project folder for pi mode (default: the chat folder) |
| `pi.resume` | `true`: continue the most recent session of the project folder |
| `pi.tools` | `true`: activate the agent tools (`bash/read/write/edit/grep/ls`) — in **both** chat and pi mode (config-only; the sidebar Chat/pi switch toggles mode, not tools). **Safety gate**: `setup.bat` never asks for it — enable it only by editing `config.json` manually |
| `share.enabled` | `true`: tokenized share links for `out/` artifacts (🔗 button in chat + management in ⚙️ settings). Off by default |
| `share.defaultTtlH` / `share.maxTtlH` | Default / max share-link expiry in hours (default 168 = 7 days, max clamp 8760 = 1 year) |
| `historyMessages` | How many messages are shown when loading a saved conversation or pi session (default 24, max 500) |

## Files

| File | Role |
|---|---|
| `server.mjs` | HTTP server: SSE chat, TTS streaming, TTS worker, ASR worker + poll routes, web search |
| `index.html` | Single-page UI: chat, player, icons inlined (pi mark + favicon) |
| `tts_worker.py` | Resident edge-tts worker (streaming, binary frames) |
| `tts_worker_titl.py` | Resident local TTS worker (Teacher in the Loop; offline Kokoro-distilled voices, WAV frames) |
| `asr/asr_worker.py` | Resident tinyasr ASR worker (voice mode; ctypes, stdlib-only) |
| `asr/tinyasr.dll` / `asr/libtinyasr.so` | Vendored native tinyasr library (~1 MB), one per platform; the worker picks by `sys.platform` |
| `asr/models/` | Vendored recognition models: en-es-it-pt + Silero VAD (~39 MB) — bundled, nothing to download |
| `vendor.js` | marked + DOMPurify bundled locally |
| `vendor/katex/` | vendored KaTeX (js + css + woff2 fonts, ~600 KB) for math rendering |
| `package.json` / `package-lock.json` | npm manifest + locked dependency tree (keep them in sync) |
| `setup.bat` / `run.bat` | Portable setup / start (Windows) |
| `setup.sh` / `run.sh` | Portable setup / start (Linux / WSL) |
| `config.json` | Configuration — **optional**: `setup.bat` generates it if missing |

## Text-to-speech engines

NEXUS streams the spoken voice through a resident Python worker (no audio files on disk). Two engines, switched in ⚙️ settings → Voice engine and stored in the browser:

- **edge-tts** (default) — Microsoft's cloud text-to-speech. Higher natural quality, but the text leaves the machine. The voice follows the language of the reply (AUTO) or a chosen one; `tts.voicePrefixes` in `config.json` limits the families shown.
- **Teacher in the Loop** (titl) — fully local and offline. Distilled 8M-parameter Kokoro voices (~9 MB int8 ONNX each, downloaded once then cached) run on CPU at ~10-20× realtime. Italian (`im_nicola`, `if_sara`) and English (`af_heart`); the voice auto-matches the reply language (IT → Nicola, EN → Heart). Phonemization via Misaki + eSpeak NG. A good fit for 100% privacy or no network.

Both share the same streaming pipeline; the choice persists in the browser (localStorage) and is applied at load. The local engine needs the `teacher-in-the-loop` package (installed by `setup.bat`); English also uses spaCy's `en_core_web_sm`.

## Voice mode (local ASR)

The mic icon next to the send button toggles voice mode. While on:

- the input area is disabled and becomes the **live caption**: committed words in normal color, live hypothesis dim/italic;
- **duplex with automatic turn-closing**: the turn closes at a pause via tinyasr's end-of-turn head when confident, or after 3 s of silence detected client-side (the head is not always confident on real voices); the text then goes through the normal pipeline, exactly like pressing send;
- the mic **pauses while the assistant speaks** (half-duplex): the model never hears its own voice;
- toggling off restores the textarea. Optional ⚙️ setting "Dictation" (default off): keeps recognized text as an editable draft in the input instead of discarding it.

Everything is self-contained in `asr/`: `asr_worker.py` (resident worker, ctypes), the native library for your platform (`tinyasr.dll` on Windows, `libtinyasr.so` on Linux/WSL), `models/` (en-es-it-pt + Silero VAD, ~39 MB). No new dependencies — the worker is stdlib-only Python (venv). The ⚙️ settings let you pick the recognition language (italiano, English, or IT+EN); a single language keeps the full-context passes at half the cost of the bilingual mode. Beam 1 for live. Audio: the browser resamples to 16 kHz mono float32 (AudioContext sampleRate) in 200 ms chunks, with a JS linear-resample fallback.

## Connectivity & deployment

The same build works from every access path; there is no per-path code. Three things to know:

**Linux / WSL support.** One distribution runs on Windows and Linux/WSL: `setup.sh` / `run.sh` mirror the `.bat` pair (Linux venv goes to `venv-linux`, the server picks the right interpreter automatically). The only per-platform files are the native ASR library — `asr/tinyasr.dll` (Windows) and `asr/libtinyasr.so` (Linux, built from the tinyasr repo with crate-type cdylib) — and the worker picks the right one by platform.

**ASR event transport.** The live caption travels to the client as short repeated requests (`/asr/poll`, ~4/s), not as a server-push stream: long-lived SSE streams die on some proxy paths (observed through Cloudflare), while short requests traverse any proxy. One transport, indifferent to the route.

**The microphone needs a secure context.** Browsers allow `getUserMedia` only over HTTPS or `localhost` — a browser rule, not an app limitation. Over plain HTTP from a network address, everything in NEXUS keeps working except the mic, which says so in the caption.

| Path | Chat | Voice mode | Notes |
|---|---|---|---|
| Public domain (any TLS front: reverse proxy, tunnel, CDN) | ✅ | ✅ | HTTPS from the edge; NEXUS itself adds no auth — see the note below |
| Tailscale, `https://<host>.<tailnet>.ts.net` (MagicDNS HTTPS / `tailscale serve`) | ✅ | ✅ | no HTTP proxy in between; reachable by tailnet members only |
| `http://localhost:8765` (or via LAN host that is localhost) | ✅ | ✅ | localhost is a secure context |
| Plain HTTP from a LAN/tailnet IP (`http://10.x` / `http://100.x`) | ✅ | ❌ mic only | secure-context rule above; everything else unaffected |

**No built-in access protection.** NEXUS has no login or auth of its own: anyone who can reach the port can use the app. If you want it protected, put an auth layer in front — e.g. Cloudflare Access (the author's own setup, used here as an example), Nginx Proxy Manager basic auth, or a tailnet-only bind. The app behaves identically behind any of them.

To enable the mic on a plain-HTTP LAN address, put a certificate in front of the port (reverse proxy with TLS, or Tailscale HTTPS); no NEXUS change needed.

## Sharing artifacts

With `share.enabled`, every `/out/` link in the chat gets a 🔗 button: one click creates a public tokenized link `https://<host>/s/<token>` (default 7 days, revocable from ⚙️ settings → Active shares) and copies it to the clipboard. Tokens are opaque (16 random bytes), scoped inside `out/` (subpaths included, traversal-safe), expired ones answer 410. The public origin is the config `publicHost` when set (the owner's declaration of where this instance is publicly reachable), otherwise the proxy headers (`X-Forwarded-Proto/Host`), otherwise localhost — so the same feature works behind any domain, or on plain LAN with no proxy at all.

If a reverse proxy with authentication fronts NEXUS (e.g. Nginx Proxy Manager), expose **only** `/s/` — the chat stays protected:

```nginx
location /s/ {
    auth_basic off;
    proxy_pass http://10.8.0.X:8765;   # same forward target as the host (WireGuard/LAN IP)
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header X-Forwarded-Host $host;
    proxy_buffering off;
}
```

## Support

NEXUS is free (MIT). If it has been useful to you, a coffee is welcome — never required:

☕ [Donate via PayPal](https://www.paypal.com/paypalme/domg73)