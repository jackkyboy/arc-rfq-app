#!/bin/bash
set -e
cd "$(dirname "$0")"
export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"
if ! command -v node >/dev/null 2>&1 && [ -s "$HOME/.nvm/nvm.sh" ]; then
  . "$HOME/.nvm/nvm.sh"
fi
if ! command -v npm >/dev/null 2>&1 || ! node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 20 ? 0 : 1)' 2>/dev/null; then
  echo 'Node.js 20+ is required. Install it from https://nodejs.org and reopen this file.'
  /usr/bin/open https://nodejs.org
  read -r -p "Press Enter to close."
  exit 1
fi
if [ ! -f node_modules/.arc-rfq-ready ] || [ package-lock.json -nt node_modules/.arc-rfq-ready ]; then
  npm ci --no-audit --no-fund
  touch node_modules/.arc-rfq-ready
fi
node server.mjs &
app_pid=$!
trap 'kill "$app_pid" 2>/dev/null || true' EXIT
for attempt in {1..40}; do
  if /usr/bin/curl -fsS http://127.0.0.1:4176/api/config >/dev/null 2>&1; then
    /usr/bin/open http://127.0.0.1:4176/
    wait "$app_pid"
    exit
  fi
  if ! kill -0 "$app_pid" 2>/dev/null; then
    wait "$app_pid"
    exit
  fi
  sleep 0.25
done
echo 'The local server did not start.'
exit 1
