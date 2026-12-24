#!/bin/sh
set -e
cd "$(dirname "$0")"

if ! command -v node >/dev/null 2>&1; then
  echo "[ERROR] node not found in PATH (requires Node >= 18)" >&2
  exit 1
fi

if ! node -e "process.exit(Number(process.versions.node.split('.')[0]) >= 18 ? 0 : 1)" 2>/dev/null; then
  echo "[ERROR] Node.js 18+ is required (current: $(node -v))." >&2
  exit 1
fi

if [ ! -f ".env" ] && [ -f "../.env.example" ]; then
  cp "../.env.example" ".env"
  chmod 600 .env 2>/dev/null || true
  echo "[INIT] Created mobile/.env from ../.env.example (mode 0600)."
fi

if [ -f bridge.pid ]; then
  OLD_PID=$(cat bridge.pid 2>/dev/null || true)
  if [ -n "$OLD_PID" ] && kill -0 "$OLD_PID" 2>/dev/null; then
    echo "HFUT mobile bridge is already running (PID: $OLD_PID)"
    echo "Bridge URL: http://127.0.0.1:18433/v1"
    echo "Admin  URL: http://127.0.0.1:18434"
    if [ -s .admin_token ]; then
      TOK=$(tr -d '\r\n' < .admin_token)
      [ -n "$TOK" ] && echo "Admin Login URL: http://127.0.0.1:18434/?token=$TOK"
    fi
    exit 0
  fi
  rm -f bridge.pid
fi

nohup node hfut-mobile-bridge.mjs >> bridge.log 2>&1 &
NEW_PID=$!
echo "$NEW_PID" > bridge.pid

READY=0
for i in 1 2 3 4 5 6 7 8 9 10; do
  if node -e "fetch('http://127.0.0.1:18433/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" 2>/dev/null; then
    READY=1
    break
  fi
  sleep 1
done

if [ "$READY" -eq 1 ]; then
  echo "HFUT mobile bridge started (PID: $NEW_PID)"
  echo "Bridge Base URL: http://127.0.0.1:18433/v1"
  echo "Admin Console  : http://127.0.0.1:18434"
  if [ -s .admin_token ]; then
    TOK=$(tr -d '\r\n' < .admin_token)
    [ -n "$TOK" ] && echo "Admin Login URL: http://127.0.0.1:18434/?token=$TOK"
  fi
else
  echo "Bridge started (PID: $NEW_PID), health check pending. See bridge.log:"
  tail -n 20 bridge.log 2>/dev/null || true
fi
