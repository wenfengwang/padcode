# Deploying Padcode

Padcode is a router (Login with Paddock) in front of one T3 Code server per signed-in user, with
the web client, in one image. Staging runs on GKE in the GCP project `paddock-staging-261123`,
region `us-west1`, and users reach it at **https://ade.paddockai.dev**. Production is the same
manifests in paddock's production cluster (see the end).

Nothing in this directory touches `code.paddockai.dev`, its DNS record or its Vercel project.

## How it runs

Padcode runs on the staging GKE Autopilot cluster `paddock-staging` (us-west1), in its own
namespace `padcode`. One pod runs the router on port 8080, which starts one T3 child process per
logged-in user (at most `PADCODE_MAX_USERS`, 12; the pod requests 2 CPU and 8 GiB, 512 MiB per
user). Each child keeps its SQLite data dir on the pod's `/data` volume, replicated to
`gs://padcode-staging-users` with Litestream. A small Postgres database holds users (database
path, lease, encrypted Paddock key) and sessions. The Deployment has one replica and the `Recreate`
strategy, so a rollout does not run two pods on purpose; Kubernetes does not guarantee that, and
the per-user lease in Postgres is what keeps two pods from owning one user.
The secrets are mounted as files in `/etc/padcode/secrets` (`PADCODE_SECRETS_DIR`), not set in the
environment, so the per-user T3 children do not inherit them.

Files:

- `k8s/namespace.yaml`: the namespace and the Kubernetes service account `padcode`, bound through
  Workload Identity to `padcode-staging@paddock-staging-261123.iam.gserviceaccount.com`.
- `k8s/config.env`: the ConfigMap `padcode-config` (`gke.sh` adds `CLERK_OAUTH_CLIENT_ID`).
- `k8s/deployment.yaml`: the Deployment; `gke.sh deploy` fills in the image digest. Readiness and
  the load balancer health check use `/healthz`; liveness only checks that port 8080 accepts
  connections. A 180 s grace period lets the router sync every user to GCS on SIGTERM. `/data` is
  a 20 GiB generic ephemeral volume (a balanced PD created and deleted with the pod), because
  Autopilot caps a pod's ephemeral storage at 10 GiB. The container runs as root with the default
  capabilities: the router runs each user's T3 server under its own uid (20000+). The secret files
  are mode 0400; the router refuses to start if they are readable by group or others.
- `k8s/networkpolicy.yaml`: ingress only to port 8080; egress to DNS and to anything outside the
  cluster's pod range, so no other pod in the cluster (the `paddock` namespace included).
- `k8s/gateway.yaml`: the Service, the Gateway (`gke-l7-global-external-managed`, static IP
  `padcode-gke-ip`, certificate map `paddock-code`), the HTTPS route for `ade.paddockai.dev`, an
  HTTP to HTTPS redirect, a 3600 s backend timeout for WebSockets, and the health check.
- `gke.sh`: `setup`, `deploy IMAGE`, `check-db`, `status` (and `promote` for production).
  `staging.sh gke-setup` and `staging.sh gke-deploy IMAGE` call it.
- `staging.sh`: builds the image on the build VM (or locally), pushes it and runs `gke.sh deploy`.
- `../Dockerfile`, `stage-runtime.ts`: the image. `stage-runtime.ts` writes a `package.json` with
  the packages the server bundle loads from disk, which the image installs into `/app/node_modules`.
- `entrypoint.sh`, `litestream.yml`: the single-server entrypoint, still copied into the image for
  `--command /app/entrypoint.sh`; GKE does not use it (the router runs Litestream per user).

GCP resources (created by `deploy/gke.sh setup`, idempotent):

- Cloud SQL database `padcode` (owned by `padcode`) and user `padcode` on
  `paddock-staging-postgres` (private IP, TLS required). The script creates the user through the
  Cloud SQL Admin API with the password on stdin, and never resets the password of an existing
  user. The URL ends in `sslmode=require&uselibpqcompat=true`: node-postgres reads plain
  `sslmode=require` as verify-full, which fails against the private IP.
- Secret Manager: `padcode-staging-database-url` (the `postgres://` URL),
  `padcode-staging-key-secret` and `padcode-staging-session-secret` (32 random bytes, base64,
  created once and never rotated by the script), and `padcode-staging-clerk-oauth-client-id` /
  `-client-secret` (created by hand).
- Bucket `gs://padcode-staging-users` (us-west1, uniform access, public access prevention); the
  service account `padcode-staging` has `storage.objectAdmin` on it.
- Global static IP `padcode-gke-ip`.
- Certificate Manager: DNS authorization `paddock-code-ade` and managed certificate
  `paddock-code-ade` for `ade.paddockai.dev`, and certificate map `paddock-code` with entry `ade`
  (the Gateway's `networking.gke.io/certmap`). `setup` prints the DNS authorization's CNAME and
  the certificate's state.

`setup` also writes the Kubernetes Secret `padcode-secrets` (`DATABASE_URL`, `PADCODE_KEY_SECRET`,
`PADCODE_SESSION_SECRET`, `CLERK_OAUTH_CLIENT_SECRET`) and the ConfigMap from Secret Manager
without printing them, applies everything but the Deployment, and makes `padcode` the owner of its
database. `check-db` runs a throwaway `psql` pod in the namespace against `DATABASE_URL`.

## Deploy

Needs `gcloud` on `PATH`, logged in with access to the staging project, and (for the default
`BUILD_HOST=vm`) the build VM helper `vmx.sh`.

```sh
deploy/staging.sh                     # sync to the build VM, docker build, push, deploy to GKE
deploy/staging.sh push                # build and push only; prints the image digest
BUILD_HOST=local deploy/staging.sh    # build with a local docker instead
deploy/gke.sh deploy us-west1-docker.pkg.dev/paddock-staging-261123/paddock/paddock-code:<tag>
curl https://ade.paddockai.dev/healthz
```

With `BUILD_HOST=vm` the image is built from the committed `HEAD`: the script refuses a tree with
uncommitted changes or a `HEAD` that is not on `origin`, and builds on `paddock-dev-1` in a clean
detached worktree of that commit (`~/build/padcode-<sha>`, from the clone in `~/build/paddock-code`,
removed after the build; log: `~/build/logs/paddock-code-docker-build.log`). The VM's service
account can only read storage, so the script pushes with a short-lived access token from the
local gcloud login. `BUILD_HOST=local` builds the local tree as it is, so it needs a full
(not sparse) checkout.

Every deploy restarts the pod, which also picks up a changed ConfigMap or Secret.

## Public address

`ade.paddockai.dev` is a Cloudflare `A` record (zone `paddockai.dev`, DNS only, not proxied) to
`padcode-gke-ip`, `34.144.209.93`, the GKE Gateway's address. The certificate `paddock-code-ade`
in certificate map `paddock-code` is DNS-authorized (DNS authorization `paddock-code-ade`, record
`CNAME _acme-challenge.ade.paddockai.dev -> <...>.authorize.certificatemanager.goog` in
Cloudflare), so it renews without the load balancer's help. Keep the map, the certificate and the
DNS authorization: the Gateway uses them.

Before the router, Padcode ran as one Cloud Run service (`paddock-code`) behind its own load
balancer; those are deleted. The bucket `gs://paddock-code-staging-state` (that server's
Litestream replica and files) and the secret `paddock-code-staging-api-key` are kept for now and
can be deleted when the old data is no longer needed.

## Switching `@paddockai/server` from the vendored tarball to npm

Until paddock v0.1.0 is on npm, `packages/provider-paddock` depends on
`file:../../vendor/paddockai/paddockai-server-0.1.0.tgz`. After the release:

1. In `packages/provider-paddock/package.json`, replace the `file:` spec with `"@paddockai/server": "^0.1.0"`.
2. Run `pnpm install` on the build VM to update `pnpm-lock.yaml`.
3. Delete `vendor/paddockai/` (both tarballs), and confirm nothing else references it: `grep -r vendor/paddockai --exclude-dir=node_modules .`.
4. Redeploy. The Dockerfile copies whatever the lockfile needs; nothing in it names the tarball.

## Production (GKE)

`PADCODE_ENV=production deploy/gke.sh …` deploys the same manifests to paddock's production
cluster `paddock-prod` (project `paddock-prod-261123`), namespace `padcode`, beside paddock 0.1
(paddock-cloud's `GCP_ENV=production`, namespace `paddock-prod`). Every production command but
`status` also needs `PADCODE_CONFIRM=production`.

|                          | staging                          | production                                                                                                     |
| ------------------------ | -------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| Config                   | `k8s/config.env`                 | `k8s/config.production.env` (`code1.paddockai.dev`, `api1.paddockai.dev`, Clerk `https://clerk.paddockai.dev`) |
| Cloud SQL                | `paddock-staging-postgres`       | `paddock-production-postgres`                                                                                  |
| Bucket                   | `padcode-staging-users`          | `padcode-production-users`                                                                                     |
| Service account          | `padcode-staging@`               | `padcode-production@`                                                                                          |
| Address, certificate map | `padcode-gke-ip`, `paddock-code` | `padcode-production`, `padcode-production`                                                                     |
| Secrets                  | `padcode-staging-*`              | `padcode-production-*`                                                                                         |
| GCP resources created by | `gke.sh setup`                   | paddock-cloud's Terraform (`deploy/gcp/padcode.tf`); `gke.sh setup` only checks them                           |

`gke.sh` rewrites the service account, address, certificate map and host in the manifests for the
environment; the public host comes from `PADCODE_PUBLIC_URL` in the config file, so dropping the
"1" after the switch is an edit there (and in paddock-cloud's `production.tfvars`).

The production nodes read only the production registry, so a staging image is copied first (same
digest):

```sh
export PADCODE_ENV=production PADCODE_CONFIRM=production
IMG=$(deploy/gke.sh promote us-west1-docker.pkg.dev/paddock-staging-261123/paddock/paddock-code@sha256:<digest>)
deploy/gke.sh setup      # needs padcode-production-clerk-oauth-client-id and -secret set by hand
deploy/gke.sh deploy "$IMG"
deploy/gke.sh check-db
```
