#!/bin/sh
set -e
cd "$(dirname "$0")"

if ! command -v node >/dev/null 2>&1; then
  echo "[ERROR] Node.js not found in PATH. Please install Node.js 18+ LTS from https://nodejs.org/." >&2
  exit 1
fi

if ! node -e "process.exit(Number(process.versions.node.split('.')[0]) >= 18 ? 0 : 1)" 2>/dev/null; then
  echo "[ERROR] Node.js 18+ is required (current: $(node -v)). Please upgrade from https://nodejs.org/." >&2
  exit 1
fi

if [ ! -f ".env" ] && [ -f ".env.example" ]; then
  cp .env.example .env
  chmod 600 .env 2>/dev/null || true
  echo "[INIT] Created .env from .env.example (mode 0600)."
fi

echo "============================================"
echo " HFUT AI4S API Bridge starting..."
echo " Bridge Endpoint : http://127.0.0.1:${BRIDGE_PORT:-18433}"
echo " Admin Console   : http://127.0.0.1:${ADMIN_PORT:-18434}"
echo " Open the Admin Login URL printed below"
echo " (or use configured ADMIN_TOKEN) to sign in."
echo "============================================"
exec node bridge.mjs
