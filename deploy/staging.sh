#!/usr/bin/env bash
# Build Padcode and deploy it to GKE in the STAGING project. See deploy/README.md.
#
#   deploy/staging.sh                 build on the build VM, push, deploy to GKE (deploy/gke.sh deploy)
#   deploy/staging.sh push            build on the build VM and push only; prints the image digest
#   deploy/staging.sh gke-setup       GKE: resources and manifests without the Deployment (deploy/gke.sh setup)
#   deploy/staging.sh gke-deploy IMAGE  GKE: deploy an already pushed image (deploy/gke.sh deploy)
#
# Environment overrides:
#   BUILD_HOST              vm (default: builds on paddock-dev-1 through VMSYNC/VMX) or local
#   VMSYNC, VMX             the build VM helpers (default: /home/user/workspace/paddock-code/bin/*)
#
# Staging only. Production is deploy/gke.sh with PADCODE_ENV=production.
set -euo pipefail
# Without this, a failing step inside $(build_and_push ...) does not stop the function.
shopt -s inherit_errexit 2>/dev/null || { echo "staging.sh needs bash >= 4.4" >&2; exit 2; }

PROJECT=paddock-staging-261123
REGION=us-west1
REPOSITORY="$REGION-docker.pkg.dev/$PROJECT/paddock/paddock-code"
BUILD_HOST=${BUILD_HOST:-vm}
VMSYNC=${VMSYNC:-/home/user/workspace/paddock-code/bin/vmsync.sh}
VMX=${VMX:-/home/user/workspace/paddock-code/bin/vmx.sh}

REPO_ROOT=$(cd "$(dirname "$0")/.." && pwd)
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

cmd=${1:-build}
case "$cmd" in
  build)
    image=$(build_and_push "$(image_tag)")
    exec "$REPO_ROOT/deploy/gke.sh" deploy "$image"
    ;;
  push)
    build_and_push "$(image_tag)"
    ;;
  gke-setup) exec "$REPO_ROOT/deploy/gke.sh" setup ;;
  gke-deploy) exec "$REPO_ROOT/deploy/gke.sh" deploy "${2:-}" ;;
  *) log "unknown command $cmd (build, push, gke-setup, gke-deploy IMAGE)"; exit 2 ;;
esac
