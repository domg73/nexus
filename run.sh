#!/usr/bin/env bash
# Start the voice chat server (Linux / WSL) — mirror of run.bat
# (run setup.sh first if not done yet)
cd "$(dirname "$0")"

# Port busy? (a previous instance left running) -> stop it, then start
if command -v ss >/dev/null 2>&1; then
  OWNER=$(ss -ltnp 2>/dev/null | grep -m1 ":8765 " | grep -oP 'pid=\K[0-9]+' || true)
else
  OWNER=""
fi
if [ -n "${OWNER:-}" ]; then
  echo "Port 8765 is busy (PID $OWNER) - checking..."
  if grep -q node "/proc/$OWNER/comm" 2>/dev/null; then
    echo "Stopping the other chat instance..."
    kill "$OWNER" 2>/dev/null
    sleep 2
  else
    echo "WARNING: port held by a non-node process (PID $OWNER) - it may fail."
  fi
fi

exec node server.mjs