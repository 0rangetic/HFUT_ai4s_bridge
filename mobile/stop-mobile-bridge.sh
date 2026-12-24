#!/bin/sh
cd "$(dirname "$0")"

if [ ! -f bridge.pid ]; then
  echo "bridge.pid not found; bridge may not be running."
  exit 0
fi

PID=$(cat bridge.pid 2>/dev/null || true)
if [ -n "$PID" ] && kill -0 "$PID" 2>/dev/null; then
  kill "$PID"
  echo "Stopped HFUT mobile bridge (PID: $PID)"
else
  echo "Process not running (stale PID: $PID)"
fi
rm -f bridge.pid
