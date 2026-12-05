#!/usr/bin/env bash
# Build Padcode and deploy it to GKE in the STAGING project. See deploy/README.md.
#
#   deploy/staging.sh                 build on the build VM, push, deploy to GKE (deploy/gke.sh deploy)
#   deploy/staging.sh push            build on the build VM and push only; prints the image digest
#   deploy/staging.sh gke-setup       GKE: resources and manifests without the Deployment (deploy/gke.sh setup)
#   deploy/staging.sh gke-deploy IMAGE  GKE: deploy an already pushed image (deploy/gke.sh deploy)
#
# The old Cloud Run service, until it is deleted after the GKE cutover. The image's default
# command is now the router; Cloud Run needs a pre-router image (cloudrun-deploy checks):
#
#   deploy/staging.sh cloudrun-deploy IMAGE  redeploy a pre-router image (tag or @digest) to Cloud Run
#   deploy/staging.sh pairing-url     print the pairing URL of the running Cloud Run revision
#   deploy/staging.sh setup           create or update the Cloud Run GCP resources (idempotent)
#
# Environment overrides:
#   PADDOCK_BOOTSTRAP_REPO  git URL of the test checkout (default: octocat/Hello-World)
#   PADDOCK_HARNESS         harness for the provider instance (default: claude-code)
#   BUILD_HOST              vm (default: builds on paddock-dev-1 through VMSYNC/VMX) or local
#   VMSYNC, VMX             the build VM helpers (default: /home/user/workspace/paddock-code/bin/*)
#
# There is no production target. Nothing here touches code.paddockai.dev or its Vercel project.
set -euo pipefail
# Without this, a failing step inside $(build_and_push ...) does not stop the function.
shopt -s inherit_errexit 2>/dev/null || { echo "staging.sh needs bash >= 4.4" >&2; exit 2; }

PROJECT=paddock-staging-261123
REGION=us-west1
SERVICE=paddock-code
REPOSITORY="$REGION-docker.pkg.dev/$PROJECT/paddock/paddock-code"
SERVICE_ACCOUNT="paddock-code-run@$PROJECT.iam.gserviceaccount.com"
STATE_BUCKET=paddock-code-staging-state
API_KEY_SECRET=paddock-code-staging-api-key
PUBLIC_HOST=ade.paddockai.dev
PADDOCK_BASE_URL=${PADDOCK_BASE_URL:-https://api.staging.paddockai.dev/v1}
PADDOCK_BOOTSTRAP_REPO=${PADDOCK_BOOTSTRAP_REPO:-https://github.com/octocat/Hello-World.git}
PADDOCK_HARNESS=${PADDOCK_HARNESS:-claude-code}
BUILD_HOST=${BUILD_HOST:-vm}
VMSYNC=${VMSYNC:-/home/user/workspace/paddock-code/bin/vmsync.sh}
VMX=${VMX:-/home/user/workspace/paddock-code/bin/vmx.sh}

REPO_ROOT=$(cd "$(dirname "$0")/.." && pwd)
gc() { gcloud --project "$PROJECT" "$@"; }
log() { echo "[staging] $*" >&2; }

image_tag() {
  local sha
  sha=$(git -C "$REPO_ROOT" rev-parse --short=12 HEAD)
  if [ -n "$(git -C "$REPO_ROOT" status --porcelain)" ]; then
    echo "$sha-dirty-$(date -u +%Y%m%d%H%M%S)"
  else
    echo "$sha"
  fi
}

# Builds the image, pushes it, and prints the pushed reference with its digest.
build_and_push() {
  local tag=$1 ref="$REPOSITORY:$1" output digest
  case "$BUILD_HOST" in
    vm)
      log "syncing the tree to the build VM"
      "$VMSYNC"
      log "building $ref on the build VM"
      # Detached on the VM, so a dropped ssh session does not kill a long build; polled until done.
      "$VMX" "mkdir -p ~/build/logs; rm -f ~/build/logs/paddock-code-docker-build.exit; nohup bash -c \"docker build --progress=plain -t '$ref' . > ~/build/logs/paddock-code-docker-build.log 2>&1; echo \\\$? > ~/build/logs/paddock-code-docker-build.exit\" >/dev/null 2>&1 &"
      until "$VMX" "test -f ~/build/logs/paddock-code-docker-build.exit" 2>/dev/null; do sleep 20; done
      "$VMX" "test \$(cat ~/build/logs/paddock-code-docker-build.exit) = 0 || { tail -80 ~/build/logs/paddock-code-docker-build.log; exit 1; }"
      # The VM's service account has read-only storage scope, so push with a short-lived
      # token from this machine's gcloud login.
      gcloud auth print-access-token |
        "$VMX" "docker login -u oauth2accesstoken --password-stdin https://$REGION-docker.pkg.dev >/dev/null 2>&1"
      output=$("$VMX" "docker push '$ref' 2>&1; s=\$?; docker logout https://$REGION-docker.pkg.dev >/dev/null 2>&1; exit \$s") ||
        { printf '%s\n' "$output" | tail -20 >&2; log "push of $ref failed; not deploying"; exit 1; }
      ;;
    local)
      gcloud auth configure-docker "$REGION-docker.pkg.dev" --quiet >/dev/null
      docker build -t "$ref" "$REPO_ROOT"
      output=$(docker push "$ref" 2>&1) ||
        { printf '%s\n' "$output" | tail -20 >&2; log "push of $ref failed; not deploying"; exit 1; }
      ;;
    *) log "BUILD_HOST must be vm or local"; exit 2 ;;
  esac
  # The digest comes from this push's own "<tag>: digest: sha256:... size: N" line. The local
  # image's RepoDigests can name an earlier push of the same content under another tag.
  digest=$(printf '%s\n' "$output" | tr -d '\r' | sed -nE "s/^$tag: digest: (sha256:[0-9a-f]{64}) .*/\\1/p" | tail -1)
  [ -n "$digest" ] || { log "no digest in the push output for $ref; not deploying"; exit 1; }
  echo "$REPOSITORY@$digest"
}

service_yaml() {
  local image=$1
  cat <<EOF
apiVersion: serving.knative.dev/v1
kind: Service
metadata:
  name: $SERVICE
  labels:
    cloud.googleapis.com/location: $REGION
  annotations:
    # Reached only through the load balancer at https://$PUBLIC_HOST.
    run.googleapis.com/ingress: internal-and-cloud-load-balancing
    # T3's own pairing authenticates users; the load balancer has no IAM identity to present.
    run.googleapis.com/invoker-iam-disabled: "true"
spec:
  template:
    metadata:
      annotations:
        # A single writer: SQLite + Litestream, and T3 is a single-environment server.
        autoscaling.knative.dev/minScale: "1"
        autoscaling.knative.dev/maxScale: "1"
        run.googleapis.com/cpu-throttling: "false"
        run.googleapis.com/sessionAffinity: "true"
        run.googleapis.com/execution-environment: gen2
        run.googleapis.com/startup-cpu-boost: "true"
    spec:
      serviceAccountName: $SERVICE_ACCOUNT
      timeoutSeconds: 3600
      containerConcurrency: 1000
      containers:
        - image: $image
          ports:
            - name: http1
              containerPort: 8080
          resources:
            limits:
              cpu: "2"
              memory: 2Gi
          env:
            - name: PADDOCK_BASE_URL
              value: "$PADDOCK_BASE_URL"
            - name: PADDOCK_API_KEY
              valueFrom:
                secretKeyRef:
                  name: $API_KEY_SECRET
                  key: latest
            - name: PADDOCK_HARNESS
              value: "$PADDOCK_HARNESS"
            - name: PADDOCK_BOOTSTRAP_REPO
              value: "$PADDOCK_BOOTSTRAP_REPO"
            - name: T3CODE_HOST
              value: 0.0.0.0
            - name: T3CODE_PORT
              value: "8080"
            - name: T3CODE_HOME
              value: /data/t3
            - name: T3CODE_MODE
              value: web
            - name: T3CODE_NO_BROWSER
              value: "1"
            - name: T3CODE_AUTO_BOOTSTRAP_PROJECT_FROM_CWD
              value: "false"
            - name: T3CODE_TELEMETRY_ENABLED
              value: "false"
            - name: DO_NOT_TRACK
              value: "1"
            - name: LITESTREAM_REPLICA_URL
              value: gs://$STATE_BUCKET/litestream
            - name: PERSIST_DIR
              value: /data/persist
            # Changes on every deploy, so redeploying the same image still starts a new revision.
            - name: DEPLOY_ID
              value: "$(date -u +%Y%m%dT%H%M%SZ)"
          volumeMounts:
            - name: persist
              mountPath: /data/persist
          startupProbe:
            tcpSocket:
              port: 8080
            periodSeconds: 5
            failureThreshold: 48
      volumes:
        - name: persist
          csi:
            driver: gcsfuse.run.googleapis.com
            readOnly: false
            volumeAttributes:
              bucketName: $STATE_BUCKET
              mountOptions: only-dir=persist
EOF
}

# The entrypoint of IMAGE from its config in the registry. The access token goes in a header
# file, not argv.
image_entrypoint() {
  local image=$1 host path ref
  host=${image%%/*}
  path=${image#*/}
  case "$path" in
    *@*) ref=${path#*@} path=${path%@*} ;;
    *:*) ref=${path##*:} path=${path%:*} ;;
    *) ref=latest ;;
  esac
  python3 - "https://$host/v2/$path" "$ref" 3< <(gcloud auth print-access-token) <<'PY'
import json, os, sys, urllib.request
base, ref = sys.argv[1], sys.argv[2]
token = os.fdopen(3).read().strip()
accept = ", ".join([
    "application/vnd.oci.image.index.v1+json",
    "application/vnd.docker.distribution.manifest.list.v2+json",
    "application/vnd.oci.image.manifest.v1+json",
    "application/vnd.docker.distribution.manifest.v2+json",
])
def get(url, accept=None):
    req = urllib.request.Request(url, headers={"Authorization": "Bearer " + token, **({"Accept": accept} if accept else {})})
    with urllib.request.urlopen(req) as r:
        return json.load(r)
m = get(f"{base}/manifests/{ref}", accept)
if "manifests" in m:
    m = get(f"{base}/manifests/{m['manifests'][0]['digest']}", accept)
config = get(f"{base}/blobs/{m['config']['digest']}")["config"]
print(" ".join(config.get("Entrypoint") or []))
PY
}

deploy() {
  local image=$1 file entrypoint
  entrypoint=$(image_entrypoint "$image") || { log "cannot read the entrypoint of $image"; exit 1; }
  case "$entrypoint" in
    */app/entrypoint.sh*) ;;
    *)
      log "$image is not a pre-router image (entrypoint: ${entrypoint:-none}); its default command is"
      log "the router, which needs GKE. Use $0 gke-deploy IMAGE, or pass an image from before the router."
      exit 2
      ;;
  esac
  file=$(mktemp)
  service_yaml "$image" >"$file"
  log "deploying $image"
  gc run services replace "$file" --region "$REGION" --quiet >&2
  rm -f "$file"
}

# The server prints a one-time pairing URL at startup (stdout, so Cloud Logging). Its origin is
# the container's address; rewrite it to the public host.
pairing_url() {
  local revision line
  revision=$(gc run services describe "$SERVICE" --region "$REGION" --format='value(status.latestReadyRevisionName)')
  for _ in $(seq 1 30); do
    line=$(gc logging read \
      "resource.type=cloud_run_revision AND resource.labels.service_name=$SERVICE AND resource.labels.revision_name=$revision AND textPayload:\"Pairing URL:\"" \
      --limit 1 --freshness 1d --format='value(textPayload)' 2>/dev/null || true)
    if [ -n "$line" ]; then
      echo "$line" | sed -E "s#.*Pairing URL: https?://[^/]+#https://$PUBLIC_HOST#"
      return 0
    fi
    sleep 5
  done
  log "no pairing URL in the logs of $revision yet; it is printed once per container start"
  return 1
}

setup() {
  local ip
  log "secret $API_KEY_SECRET"
  gc secrets describe "$API_KEY_SECRET" >/dev/null 2>&1 ||
    gc secrets create "$API_KEY_SECRET" --replication-policy=automatic
  if [ "${ADD_SECRET_VERSION:-0}" = 1 ]; then
    # Pipe the key in; never print it.
    python3 -c 'import json,os,sys; sys.stdout.write(json.load(open(os.path.expanduser("~/.config/paddock/staging/credentials")))["apiKey"])' |
      gc secrets versions add "$API_KEY_SECRET" --data-file=-
  fi
  log "bucket gs://$STATE_BUCKET"
  gc storage buckets describe "gs://$STATE_BUCKET" >/dev/null 2>&1 ||
    gc storage buckets create "gs://$STATE_BUCKET" --location="$REGION" \
      --uniform-bucket-level-access --public-access-prevention
  # The GCS volume mounts only the persist/ prefix (litestream/ holds the database replica).
  gcloud storage ls "gs://$STATE_BUCKET/persist/" >/dev/null 2>&1 ||
    printf '' | gcloud storage cp - "gs://$STATE_BUCKET/persist/.keep"
  log "service account $SERVICE_ACCOUNT"
  gc iam service-accounts describe "$SERVICE_ACCOUNT" >/dev/null 2>&1 ||
    gc iam service-accounts create paddock-code-run --display-name="paddock-code Cloud Run"
  gc secrets add-iam-policy-binding "$API_KEY_SECRET" --member="serviceAccount:$SERVICE_ACCOUNT" \
    --role=roles/secretmanager.secretAccessor --format=none
  gcloud storage buckets add-iam-policy-binding "gs://$STATE_BUCKET" --member="serviceAccount:$SERVICE_ACCOUNT" \
    --role=roles/storage.objectAdmin --format=none
  gc projects add-iam-policy-binding "$PROJECT" --member="serviceAccount:$SERVICE_ACCOUNT" \
    --role=roles/logging.logWriter --condition=None --format=none

  log "load balancer"
  gc compute addresses describe paddock-code-ip --global >/dev/null 2>&1 ||
    gc compute addresses create paddock-code-ip --global --ip-version=IPV4
  gc certificate-manager dns-authorizations describe paddock-code-ade >/dev/null 2>&1 ||
    gc certificate-manager dns-authorizations create paddock-code-ade --domain="$PUBLIC_HOST"
  gc certificate-manager certificates describe paddock-code-ade >/dev/null 2>&1 ||
    gc certificate-manager certificates create paddock-code-ade --domains="$PUBLIC_HOST" \
      --dns-authorizations=paddock-code-ade
  gc certificate-manager maps describe paddock-code >/dev/null 2>&1 ||
    gc certificate-manager maps create paddock-code
  gc certificate-manager maps entries describe ade --map=paddock-code >/dev/null 2>&1 ||
    gc certificate-manager maps entries create ade --map=paddock-code --hostname="$PUBLIC_HOST" \
      --certificates=paddock-code-ade
  gc compute network-endpoint-groups describe paddock-code-neg --region "$REGION" >/dev/null 2>&1 ||
    gc compute network-endpoint-groups create paddock-code-neg --region="$REGION" \
      --network-endpoint-type=serverless --cloud-run-service="$SERVICE"
  if ! gc compute backend-services describe paddock-code-backend --global >/dev/null 2>&1; then
    # Serverless NEG backends take no port name and no timeout; Cloud Run's timeoutSeconds
    # (3600) bounds each request and WebSocket instead.
    gc compute backend-services create paddock-code-backend --global --load-balancing-scheme=EXTERNAL_MANAGED
    gc compute backend-services add-backend paddock-code-backend --global \
      --network-endpoint-group=paddock-code-neg --network-endpoint-group-region="$REGION"
  fi
  gc compute url-maps describe paddock-code-urlmap --global >/dev/null 2>&1 ||
    gc compute url-maps create paddock-code-urlmap --global --default-service=paddock-code-backend
  gc compute target-https-proxies describe paddock-code-https-proxy --global >/dev/null 2>&1 ||
    gc compute target-https-proxies create paddock-code-https-proxy --global \
      --url-map=paddock-code-urlmap --certificate-map=paddock-code
  gc compute forwarding-rules describe paddock-code-https --global >/dev/null 2>&1 ||
    gc compute forwarding-rules create paddock-code-https --global --load-balancing-scheme=EXTERNAL_MANAGED \
      --address=paddock-code-ip --target-https-proxy=paddock-code-https-proxy --ports=443
  if ! gc compute url-maps describe paddock-code-http-redirect --global >/dev/null 2>&1; then
    printf 'name: paddock-code-http-redirect\ndefaultUrlRedirect:\n  httpsRedirect: true\n  redirectResponseCode: MOVED_PERMANENTLY_DEFAULT\n' |
      gc compute url-maps import paddock-code-http-redirect --global --source=/dev/stdin --quiet
  fi
  gc compute target-http-proxies describe paddock-code-http-proxy --global >/dev/null 2>&1 ||
    gc compute target-http-proxies create paddock-code-http-proxy --global --url-map=paddock-code-http-redirect
  gc compute forwarding-rules describe paddock-code-http --global >/dev/null 2>&1 ||
    gc compute forwarding-rules create paddock-code-http --global --load-balancing-scheme=EXTERNAL_MANAGED \
      --address=paddock-code-ip --target-http-proxy=paddock-code-http-proxy --ports=80

  ip=$(gc compute addresses describe paddock-code-ip --global --format='value(address)')
  log "Cloudflare (zone paddockai.dev, DNS only, not proxied):"
  log "  A     $PUBLIC_HOST -> $ip"
  gc certificate-manager dns-authorizations describe paddock-code-ade \
    --format='value(dnsResourceRecord.type,dnsResourceRecord.name,dnsResourceRecord.data)' |
    while read -r type name data; do log "  $type $name -> $data"; done
  gc certificate-manager certificates describe paddock-code-ade --format='value(managed.state)' |
    sed 's/^/[staging] certificate state: /' >&2
}

cmd=${1:-build}
case "$cmd" in
  build)
    image=$(build_and_push "$(image_tag)")
    exec "$REPO_ROOT/deploy/gke.sh" deploy "$image"
    ;;
  push)
    build_and_push "$(image_tag)"
    ;;
  deploy)
    log "Cloud Run is retired: the image's default command is now the router; Cloud Run needs a pre-router image."
    log "Deploy to GKE with: $0 gke-deploy IMAGE (or $0 to build and deploy)."
    log "To roll Cloud Run back to a pre-router image: $0 cloudrun-deploy IMAGE"
    exit 2
    ;;
  cloudrun-deploy)
    [ -n "${2:-}" ] || { log "usage: $0 cloudrun-deploy IMAGE (an image from before the router)"; exit 2; }
    deploy "$2"
    pairing_url
    ;;
  pairing-url) pairing_url ;;
  setup) setup ;;
  gke-setup) exec "$REPO_ROOT/deploy/gke.sh" setup ;;
  gke-deploy) exec "$REPO_ROOT/deploy/gke.sh" deploy "${2:-}" ;;
  *) log "unknown command $cmd"; exit 2 ;;
esac
