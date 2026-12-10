#!/usr/bin/env bash
set -euo pipefail

repo="$(cd "$(dirname "$0")/../.." && pwd)"
run="${E2E_RUN_DIR:-$HOME/rb/e2e-run}"
paddock_local="${PADDOCK_LOCAL:-$HOME/rebuild/bin/paddock-local.sh}"
paddock_port="${PADDOCK_PORT:-18080}"
paddock_url="http://127.0.0.1:$paddock_port"
pg_env="${E2E_PG_ENV:-$HOME/rebuild/pg.env}"
pg_container="${E2E_PG_CONTAINER:-rb-pg}"
pg_port="${E2E_PG_PORT:-55432}"
run_name="$(basename "$run" | tr -c 'a-zA-Z0-9\n' _ | tr A-Z a-z | cut -c1-40)"
db="${E2E_DATABASE:-padcode_e2e_$run_name}"
paddock_keys="${PADDOCK_KEYS:-$HOME/rebuild/home/keys}"
# dev: the API's dev sign-in. cloud: Login with Paddock against scripts/fake-cloud.mjs (Clerk,
# cloud-api's app grant and the console's grant page), whose access token is the local secret.
login="${E2E_LOGIN:-dev}"

free_ports() {
  node -e '
    const net = require("node:net");
    const servers = [0, 1, 2].map(() => net.createServer());
    Promise.all(servers.map((s) => new Promise((ok) => s.listen(0, "127.0.0.1", ok)))).then(() => {
      console.log(servers.map((s) => s.address().port).join(" "));
      servers.forEach((s) => s.close());
    });
  '
}

wait_until() {
  for _ in $(seq 1 120); do
    if "$@" >/dev/null 2>&1; then return 0; fi
    sleep 1
  done
  echo "timed out waiting for: $*" >&2
  return 1
}

alive() {
  [ -f "$run/$1.pid" ] && kill -0 -- "-$(cat "$run/$1.pid")" 2>/dev/null
}

stop_one() {
  if alive "$1"; then
    kill -- "-$(cat "$run/$1.pid")" 2>/dev/null || true
    for _ in $(seq 1 20); do alive "$1" || break; sleep 0.5; done
    echo "$1 stopped"
  fi
  rm -f "$run/$1.pid"
}

# Each run directory gets its own Paddock project and database, so agents other runs leave behind
# stay out of its lists and its dev user stays bound to that project.
ensure_project() {
  PADDOCK_CREDENTIAL="$(cat "$paddock_keys/local-secret")" node -e '
    const [url, name] = process.argv.slice(1);
    const headers = {
      authorization: `Bearer ${process.env.PADDOCK_CREDENTIAL}`,
      "content-type": "application/json",
    };
    const call = async (path, init) => (await fetch(`${url}/v1${path}`, { headers, ...init })).json();
    (async () => {
      let found;
      for (let cursor = null, first = true; !found && (first || cursor); first = false) {
        const page = await call(`/projects?limit=200${cursor ? `&cursor=${cursor}` : ""}`);
        found = page.data.find((candidate) => candidate.name === name);
        cursor = page.nextCursor;
      }
      const project =
        found ?? (await call("/projects", { method: "POST", body: JSON.stringify({ name }) }));
      if (!project.id) throw new Error(JSON.stringify(project));
      process.stdout.write(project.id);
    })().catch((error) => {
      console.error(error);
      process.exit(1);
    });
  ' "$paddock_url" "rb-e2e-$run_name"
}

start() {
  if [ "$login" != dev ] && [ "$login" != cloud ]; then
    echo "E2E_LOGIN must be dev or cloud" >&2
    exit 1
  fi
  if alive api || alive web || alive cloud; then
    echo "stack already running; run stop first" >&2
    exit 1
  fi
  if [[ ! "$db" =~ ^[a-z_][a-z0-9_]*$ ]]; then
    echo "invalid database name: $db" >&2
    exit 1
  fi
  mkdir -p "$run/secrets"
  chmod 700 "$run/secrets"
  install -m 600 "$paddock_keys/local-secret" "$run/secrets/PADCODE_DEV_PADDOCK_KEY"
  for name in PADCODE_VOICE_KEY_SECRET PADCODE_KEY_SECRET PADCODE_SESSION_SECRET CLERK_OAUTH_CLIENT_SECRET; do
    if [ ! -f "$run/secrets/$name" ]; then
      (umask 077 && openssl rand -hex 32 >"$run/secrets/$name")
    fi
  done
  rm -f "$run/stack.json"
  trap 'echo "start failed; logs in $run" >&2; stop' EXIT

  if ! curl -fs -o /dev/null "$paddock_url/healthz"; then
    PORT="$paddock_port" "$paddock_local" start
    wait_until curl -fs "$paddock_url/healthz"
  fi

  local project
  project="$(ensure_project)"

  docker start "$pg_container" >/dev/null
  wait_until docker exec "$pg_container" pg_isready -U postgres -q
  if [ -z "$(docker exec "$pg_container" psql -U postgres -tAc "SELECT 1 FROM pg_database WHERE datname = '$db'")" ]; then
    docker exec "$pg_container" psql -U postgres -qc "CREATE DATABASE $db"
  fi

  local api_port web_port cloud_port
  read -r api_port web_port cloud_port < <(free_ports)
  local api_url="http://127.0.0.1:$api_port"
  local web_url="http://127.0.0.1:$web_port"
  local cloud_url="http://127.0.0.1:$cloud_port"
  local login_env=(PADCODE_DEV_LOGIN=1 PADCODE_DEV_PADDOCK_URL="$paddock_url/v1" PADCODE_DEV_PADDOCK_PROJECT="$project")
  if [ "$login" = cloud ]; then
    (
      PORT="$cloud_port" FAKE_CLOUD_CLIENT_ID=padcode-e2e \
        FAKE_CLOUD_CLIENT_SECRET_FILE="$run/secrets/CLERK_OAUTH_CLIENT_SECRET" \
        FAKE_CLOUD_ACCESS_TOKEN_FILE="$run/secrets/PADCODE_DEV_PADDOCK_KEY" \
        FAKE_CLOUD_PROJECT_ID="$project" FAKE_CLOUD_USER_ID=user_e2e FAKE_CLOUD_RETURN_TO="$api_url/auth/paddock/continue" \
        setsid node "$repo/e2e/scripts/fake-cloud.mjs" >"$run/cloud.log" 2>&1 </dev/null &
      echo $! >"$run/cloud.pid"
    )
    wait_until curl -fs "$cloud_url/.well-known/jwks.json"
    login_env=(CLERK_OAUTH_ISSUER="$cloud_url" CLERK_OAUTH_CLIENT_ID=padcode-e2e
      CLOUD_API_URL="$cloud_url/cloud/v1" PADDOCK_CONSOLE_URL="$cloud_url"
      PADDOCK_BASE_URL="$paddock_url/v1")
  fi

  (
    . "$pg_env"
    password="$(PGPASSWORD="$PGPASSWORD" node -e 'process.stdout.write(encodeURIComponent(process.env.PGPASSWORD))')"
    cd "$repo/apps/api"
    DATABASE_URL="postgres://postgres:$password@127.0.0.1:$pg_port/$db" \
      PADCODE_HOST=127.0.0.1 PORT="$api_port" PADCODE_WEB_ORIGINS="$web_url" \
      PADCODE_PUBLIC_URL="$api_url" PADCODE_WEB_URL="$web_url" \
      PADCODE_SECRETS_DIR="$run/secrets" \
      env "${login_env[@]}" setsid node src/main.ts >"$run/api.log" 2>&1 </dev/null &
    echo $! >"$run/api.pid"
  )
  wait_until curl -fs "$api_url/healthz"

  (
    cd "$repo/apps/web"
    HOST=127.0.0.1 PORT="$web_port" VITE_PADCODE_API_URL="$api_url" setsid node_modules/.bin/vp dev --strictPort >"$run/web.log" 2>&1 </dev/null &
    echo $! >"$run/web.pid"
  )
  wait_until curl -fs "$web_url/"

  trap - EXIT
  printf '{"webUrl":"%s","apiUrl":"%s","paddockUrl":"%s"}\n' "$web_url" "$api_url" "$paddock_url" >"$run/stack.json"
  cat "$run/stack.json"
}

stop() {
  stop_one web
  stop_one api
  stop_one cloud
  rm -f "$run/stack.json"
}

status() {
  for name in api web cloud; do
    if alive "$name"; then echo "$name running pid $(cat "$run/$name.pid")"; else echo "$name stopped"; fi
  done
  PORT="$paddock_port" "$paddock_local" status || true
  if [ -f "$run/stack.json" ]; then cat "$run/stack.json"; fi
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
