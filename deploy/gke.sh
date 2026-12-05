#!/usr/bin/env bash
# Padcode on the STAGING GKE Autopilot cluster. See deploy/README.md.
#
#   deploy/gke.sh setup           create or update the GCP resources and apply everything but the
#                                 Deployment (idempotent); prints the Gateway's IP
#   deploy/gke.sh deploy IMAGE    write the Secret and ConfigMap, apply all manifests with IMAGE
#                                 (tag or @digest; a tag is resolved to its digest), wait for rollout
#   deploy/gke.sh check-db        run a throwaway psql pod in the namespace against DATABASE_URL
#   deploy/gke.sh status          the Gateway, its IP and the pod
#
# Never prints a secret and never passes one as a command-line argument (gcloud logs its
# arguments): values go through stdin, pipes and process substitution only.
# Nothing here touches code.paddockai.dev, production, or the paddock namespace.
set -euo pipefail

PROJECT=paddock-staging-261123
REGION=us-west1
CLUSTER=paddock-staging
NAMESPACE=padcode
SQL_INSTANCE=paddock-staging-postgres
DB_NAME=padcode
DB_USER=padcode
BUCKET=padcode-staging-users
GSA_NAME=padcode-staging
GSA="$GSA_NAME@$PROJECT.iam.gserviceaccount.com"
ADDRESS=padcode-gke-ip
PUBLIC_HOST=ade.paddockai.dev
REPOSITORY="$REGION-docker.pkg.dev/$PROJECT/paddock/paddock-code"
SECRET_DATABASE_URL=padcode-staging-database-url
SECRET_KEY=padcode-staging-key-secret
SECRET_SESSION=padcode-staging-session-secret
SECRET_CLERK_ID=padcode-staging-clerk-oauth-client-id
SECRET_CLERK_SECRET=padcode-staging-clerk-oauth-client-secret
SQLADMIN="https://sqladmin.googleapis.com/v1/projects/$PROJECT/instances/$SQL_INSTANCE"

K8S_DIR=$(cd "$(dirname "$0")/k8s" && pwd)
gc() { gcloud --project "$PROJECT" "$@"; }
k() { kubectl "$@"; }
log() { echo "[gke] $*" >&2; }
die() { log "$*"; exit 1; }

# A kubeconfig of our own, so the user's current context is neither used nor changed.
kube_auth() {
  KUBE_DIR=$(mktemp -d)
  trap 'rm -rf "$KUBE_DIR"' EXIT
  export KUBECONFIG="$KUBE_DIR/config"
  gc container clusters get-credentials "$CLUSTER" --region "$REGION" >/dev/null
}

retry() {
  local i
  for i in 1 2 3 4 5 6; do
    "$@" && return 0
    [ "$i" = 6 ] || sleep 10
  done
  return 1
}

# Existence checks fail loudly on any gcloud error; only a successful, empty answer means "none".
secret_exists() {
  local names
  names=$(gc secrets list --format='value(name.basename())') || die "cannot list secrets"
  grep -qx "$1" <<<"$names"
}
secret_has_version() {
  local v
  v=$(gc secrets versions list "$1" --filter=state:ENABLED --limit=1 --format='value(name)') ||
    die "cannot list the versions of secret $1"
  [ -n "$v" ]
}
ensure_secret() {
  secret_exists "$1" || gc secrets create "$1" --replication-policy=automatic >/dev/null
}
secret_value() { gc secrets versions access latest --secret="$1"; }

# 32 random bytes, base64, piped straight into a new version. Only when the secret has none:
# rotating these would sign everyone out and make the stored Paddock keys unreadable.
random_secret() {
  ensure_secret "$1"
  if secret_has_version "$1"; then
    log "secret $1 (exists)"
  else
    openssl rand -base64 32 | tr -d '\n' | gc secrets versions add "$1" --data-file=- >/dev/null
    log "secret $1 (created)"
  fi
}

# The Cloud SQL Admin API with the JSON body on stdin and the token in a header file, so neither
# the password nor the token is in argv.
sqladmin() {
  local method=$1 path=$2 op
  op=$(curl -sS --fail-with-body -X "$method" \
    -H @<(printf 'Authorization: Bearer %s\nContent-Type: application/json\n' "$(gcloud auth print-access-token)") \
    --data-binary @- "$SQLADMIN/$path" | python3 -c 'import json,sys; print(json.load(sys.stdin)["name"])') ||
    die "Cloud SQL Admin API $method $path failed"
  gc sql operations wait "$op" --timeout=300 >/dev/null
}

setup_database() {
  local users ip password
  gc sql databases describe "$DB_NAME" --instance="$SQL_INSTANCE" >/dev/null 2>&1 ||
    gc sql databases create "$DB_NAME" --instance="$SQL_INSTANCE" >/dev/null
  log "database $DB_NAME on $SQL_INSTANCE"
  ensure_secret "$SECRET_DATABASE_URL"
  users=$(gc sql users list --instance="$SQL_INSTANCE" --format='value(name)') || die "cannot list SQL users"
  if grep -qx "$DB_USER" <<<"$users"; then
    # Never reset the password of an existing user: the running pod uses it.
    secret_has_version "$SECRET_DATABASE_URL" ||
      die "SQL user $DB_USER exists but $SECRET_DATABASE_URL has no version; set the password by hand"
    log "database user $DB_USER (exists)"
    return
  fi
  ip=$(gc sql instances describe "$SQL_INSTANCE" --format='value(ipAddresses.filter("type:PRIVATE").extract(ipAddress).flatten())')
  [ -n "$ip" ] || die "$SQL_INSTANCE has no private IP"
  password=$(openssl rand -hex 24)
  printf '{"name":"%s","password":"%s"}' "$DB_USER" "$password" | sqladmin POST users
  # node-postgres reads sslmode=require as verify-full, which fails against the Cloud SQL private
  # IP; uselibpqcompat=true gives libpq's meaning (encrypted, not verified). The instance only
  # accepts encrypted connections.
  printf 'postgres://%s:%s@%s:5432/%s?sslmode=require&uselibpqcompat=true' "$DB_USER" "$password" "$ip" "$DB_NAME" |
    gc secrets versions add "$SECRET_DATABASE_URL" --data-file=- >/dev/null
  unset password
  log "database user $DB_USER (created; URL in $SECRET_DATABASE_URL)"
}

setup_gcp() {
  setup_database

  log "bucket gs://$BUCKET"
  gc storage buckets describe "gs://$BUCKET" >/dev/null 2>&1 ||
    gc storage buckets create "gs://$BUCKET" --location="$REGION" \
      --uniform-bucket-level-access --public-access-prevention >/dev/null

  log "service account $GSA"
  gc iam service-accounts describe "$GSA" >/dev/null 2>&1 ||
    gc iam service-accounts create "$GSA_NAME" --display-name="Padcode (GKE staging)" >/dev/null
  # A new service account takes a moment to be visible to IAM.
  retry gc storage buckets add-iam-policy-binding "gs://$BUCKET" --member="serviceAccount:$GSA" \
    --role=roles/storage.objectAdmin --format=none
  retry gc iam service-accounts add-iam-policy-binding "$GSA" --role=roles/iam.workloadIdentityUser \
    --member="serviceAccount:$PROJECT.svc.id.goog[$NAMESPACE/padcode]" --format=none

  random_secret "$SECRET_KEY"
  random_secret "$SECRET_SESSION"
  secret_has_version "$SECRET_CLERK_ID" || die "secret $SECRET_CLERK_ID has no value"
  secret_has_version "$SECRET_CLERK_SECRET" || die "secret $SECRET_CLERK_SECRET has no value"

  log "static IP $ADDRESS"
  gc compute addresses describe "$ADDRESS" --global >/dev/null 2>&1 ||
    gc compute addresses create "$ADDRESS" --global --ip-version=IPV4 >/dev/null
}

# The Secret and ConfigMap, from Secret Manager into kubectl without touching argv, stdout or disk.
apply_config() {
  local client_id database_url key_secret session_secret clerk_secret name
  client_id=$(secret_value "$SECRET_CLERK_ID")
  database_url=$(secret_value "$SECRET_DATABASE_URL")
  key_secret=$(secret_value "$SECRET_KEY")
  session_secret=$(secret_value "$SECRET_SESSION")
  clerk_secret=$(secret_value "$SECRET_CLERK_SECRET")
  for name in client_id database_url key_secret session_secret clerk_secret; do
    [ -n "${!name}" ] || die "the secret for $name is empty"
  done
  k -n "$NAMESPACE" create configmap padcode-config \
    --from-env-file=<(cat "$K8S_DIR/config.env"; printf 'CLERK_OAUTH_CLIENT_ID=%s\n' "$client_id") \
    --dry-run=client -o yaml | k apply --server-side --force-conflicts -f - >/dev/null
  log "configmap padcode-config"
  k -n "$NAMESPACE" create secret generic padcode-secrets \
    --from-file=DATABASE_URL=<(printf '%s' "$database_url") \
    --from-file=PADCODE_KEY_SECRET=<(printf '%s' "$key_secret") \
    --from-file=PADCODE_SESSION_SECRET=<(printf '%s' "$session_secret") \
    --from-file=CLERK_OAUTH_CLIENT_SECRET=<(printf '%s' "$clerk_secret") \
    --dry-run=client -o yaml | k apply --server-side --force-conflicts -f - >/dev/null
  log "secret padcode-secrets (values not shown)"
}

apply_base() {
  k apply -f "$K8S_DIR/namespace.yaml" >/dev/null
  apply_config
  k apply -f "$K8S_DIR/gateway.yaml" -f "$K8S_DIR/networkpolicy.yaml" >/dev/null
  log "service, gateway, routes, policies and network policy applied"
}

# Runs SQL as $DB_USER in a throwaway pod in the namespace (so through the pod network to the
# private IP), with the URL from the Kubernetes Secret. psql is libpq, which does not know
# node-postgres's uselibpqcompat parameter, so it is dropped.
run_psql() {
  local pod=$1 sql=$2 phase=""
  k -n "$NAMESPACE" delete pod "$pod" --ignore-not-found >/dev/null
  k apply -f - >/dev/null <<EOF
apiVersion: v1
kind: Pod
metadata: { name: $pod, namespace: $NAMESPACE }
spec:
  restartPolicy: Never
  automountServiceAccountToken: false
  containers:
    - name: psql
      image: postgres:17-alpine
      command: ["sh", "-c", 'psql "\${DATABASE_URL%&uselibpqcompat=true}" -v ON_ERROR_STOP=1 -qAt -c "\$SQL"']
      env:
        - name: SQL
          value: "$sql"
        - name: DATABASE_URL
          valueFrom: { secretKeyRef: { name: padcode-secrets, key: DATABASE_URL } }
      resources:
        requests: { cpu: 250m, memory: 256Mi }
EOF
  for _ in $(seq 60); do
    phase=$(k -n "$NAMESPACE" get pod "$pod" -o jsonpath='{.status.phase}')
    case "$phase" in Succeeded | Failed) break ;; esac
    sleep 5
  done
  k -n "$NAMESPACE" logs "$pod" >&2 || true
  k -n "$NAMESPACE" delete pod "$pod" --wait=false >/dev/null
  [ "$phase" = Succeeded ] || die "$pod: $phase"
}

# The database is created owned by cloudsqlsuperuser; give it to its user.
own_database() {
  run_psql padcode-db-owner "ALTER DATABASE $DB_NAME OWNER TO $DB_USER"
  log "database $DB_NAME owned by $DB_USER"
}

check_db() {
  run_psql padcode-db-check "SELECT current_user || ' on ' || current_database() || ', ssl=' || ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()"
  log "database reachable"
}

resolve_image() {
  local image=$1 digest
  case "$image" in
    *@sha256:*) echo "$image" ;;
    *)
      digest=$(gc artifacts docker images describe "$image" --format='value(image_summary.digest)') ||
        die "cannot resolve $image"
      [ -n "$digest" ] || die "no digest for $image"
      echo "${image%:*}@$digest"
      ;;
  esac
}

deploy() {
  local image
  image=$(resolve_image "$1")
  [[ "$image" == "$REPOSITORY"@* ]] || log "warning: $image is not in $REPOSITORY"
  apply_base
  sed -e "s#PADCODE_IMAGE#$image#" -e "s#DEPLOY_ID#$(date -u +%Y%m%dT%H%M%SZ)#" "$K8S_DIR/deployment.yaml" |
    k apply -f - >/dev/null
  log "deploying $image"
  k -n "$NAMESPACE" rollout status deploy/padcode --timeout=10m
  status
}

status() {
  local ip
  ip=$(gc compute addresses describe "$ADDRESS" --global --format='value(address)')
  k -n "$NAMESPACE" get gateway padcode
  k -n "$NAMESPACE" get pods -o wide || true
  log "Gateway IP $ADDRESS = $ip; test before DNS cutover with:"
  log "  curl --resolve $PUBLIC_HOST:443:$ip https://$PUBLIC_HOST/healthz"
}

cmd=${1:-}
case "$cmd" in
  setup)
    setup_gcp
    kube_auth
    apply_base
    own_database
    status
    ;;
  deploy)
    [ -n "${2:-}" ] || die "usage: $0 deploy IMAGE"
    kube_auth
    deploy "$2"
    ;;
  check-db)
    kube_auth
    check_db
    ;;
  status)
    kube_auth
    status
    ;;
  *) die "usage: $0 setup | deploy IMAGE | check-db | status" ;;
esac
