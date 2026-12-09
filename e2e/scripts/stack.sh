#!/usr/bin/env bash
# Local E2E stack on the build VM: the shared local Paddock (started if down, never stopped here),
# apps/api against the rb-pg Postgres, and the web dev server.
# Usage: stack.sh start|stop|status. State and logs go to $E2E_RUN_DIR (default ~/rb/e2e-run).
set -euo pipefail

repo="$(cd "$(dirname "$0")/../.." && pwd)"
run="${E2E_RUN_DIR:-$HOME/rb/e2e-run}"
paddock_local="${PADDOCK_LOCAL:-$HOME/rebuild/bin/paddock-local.sh}"
paddock_url="${PADDOCK_URL:-http://127.0.0.1:18080}"
pg_env="${E2E_PG_ENV:-$HOME/rebuild/pg.env}"
pg_container="${E2E_PG_CONTAINER:-rb-pg}"
pg_port="${E2E_PG_PORT:-55432}"
db="${E2E_DATABASE:-padcode_e2e}"

free_port() {
  node -e 'const s=require("node:net").createServer().listen(0,"127.0.0.1",()=>{console.log(s.address().port);s.close()})'
}

wait_http() {
  for _ in $(seq 1 120); do
    if curl -fs -o /dev/null "$1"; then return 0; fi
    sleep 1
  done
  echo "timed out waiting for $1" >&2
  return 1
}

alive() {
  [ -f "$run/$1.pid" ] && kill -0 "$(cat "$run/$1.pid")" 2>/dev/null
}

stop_one() {
  if alive "$1"; then
    kill -- "-$(cat "$run/$1.pid")" 2>/dev/null || true
    echo "$1 stopped"
  fi
  rm -f "$run/$1.pid"
}

start() {
  if alive api || alive web; then
    echo "stack already running; run stop first" >&2
    exit 1
  fi
  mkdir -p "$run/secrets"

  if ! curl -fs -o /dev/null "$paddock_url/healthz"; then
    "$paddock_local" start
    wait_http "$paddock_url/healthz"
  fi

  docker start "$pg_container" >/dev/null
  until docker exec "$pg_container" pg_isready -U postgres -q; do sleep 1; done
  if [ -z "$(docker exec "$pg_container" psql -U postgres -tAc "SELECT 1 FROM pg_database WHERE datname = '$db'")" ]; then
    docker exec "$pg_container" psql -U postgres -qc "CREATE DATABASE $db"
  fi

  local api_port web_port
  api_port="$(free_port)"
  web_port="$(free_port)"
  local api_url="http://127.0.0.1:$api_port"
  local web_url="http://127.0.0.1:$web_port"

  (
    set -a
    . "$pg_env"
    set +a
    cd "$repo/apps/api"
    DATABASE_URL="postgres://postgres:$PGPASSWORD@127.0.0.1:$pg_port/$db" \
      PADCODE_HOST=127.0.0.1 PORT="$api_port" PADCODE_WEB_ORIGINS="$web_url" \
      PADCODE_SECRETS_DIR="$run/secrets" \
      setsid node src/main.ts >"$run/api.log" 2>&1 </dev/null &
    echo $! >"$run/api.pid"
  )
  wait_http "$api_url/healthz"

  (
    cd "$repo/apps/web"
    HOST=127.0.0.1 PORT="$web_port" setsid node_modules/.bin/vp dev --strictPort >"$run/web.log" 2>&1 </dev/null &
    echo $! >"$run/web.pid"
  )
  wait_http "$web_url/"

  printf '{"webUrl":"%s","apiUrl":"%s","paddockUrl":"%s"}\n' "$web_url" "$api_url" "$paddock_url" >"$run/stack.json"
  cat "$run/stack.json"
}

stop() {
  stop_one web
  stop_one api
  rm -f "$run/stack.json"
}

status() {
  for name in api web; do
    if alive "$name"; then echo "$name running pid $(cat "$run/$name.pid")"; else echo "$name stopped"; fi
  done
  "$paddock_local" status
  [ -f "$run/stack.json" ] && cat "$run/stack.json"
  return 0
}

case "${1:-status}" in
  start) start ;;
  stop) stop ;;
  status) status ;;
  *)
    echo "usage: $0 start|stop|status" >&2
    exit 2
    ;;
esac
