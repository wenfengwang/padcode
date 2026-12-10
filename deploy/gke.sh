#!/usr/bin/env bash
# Padcode (apps/api, which also serves the web app) on GKE Autopilot. See deploy/README.md.
#
#   deploy/gke.sh setup             create or update the GCP resources and apply everything but the
#                                   Deployment (idempotent); prints the Gateway's IP
#   deploy/gke.sh deploy IMAGE      write the Secret and ConfigMap, apply all manifests with IMAGE
#                                   (tag or @digest; a tag is resolved to its digest), wait for rollout
#   deploy/gke.sh promote IMAGE     production only: copy a staging image (by digest) into the
#                                   production registry and print it; the digest stays the same
#   deploy/gke.sh check-db          run a throwaway psql pod in the namespace against DATABASE_URL
#   deploy/gke.sh status            the Gateway, its IP and the pod
#
# PADCODE_ENV picks the environment: staging (the default) or production. production runs in
# paddock's production cluster beside paddock (paddock-cloud's GCP_ENV=production), whose
# Terraform creates its GCP resources (database, address, certificate map, DNS); here production
# only checks they exist and creates the generated secrets that are missing. Every production command but status needs
# PADCODE_CONFIRM=production.
#
# Never prints a secret and never passes one as a command-line argument (gcloud logs its
# arguments): values go through stdin, pipes and process substitution only.
# Nothing here touches the paddock namespaces.
set -euo pipefail

log() { echo "[gke] $*" >&2; }
die() { log "$*"; exit 1; }

PADCODE_ENV=${PADCODE_ENV:-staging}
REGION=us-west1
NAMESPACE=padcode
DB_NAME=padcode
DB_USER=padcode
K8S_DIR=$(cd "$(dirname "$0")/k8s" && pwd)
case "$PADCODE_ENV" in
  staging)
    PROJECT=paddock-staging-261123
    CLUSTER=paddock-staging
    SQL_INSTANCE=paddock-staging-postgres
    SECRET_PREFIX=padcode-staging
    ADDRESS=padcode-gke-ip
    CERT_MAP=paddock-code
    CONFIG_ENV="$K8S_DIR/config.env"
    ;;
  production)
    PROJECT=paddock-prod-261123
    CLUSTER=paddock-prod
    SQL_INSTANCE=paddock-production-postgres
    SECRET_PREFIX=padcode-production
    ADDRESS=padcode-production
    CERT_MAP=padcode-production
    CONFIG_ENV="$K8S_DIR/config.production.env"
    if [ "${1:-}" != status ] && [ "${PADCODE_CONFIRM:-}" != production ]; then
      die "production runs beside paddock's production stack and is changed by hand only; confirm with PADCODE_CONFIRM=production"
    fi
    ;;
  *) die "PADCODE_ENV is staging or production, not $PADCODE_ENV" ;;
esac
# The API host and the web host are the ones in the ConfigMap.
API_HOST=$(sed -n 's#^PADCODE_PUBLIC_URL=https://##p' "$CONFIG_ENV" | head -n 1)
WEB_HOST=$(sed -n 's#^PADCODE_WEB_HOST=##p' "$CONFIG_ENV" | head -n 1)
[ -n "$API_HOST" ] || die "$CONFIG_ENV sets no PADCODE_PUBLIC_URL"
[ -n "$WEB_HOST" ] || die "$CONFIG_ENV sets no PADCODE_WEB_HOST"
REPOSITORY="$REGION-docker.pkg.dev/$PROJECT/paddock/paddock-code"
SECRET_DATABASE_URL=$SECRET_PREFIX-database-url
# Settings the API reads as files from PADCODE_SECRETS_DIR, each from the Secret Manager secret
# $SECRET_PREFIX-<name without PADCODE_, in lower case with dashes>. Generated: 32 random bytes, created once.
# Required: set by hand. Optional: in the Secret only when set (GitHub connect, push).
GENERATED_SETTINGS="PADCODE_KEY_SECRET PADCODE_SESSION_SECRET PADCODE_VOICE_KEY_SECRET PADCODE_GITHUB_TOKEN_SECRET"
REQUIRED_SETTINGS="CLERK_OAUTH_CLIENT_ID CLERK_OAUTH_CLIENT_SECRET"
OPTIONAL_SETTINGS="PADCODE_DATABASE_CA GITHUB_OAUTH_CLIENT_ID GITHUB_OAUTH_CLIENT_SECRET APNS_KEY_ID APNS_TEAM_ID APNS_PRIVATE_KEY APNS_BUNDLE_IDS FCM_SERVICE_ACCOUNT_JSON"
secret_name() { printf '%s-%s' "$SECRET_PREFIX" "$(tr 'A-Z_' 'a-z-' <<<"${1#PADCODE_}")"; }
SQLADMIN="https://sqladmin.googleapis.com/v1/projects/$PROJECT/instances/$SQL_INSTANCE"

gc() { gcloud --project "$PROJECT" "$@"; }
k() { kubectl "$@"; }

# The manifests name staging's address, certificate map and hosts; this gives them the
# environment's.
manifest() {
  sed -e "s#networking.gke.io/certmap: paddock-code#networking.gke.io/certmap: $CERT_MAP#" \
    -e "s#value: padcode-gke-ip#value: $ADDRESS#" \
    -e "s#- api\.ade\.paddockai\.dev\$#- $API_HOST#" \
    -e "s#- ade\.paddockai\.dev\$#- $WEB_HOST#" "$K8S_DIR/$1"
}

# A kubeconfig of our own, so the user's current context is neither used nor changed.
kube_auth() {
  KUBE_DIR=$(mktemp -d)
  trap 'rm -rf "$KUBE_DIR"' EXIT
  export KUBECONFIG="$KUBE_DIR/config"
  gc container clusters get-credentials "$CLUSTER" --region "$REGION" >/dev/null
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

# production: paddock-cloud's Terraform (GCP_ENV=production) owns these; only check them.
check_production_gcp() {
  gc sql databases describe "$DB_NAME" --instance="$SQL_INSTANCE" >/dev/null ||
    die "no database $DB_NAME on $SQL_INSTANCE; run make gcp-up GCP_ENV=production in paddock-cloud"
  secret_has_version "$SECRET_DATABASE_URL" || die "secret $SECRET_DATABASE_URL has no value; run make gcp-up GCP_ENV=production"
  gc compute addresses describe "$ADDRESS" --global >/dev/null || die "no static IP $ADDRESS"
  gc certificate-manager maps describe "$CERT_MAP" >/dev/null || die "no certificate map $CERT_MAP"
  local host hosts
  hosts=$(gc certificate-manager maps entries list --map="$CERT_MAP" --format='value(hostname)') ||
    die "cannot list the entries of certificate map $CERT_MAP"
  for host in "$WEB_HOST" "$API_HOST"; do
    grep -qx "$host" <<<"$hosts" || die "certificate map $CERT_MAP has no entry for $host"
  done
  log "database, address and certificate map (both hosts) exist"
}

setup_settings() {
  local name
  for name in $GENERATED_SETTINGS; do random_secret "$(secret_name "$name")"; done
  for name in $REQUIRED_SETTINGS; do
    secret_has_version "$(secret_name "$name")" || die "secret $(secret_name "$name") has no value; set it by hand"
  done
}

setup_gcp() {
  if [ "$PADCODE_ENV" = production ]; then
    check_production_gcp
    setup_settings
    return
  fi
  setup_database
  setup_settings

  log "static IP $ADDRESS"
  gc compute addresses describe "$ADDRESS" --global >/dev/null 2>&1 ||
    gc compute addresses create "$ADDRESS" --global --ip-version=IPV4 >/dev/null

  # The web host keeps the names from before the API (the Cloud Run service was paddock-code).
  setup_certificate paddock-code-ade ade "$WEB_HOST"
  setup_certificate padcode-api-ade api-ade "$API_HOST"
}

# Staging's certificate for a host: a Certificate Manager certificate (and DNS authorization) NAME
# authorized through DNS (a CNAME in Cloudflare), so it is issued and renewed without the load
# balancer, in the map the Gateway names under ENTRY.
setup_certificate() {
  local auth=$1 cert=$1 entry=$2 host=$3
  gc certificate-manager dns-authorizations describe "$auth" >/dev/null 2>&1 ||
    gc certificate-manager dns-authorizations create "$auth" --domain="$host" >/dev/null
  gc certificate-manager certificates describe "$cert" >/dev/null 2>&1 ||
    gc certificate-manager certificates create "$cert" --domains="$host" \
      --dns-authorizations="$auth" >/dev/null
  gc certificate-manager maps describe "$CERT_MAP" >/dev/null 2>&1 ||
    gc certificate-manager maps create "$CERT_MAP" >/dev/null
  gc certificate-manager maps entries describe "$entry" --map="$CERT_MAP" >/dev/null 2>&1 ||
    gc certificate-manager maps entries create "$entry" --map="$CERT_MAP" --hostname="$host" \
      --certificates="$cert" >/dev/null
  log "certificate $cert in map $CERT_MAP: $(gc certificate-manager certificates describe "$cert" --format='value(managed.state)')"
  gc certificate-manager dns-authorizations describe "$auth" \
    --format='value(dnsResourceRecord.type,dnsResourceRecord.name,dnsResourceRecord.data)' |
    while read -r type name data; do log "  Cloudflare (DNS only): $type $name -> $data"; done
}

# The ConfigMap, and the Secret from Secret Manager into kubectl without touching argv, stdout or
# disk: the Secret's YAML is written by shell builtins straight into kubectl's stdin.
secret_data() {
  local value encoded
  value=$(secret_value "$2") || die "cannot read secret $2"
  [ -n "$value" ] || die "secret $2 is empty"
  encoded=$(printf '%s' "$value" | base64 -w0) || die "cannot encode secret $2"
  printf '  %s: %s\n' "$1" "$encoded"
}

secret_manifest() {
  local name names
  names=$(gc secrets list --format='value(name.basename())') || die "cannot list secrets"
  printf 'apiVersion: v1\nkind: Secret\nmetadata:\n  name: padcode-secrets\n  namespace: %s\ntype: Opaque\ndata:\n' "$NAMESPACE"
  secret_data DATABASE_URL "$SECRET_DATABASE_URL"
  for name in $GENERATED_SETTINGS $REQUIRED_SETTINGS; do secret_data "$name" "$(secret_name "$name")"; done
  for name in $OPTIONAL_SETTINGS; do
    if grep -qx "$(secret_name "$name")" <<<"$names" && secret_has_version "$(secret_name "$name")"; then
      secret_data "$name" "$(secret_name "$name")"
      log "optional setting $name included"
    fi
  done
}

apply_config() {
  local manifest
  k -n "$NAMESPACE" create configmap padcode-config --from-env-file="$CONFIG_ENV" \
    --dry-run=client -o yaml | k apply --server-side --force-conflicts -f - >/dev/null
  log "configmap padcode-config"
  manifest=$(secret_manifest)
  printf '%s\n' "$manifest" | k apply --server-side --force-conflicts -f - >/dev/null
  unset manifest
  log "secret padcode-secrets (values not shown)"
}

apply_base() {
  manifest namespace.yaml | k apply -f - >/dev/null
  apply_config
  manifest gateway.yaml | k apply -f - >/dev/null
  k apply -f "$K8S_DIR/networkpolicy.yaml" >/dev/null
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
  if [[ "$image" != "$REPOSITORY"@* ]]; then
    # The production cluster's nodes read only the production registry.
    [ "$PADCODE_ENV" != production ] || die "$image is not in $REPOSITORY; copy it with deploy/gke.sh promote first"
    log "warning: $image is not in $REPOSITORY"
  fi
  apply_base
  manifest deployment.yaml | sed -e "s#PADCODE_IMAGE#$image#" -e "s#DEPLOY_ID#$(date -u +%Y%m%dT%H%M%SZ)#" |
    k apply -f - >/dev/null
  log "deploying $image"
  k -n "$NAMESPACE" rollout status deploy/padcode --timeout=10m
  status
}

# Copies a staging image by digest into the production registry with the same digest.
promote() {
  local src=$1 digest dst
  [ "$PADCODE_ENV" = production ] || die "promote copies into production; set PADCODE_ENV=production"
  [[ "$src" == *@sha256:* ]] || die "promote takes an image by digest (...@sha256:...)"
  digest=${src##*@sha256:}
  dst="$REPOSITORY:sha-${digest:0:12}"
  gcloud auth print-access-token | docker login -u oauth2accesstoken --password-stdin "https://$REGION-docker.pkg.dev" >/dev/null
  docker buildx imagetools create -t "$dst" "$src" >&2
  echo "$REPOSITORY@sha256:$digest"
}

status() {
  local ip
  ip=$(gc compute addresses describe "$ADDRESS" --global --format='value(address)')
  k -n "$NAMESPACE" get gateway padcode
  k -n "$NAMESPACE" get pods -o wide || true
  log "Gateway IP $ADDRESS = $ip; test before DNS cutover with:"
  log "  curl --resolve $API_HOST:443:$ip https://$API_HOST/healthz"
  log "  curl --resolve $WEB_HOST:443:$ip https://$WEB_HOST/"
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
  promote)
    [ -n "${2:-}" ] || die "usage: $0 promote IMAGE@sha256:..."
    promote "$2"
    ;;
  status)
    kube_auth
    status
    ;;
  *) die "usage: $0 setup | deploy IMAGE | promote IMAGE | check-db | status" ;;
esac
