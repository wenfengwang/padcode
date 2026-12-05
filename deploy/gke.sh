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
# Never prints a secret: they go from Secret Manager straight into kubectl.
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

K8S_DIR=$(cd "$(dirname "$0")/k8s" && pwd)
gc() { gcloud --project "$PROJECT" "$@"; }
k() { kubectl --context "$KUBE_CONTEXT" "$@"; }
log() { echo "[gke] $*" >&2; }
die() { log "$*"; exit 1; }

kube_auth() {
  KUBE_CONTEXT="gke_${PROJECT}_${REGION}_${CLUSTER}"
  gc container clusters get-credentials "$CLUSTER" --region "$REGION" >/dev/null 2>&1
}

retry() {
  local i
  for i in 1 2 3 4 5 6; do
    "$@" && return 0
    [ "$i" = 6 ] || sleep 10
  done
  return 1
}

has_secret_version() { gc secrets versions access latest --secret="$1" >/dev/null 2>&1; }
ensure_secret() {
  gc secrets describe "$1" >/dev/null 2>&1 || gc secrets create "$1" --replication-policy=automatic >/dev/null
}
# 32 random bytes, base64, piped straight into a new version. Only when the secret has none:
# rotating these would sign everyone out and make the stored Paddock keys unreadable.
random_secret() {
  ensure_secret "$1"
  if has_secret_version "$1"; then
    log "secret $1 (exists)"
  else
    openssl rand -base64 32 | tr -d '\n' | gc secrets versions add "$1" --data-file=- >/dev/null
    log "secret $1 (created)"
  fi
}

setup_database() {
  local ip password
  gc sql databases describe "$DB_NAME" --instance="$SQL_INSTANCE" >/dev/null 2>&1 ||
    gc sql databases create "$DB_NAME" --instance="$SQL_INSTANCE" >/dev/null
  log "database $DB_NAME on $SQL_INSTANCE"
  ensure_secret "$SECRET_DATABASE_URL"
  if gc sql users list --instance="$SQL_INSTANCE" --format='value(name)' | grep -qx "$DB_USER" &&
    has_secret_version "$SECRET_DATABASE_URL"; then
    log "database user $DB_USER (exists)"
    return
  fi
  # A new password whenever the user or the URL is missing, so the two always match.
  ip=$(gc sql instances describe "$SQL_INSTANCE" --format='value(ipAddresses.filter("type:PRIVATE").extract(ipAddress).flatten())')
  [ -n "$ip" ] || die "$SQL_INSTANCE has no private IP"
  password=$(openssl rand -hex 24)
  if gc sql users list --instance="$SQL_INSTANCE" --format='value(name)' | grep -qx "$DB_USER"; then
    gc sql users set-password "$DB_USER" --instance="$SQL_INSTANCE" --password="$password" >/dev/null
  else
    gc sql users create "$DB_USER" --instance="$SQL_INSTANCE" --password="$password" >/dev/null
  fi
  printf 'postgres://%s:%s@%s:5432/%s?sslmode=require' "$DB_USER" "$password" "$ip" "$DB_NAME" |
    gc secrets versions add "$SECRET_DATABASE_URL" --data-file=- >/dev/null
  unset password
  log "database user $DB_USER (password set; URL in $SECRET_DATABASE_URL)"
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
  retry gcloud storage buckets add-iam-policy-binding "gs://$BUCKET" --member="serviceAccount:$GSA" \
    --role=roles/storage.objectAdmin --format=none
  retry gc iam service-accounts add-iam-policy-binding "$GSA" --role=roles/iam.workloadIdentityUser \
    --member="serviceAccount:$PROJECT.svc.id.goog[$NAMESPACE/padcode]" --format=none

  random_secret "$SECRET_KEY"
  random_secret "$SECRET_SESSION"
  has_secret_version "$SECRET_CLERK_ID" || die "secret $SECRET_CLERK_ID has no value"
  has_secret_version "$SECRET_CLERK_SECRET" || die "secret $SECRET_CLERK_SECRET has no value"

  log "static IP $ADDRESS"
  gc compute addresses describe "$ADDRESS" --global >/dev/null 2>&1 ||
    gc compute addresses create "$ADDRESS" --global --ip-version=IPV4 >/dev/null
}

secret_value() { gc secrets versions access latest --secret="$1"; }

# The Secret and ConfigMap, from Secret Manager into kubectl without touching stdout or disk.
apply_config() {
  local client_id
  client_id=$(secret_value "$SECRET_CLERK_ID")
  k -n "$NAMESPACE" create configmap padcode-config \
    --from-env-file=<(cat "$K8S_DIR/config.env"; echo "CLERK_OAUTH_CLIENT_ID=$client_id") \
    --dry-run=client -o yaml | k apply -f - >/dev/null
  log "configmap padcode-config"
  k -n "$NAMESPACE" create secret generic padcode-secrets \
    --from-file=DATABASE_URL=<(secret_value "$SECRET_DATABASE_URL") \
    --from-file=PADCODE_KEY_SECRET=<(secret_value "$SECRET_KEY") \
    --from-file=PADCODE_SESSION_SECRET=<(secret_value "$SECRET_SESSION") \
    --from-file=CLERK_OAUTH_CLIENT_SECRET=<(secret_value "$SECRET_CLERK_SECRET") \
    --dry-run=client -o yaml | k apply -f - >/dev/null
  log "secret padcode-secrets (values not shown)"
}

apply_base() {
  k apply -f "$K8S_DIR/namespace.yaml" >/dev/null
  apply_config
  k apply -f "$K8S_DIR/gateway.yaml" >/dev/null
  log "service, gateway, routes and policies applied"
}

resolve_image() {
  local image=$1 digest
  case "$image" in
    *@sha256:*) echo "$image" ;;
    *)
      digest=$(gc artifacts docker images describe "$image" --format='value(image_summary.digest)') ||
        die "cannot resolve $image"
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
  k -n "$NAMESPACE" get pods -o wide 2>/dev/null || true
  log "Gateway IP $ADDRESS = $ip; test before DNS cutover with:"
  log "  curl --resolve $PUBLIC_HOST:443:$ip https://$PUBLIC_HOST/healthz"
}

# Connects from a pod in the namespace to the Cloud SQL private IP with the URL from the Secret,
# and makes the padcode user own its database (it is created owned by cloudsqlsuperuser).
check_db() {
  local pod=padcode-db-check
  k -n "$NAMESPACE" delete pod "$pod" --ignore-not-found >/dev/null
  k -n "$NAMESPACE" apply -f - >/dev/null <<EOF
apiVersion: v1
kind: Pod
metadata: { name: $pod, namespace: $NAMESPACE }
spec:
  restartPolicy: Never
  containers:
    - name: psql
      image: postgres:17-alpine
      command: ["sh", "-c"]
      args:
        - >-
          psql "\$DATABASE_URL" -v ON_ERROR_STOP=1 -qAtc
          "ALTER DATABASE $DB_NAME OWNER TO $DB_USER;
          SELECT current_user || ' on ' || current_database() || ', ssl=' || ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid();"
      env:
        - name: DATABASE_URL
          valueFrom: { secretKeyRef: { name: padcode-secrets, key: DATABASE_URL } }
      resources:
        requests: { cpu: 250m, memory: 256Mi }
EOF
  if k -n "$NAMESPACE" wait pod/"$pod" --for=jsonpath='{.status.phase}'=Succeeded --timeout=5m >/dev/null; then
    log "database reachable: $(k -n "$NAMESPACE" logs "$pod")"
    k -n "$NAMESPACE" delete pod "$pod" >/dev/null
  else
    k -n "$NAMESPACE" logs "$pod" >&2 || true
    k -n "$NAMESPACE" delete pod "$pod" >/dev/null
    die "the database check failed"
  fi
}

cmd=${1:-}
case "$cmd" in
  setup)
    setup_gcp
    kube_auth
    apply_base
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
