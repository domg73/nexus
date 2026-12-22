#!/usr/bin/env bash
# ============================================================
#  NEXUS Voice Chat - portable setup (Linux / WSL)
#  mirror of setup.bat:
#  - creates a Python venv (venv-linux) and installs edge-tts
#  - installs the Node dependencies (always the latest SDK; re-run to update)
#  - creates config.json with defaults (editable later)
#  Run this once, then use run.sh
# ============================================================
set -euo pipefail
cd "$(dirname "$0")"

echo
echo "[1/5] Checking Python..."
if ! command -v python3 >/dev/null 2>&1; then
  echo "  ERROR: python3 not found. Install Python 3.10+ (apt install python3 python3-venv) and retry."
  exit 1
fi

if [ -x venv-linux/bin/python ]; then
  echo "  venv-linux already present, skipping creation."
else
  echo "  Creating virtual environment (venv-linux)..."
  python3 -m venv venv-linux || { echo "  ERROR: venv creation failed."; exit 1; }
fi

echo "[2/5] Installing TTS engines in the venv..."
./venv-linux/bin/pip install --quiet --disable-pip-version-check edge-tts || { echo "  ERROR: pip install edge-tts failed - check network."; exit 1; }
# Local offline engine (titl / teacher-in-the-loop): opt-in via the settings toggle.
# Its Requires-Python marker says <3.13 but it runs fine on 3.13, so bypass it.
# Failure here is non-fatal: edge-tts (the default) keeps working without it.
./venv-linux/bin/pip install --quiet --disable-pip-version-check teacher-in-the-loop==0.1.0 --ignore-requires-python \
  || echo "  WARNING: titl install failed - the local voice option is unavailable, edge-tts still works."
# English voice (af_heart) needs spaCy's en_core_web_sm; Italian uses eSpeak NG.
./venv-linux/bin/python -m spacy download en_core_web_sm >/dev/null 2>&1 || true

echo "[3/5] Checking Node.js..."
if ! command -v node >/dev/null 2>&1; then
  echo "  ERROR: Node.js not found. Install Node 18+ (nvm install --lts) and retry."
  exit 1
fi

echo "[4/5] Installing dependencies via npm..."
if [ ! -f package.json ]; then
  echo "  package.json missing - creating a default one..."
  cat > package.json << 'EOF'
{
  "name": "nexus",
  "private": true,
  "type": "module",
  "description": "Portable local voice chat: web UI streaming answers from a local LLM with low-latency streaming voice - cloud edge-tts or fully local",
  "dependencies": {
    "@earendil-works/pi-coding-agent": "^1.8.0",
    "typebox": "^1.3.27",
    "unpdf": "^3.1.0"
  }
}
EOF
fi
npm install @earendil-works/pi-coding-agent@latest unpdf --no-audit --no-fund || { echo "  ERROR: npm install failed - check network."; exit 1; }
# show what got installed (handy after an update)
node -p "require('./node_modules/@earendil-works/pi-coding-agent/package.json').version" 2>/dev/null | sed 's/^/  SDK: /' || true

echo "[5/5] Configuration (config.json)..."
if [ -f config.json ]; then
  echo "  config.json already present - keeping it. Edit it to change settings."
else
  read -rp "  Chat port [8765]: " CFG_PORT; CFG_PORT=${CFG_PORT:-8765}
  read -rp "  LLM baseUrl [http://127.0.0.1:9931/v1]: " CFG_URL; CFG_URL=${CFG_URL:-http://127.0.0.1:9931/v1}
  read -rp "  API key [local]: " CFG_KEY; CFG_KEY=${CFG_KEY:-local}
  read -rp "  Public host for artifact links, optional [empty = localhost:port]: " CFG_HOST
  read -rp "  Bind address, 0.0.0.0 for LAN [127.0.0.1]: " CFG_BIND_HOST; CFG_BIND_HOST=${CFG_BIND_HOST:-127.0.0.1}
  cat > config.json << EOF
{
  "port": $CFG_PORT,
  "host": "$CFG_BIND_HOST",
  "publicHost": "$CFG_HOST",
  "historyMessages": 24,
  "llm": {
    "baseUrl": "$CFG_URL",
    "apiKey": "$CFG_KEY"
  },
  "tts": {
    "voicePrefixes": ["it-", "en-GB", "en-US"]
  },
  "pi": {
    "cwd": "",
    "resume": true,
    "tools": false
  },
  "share": {
    "enabled": false,
    "defaultTtlH": 168,
    "maxTtlH": 720
  },
  "exa": {
    "apiKey": ""
  }
}
EOF
  echo "  config.json created - edit it anytime to change settings."
  echo "  NOTE: pi.tools stays false (safety): the agent file tools"
  echo "  (write/edit/bash/...) are enabled ONLY by editing config.json manually."
  echo "  NOTE: exa.apiKey is empty by default - fill it in config.json to"
  echo "  use your own Exa plan (without it, searches run on the anonymous tier)."
fi

echo
echo "  Setup complete. Then run:  ./run.sh"
echo