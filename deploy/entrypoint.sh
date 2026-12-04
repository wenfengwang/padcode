#!/usr/bin/env bash
# Container entrypoint for paddock-code on Cloud Run.
#
# State (see deploy/README.md):
# - statev2.sqlite stays on the container's local disk and is replicated to GCS by Litestream
#   (restored here at boot). SQLite must not live on gcsfuse.
# - secrets/, settings.json and the other small files T3 keeps beside the database are copied
#   from the GCS volume at $PERSIST_DIR at boot and mirrored back every few seconds and at
#   shutdown. They are not symlinked: T3 writes them with rename and link(2), which replace a
#   symlink or fail on gcsfuse.
set -euo pipefail

: "${T3CODE_HOME:=/data/t3}"
: "${PERSIST_DIR:=/data/persist}"
: "${PERSIST_SYNC_SECONDS:=5}"
export T3CODE_HOME
STATE_DIR="$T3CODE_HOME/userdata"
DB="$STATE_DIR/statev2.sqlite"
# Small files and folders under STATE_DIR that survive restarts through the GCS volume.
PERSISTED=(secrets settings.json keybindings.json keybindings-migrations environment-id anonymous-id themes attachments)

mkdir -p "$STATE_DIR"
chmod 700 "$STATE_DIR"

persist_enabled() { [ -d "$PERSIST_DIR" ] && [ -w "$PERSIST_DIR" ]; }

restore_persisted() {
  persist_enabled || { echo "[entrypoint] $PERSIST_DIR not mounted; files will not persist"; return; }
  for item in "${PERSISTED[@]}"; do
    if [ -d "$PERSIST_DIR/$item" ]; then
      mkdir -p "$STATE_DIR/$item"
      rsync -rt "$PERSIST_DIR/$item/" "$STATE_DIR/$item/"
    elif [ -f "$PERSIST_DIR/$item" ]; then
      cp "$PERSIST_DIR/$item" "$STATE_DIR/$item"
    fi
  done
  [ -d "$STATE_DIR/secrets" ] && chmod -R go-rwx "$STATE_DIR/secrets"
  echo "[entrypoint] restored persisted files from $PERSIST_DIR"
}

sync_persisted() {
  persist_enabled || return 0
  for item in "${PERSISTED[@]}"; do
    if [ -d "$STATE_DIR/$item" ]; then
      mkdir -p "$PERSIST_DIR/$item"
      rsync -rt --inplace --whole-file --delete --exclude '*.tmp' \
        "$STATE_DIR/$item/" "$PERSIST_DIR/$item/" || true
    elif [ -f "$STATE_DIR/$item" ]; then
      cmp -s "$STATE_DIR/$item" "$PERSIST_DIR/$item" 2>/dev/null || cp "$STATE_DIR/$item" "$PERSIST_DIR/$item" || true
    fi
  done
}

restore_persisted

if [ -n "${LITESTREAM_REPLICA_URL:-}" ]; then
  echo "[entrypoint] restoring $DB from $LITESTREAM_REPLICA_URL (if a replica exists)"
  litestream restore -config /etc/litestream.yml -if-db-not-exists -if-replica-exists "$DB"
else
  echo "[entrypoint] LITESTREAM_REPLICA_URL is not set; the database will not persist"
fi

( while sleep "$PERSIST_SYNC_SECONDS"; do sync_persisted; done ) &
SYNC_PID=$!

SERVER_CMD="node /app/dist/bin.mjs serve $*"
if [ -n "${LITESTREAM_REPLICA_URL:-}" ]; then
  litestream replicate -config /etc/litestream.yml -exec "$SERVER_CMD" &
else
  $SERVER_CMD &
fi
MAIN_PID=$!

shutdown() {
  echo "[entrypoint] stopping"
  kill -TERM "$MAIN_PID" 2>/dev/null || true
  wait "$MAIN_PID" 2>/dev/null || true
  kill "$SYNC_PID" 2>/dev/null || true
  sync_persisted
  exit 0
}
trap shutdown TERM INT

set +e
wait "$MAIN_PID"
status=$?
kill "$SYNC_PID" 2>/dev/null
sync_persisted
exit "$status"
