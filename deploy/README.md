# Deploying Padcode (staging)

Padcode is the T3 Code server and its web client in one container, on Cloud Run in the
staging GCP project `paddock-staging-261123`, region `us-west1`. Users reach it at
**https://ade.paddockai.dev** through a global external Application Load Balancer.

There is no production target. Nothing in this directory touches `code.paddockai.dev`, its DNS
record or its Vercel project.

## Files

| File               | What it is                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `../Dockerfile`    | Multi-stage image. The build stage installs the workspace (`pnpm install --frozen-lockfile`, Node 26.13.1, pnpm 12.14.0, build-essential and python3 for node-pty), runs `vp run --filter t3 build` (which builds `apps/web`, bundles `apps/server` with `vp pack` and copies the web build into `apps/server/dist/client`), then stages the runtime-external packages. The runtime stage is `node:26.13.1-bookworm-slim` with git, rsync, tini and Litestream. |
| `../.dockerignore` | Keeps `node_modules`, `.git`, `.repos`, build outputs and mobile native folders out of the context. Every workspace `package.json`, `patches/`, `vendor/` and the `apps/*/deps` tarballs stay in, because the frozen install needs them.                                                                                                                                                                                                                        |
| `stage-runtime.ts` | Writes a `package.json` with the packages the server bundle loads from disk (node-pty, playwright-core, @cursor/sdk, ffi-rs, transcribe-cpp, fff, ...), the same set `scripts/build-cli-archive.ts` stages, with the workspace's overrides and patches. The image installs it with `pnpm install --prod` into `/app/node_modules`.                                                                                                                              |
| `entrypoint.sh`    | Restores state, then runs `litestream replicate -exec "node /app/dist/bin.mjs serve"`.                                                                                                                                                                                                                                                                                                                                                                          |
| `litestream.yml`   | Litestream config for `$T3CODE_HOME/userdata/statev2.sqlite`.                                                                                                                                                                                                                                                                                                                                                                                                   |
| `staging.sh`       | Build, push, deploy to GKE (`gke.sh`); also the old Cloud Run commands until it is deleted.                                                                                                                                                                                                                                                                                                                                                                     |

The image layout is `/app/dist` (the server bundle, `bin.mjs`, and `client/`) and `/app/node_modules`.
The server's working directory is `/workspace`.

## Resources (all in `paddock-staging-261123`)

| Kind                            | Name                                                                                                                                                                                                                                    |
| ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Cloud Run service               | `paddock-code` (us-west1): 1 to 1 instances, CPU always allocated, session affinity, timeout 3600 s, 2 CPU, 2 GiB, port 8080, gen2, ingress `internal-and-cloud-load-balancing`, invoker IAM check disabled (T3's pairing is the login) |
| Image                           | `us-west1-docker.pkg.dev/paddock-staging-261123/paddock/paddock-code:<sha12>[-dirty-<time>]`                                                                                                                                            |
| Service account                 | `paddock-code-run@paddock-staging-261123.iam.gserviceaccount.com`: `secretmanager.secretAccessor` on the secret, `storage.objectAdmin` on the bucket, `logging.logWriter`                                                               |
| Secret                          | `paddock-code-staging-api-key`: the staging Paddock project API key, exposed as `PADDOCK_API_KEY`                                                                                                                                       |
| Bucket                          | `gs://paddock-code-staging-state`: `litestream/` (database replica) and `persist/` (the GCS volume)                                                                                                                                     |
| Static IP                       | `paddock-code-ip` (global IPv4)                                                                                                                                                                                                         |
| Serverless NEG                  | `paddock-code-neg` (us-west1, service `paddock-code`)                                                                                                                                                                                   |
| Backend service                 | `paddock-code-backend` (EXTERNAL_MANAGED)                                                                                                                                                                                               |
| URL maps                        | `paddock-code-urlmap` (to the backend), `paddock-code-http-redirect` (HTTP to HTTPS)                                                                                                                                                    |
| Proxies                         | `paddock-code-https-proxy` (certificate map `paddock-code`), `paddock-code-http-proxy`                                                                                                                                                  |
| Forwarding rules                | `paddock-code-https` (443), `paddock-code-http` (80, redirects)                                                                                                                                                                         |
| Certificate Manager             | DNS authorization `paddock-code-ade`, managed certificate `paddock-code-ade`, map `paddock-code` with entry `ade`                                                                                                                       |
| Cloudflare (zone paddockai.dev) | `A ade.paddockai.dev -> <paddock-code-ip>` and `CNAME _acme-challenge.ade.paddockai.dev -> <...>.authorize.certificatemanager.goog`, both DNS only                                                                                      |

A serverless NEG backend takes no backend timeout. Cloud Run's request timeout (3600 s) bounds each
request and WebSocket; the client reconnects after it.

`deploy/staging.sh setup` creates any of the GCP resources that are missing and prints the two DNS
records to create in Cloudflare. `ADD_SECRET_VERSION=1 deploy/staging.sh setup` also pipes the key
from `~/.config/paddock/staging/credentials` into a new secret version (it is never printed).

## Configuration

Set by `staging.sh` on the service:

| Name                                       | Value                                                                                                                                                               |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PADDOCK_BASE_URL`                         | `https://api.staging.paddockai.dev/v1`                                                                                                                              |
| `PADDOCK_API_KEY`                          | secret `paddock-code-staging-api-key:latest`                                                                                                                        |
| `PADDOCK_HARNESS`                          | `claude-code` (override with the env var of the same name)                                                                                                          |
| `PADDOCK_BOOTSTRAP_REPO`                   | `https://github.com/octocat/Hello-World.git`, a placeholder test repo. Change it with `PADDOCK_BOOTSTRAP_REPO=<git url> deploy/staging.sh cloudrun-deploy <image>`. |
| `T3CODE_HOST` / `T3CODE_PORT`              | `0.0.0.0` / `8080`                                                                                                                                                  |
| `T3CODE_HOME`                              | `/data/t3` (state dir `/data/t3/userdata`)                                                                                                                          |
| `T3CODE_MODE`, `T3CODE_NO_BROWSER`         | `web`, `1`                                                                                                                                                          |
| `T3CODE_AUTO_BOOTSTRAP_PROJECT_FROM_CWD`   | `false`                                                                                                                                                             |
| `T3CODE_TELEMETRY_ENABLED`, `DO_NOT_TRACK` | `false`, `1`: no product analytics or relay traces (the server also has no built-in ingest)                                                                         |
| `LITESTREAM_REPLICA_URL`                   | `gs://paddock-code-staging-state/litestream`                                                                                                                        |
| `PERSIST_DIR`                              | `/data/persist` (the GCS volume)                                                                                                                                    |

## State

T3 keeps its state in `$T3CODE_HOME/userdata` (`apps/server/src/config.ts`, `deriveServerPaths`).
Cloud Run's disk is in memory and is lost on every restart, so:

- **`statev2.sqlite`** (WAL) stays on local disk. At boot the entrypoint runs
  `litestream restore -if-replica-exists`, and `litestream replicate` streams every change to
  `gs://paddock-code-staging-state/litestream`. SQLite must not sit on gcsfuse.
- **`secrets/`** (cookie signing keys and other server secrets), **`settings.json`**,
  `keybindings.json`, `environment-id`, `anonymous-id`, `themes/` and `attachments/` live on the
  Cloud Run GCS volume at `/data/persist` (bucket prefix `persist/`). They are **copied** in at boot
  and mirrored back every 5 s and at shutdown, not symlinked: T3 writes secrets and settings by
  writing a temp file and renaming it (which would replace a symlink with a local file) and creates
  secrets with `link(2)`, which gcsfuse does not support.

Sessions are rows in SQLite and are signed with keys in `secrets/`, so a paired browser stays
signed in across revisions.

Known limit: during a rollout Cloud Run starts the new instance before it stops the old one. For
that short window both run, the new one from the replica as it was at its start. Writes the old
instance takes in that window (for example over a WebSocket that stays open on it) can be lost.
Avoid deploying in the middle of a turn.

## Redeploy

Needs `gcloud` on `PATH`, logged in with access to the staging project, and (for the default
`BUILD_HOST=vm`) the build VM helpers `vmsync.sh` and `vmx.sh`.

The image's default command is now the router (see GKE below); Cloud Run needs a pre-router image.
So `deploy/staging.sh` deploys to GKE and `deploy/staging.sh deploy` refuses. Until Cloud Run is
deleted, `cloudrun-deploy` rolls it back to an image from before the router, and refuses an image
whose entrypoint is not the old `/app/entrypoint.sh`:

```sh
deploy/staging.sh cloudrun-deploy <pre-router image>   # redeploy Cloud Run (also restarts the container)
```

The build runs on `paddock-dev-1` in `~/build/paddock-code` (log: `~/build/logs/paddock-code-docker-build.log`).
The VM's service account can only read storage, so the script pushes with a short-lived access token
from the local gcloud login (`docker login -u oauth2accesstoken`).

## Pairing URL

At every container start the server prints a one-time `/pair#token=...` URL to stdout, which goes
to Cloud Logging. The URL it prints uses the container's own address; replace the origin with
`https://ade.paddockai.dev`. `deploy/staging.sh pairing-url` does that for the current revision:

```sh
deploy/staging.sh pairing-url
```

Or read it in Cloud Logging: resource `cloud_run_revision`, service `paddock-code`, text
`Pairing URL:`. Each token works once. To get a new one, either pair the new device from
Settings, Sharing & access in an already paired browser, or restart the container
(`deploy/staging.sh cloudrun-deploy <current image>`) and read the new URL.

## GKE (replacing Cloud Run)

Padcode is moving to the staging GKE Autopilot cluster `paddock-staging` (us-west1), in its own
namespace `padcode`. One pod runs the router on port 8080, which starts one T3 child process per
logged-in user (at most `PADCODE_MAX_USERS`, 12; the pod requests 2 CPU and 8 GiB, 512 MiB per
user). Each child keeps its SQLite data dir on the pod's `/data` volume, replicated to `gs://padcode-staging-users` with Litestream. A small Postgres database
holds users (database path, lease, encrypted Paddock key) and sessions. The Deployment has one
replica and the `Recreate` strategy, so a rollout does not run two pods on purpose; Kubernetes does
not guarantee that, and the per-user lease in Postgres is what keeps two pods from owning one user.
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
- `gke.sh`: `setup`, `deploy IMAGE`, `check-db`, `status`. `staging.sh gke-setup` and
  `staging.sh gke-deploy IMAGE` call it.

GCP resources (created by `deploy/gke.sh setup`, idempotent):

- Cloud SQL database `padcode` (owned by `padcode`) and user `padcode` on
  `paddock-staging-postgres` (private IP, TLS required). The script creates the user through the
  Cloud SQL Admin API with the password on stdin, and never resets the password of an existing
  user. The URL ends in `sslmode=require&uselibpqcompat=true`: node-postgres reads plain
  `sslmode=require` as verify-full, which fails against the private IP.
- Secret Manager: `padcode-staging-database-url` (the `postgres://` URL), `padcode-staging-key-secret`
  and `padcode-staging-session-secret` (32 random bytes, base64, created once and never rotated by
  the script), and `padcode-staging-clerk-oauth-client-id` / `-client-secret` (created by hand).
- Bucket `gs://padcode-staging-users` (us-west1, uniform access, public access prevention); the
  service account `padcode-staging` has `storage.objectAdmin` on it.
- Global static IP `padcode-gke-ip`.

`setup` also writes the Kubernetes Secret `padcode-secrets` (`DATABASE_URL`, `PADCODE_KEY_SECRET`,
`PADCODE_SESSION_SECRET`, `CLERK_OAUTH_CLIENT_SECRET`) and the ConfigMap from Secret Manager
without printing them, applies everything but the Deployment, and makes `padcode` the owner of its
database. `check-db` runs a throwaway `psql` pod in the namespace against `DATABASE_URL`.

Deploy an image with the router (it serves `/healthz` and reads `PADCODE_SECRETS_DIR`):

```sh
deploy/staging.sh                     # sync to the build VM, docker build, push, deploy to GKE
deploy/staging.sh push                # build and push only; prints the image digest
BUILD_HOST=local deploy/staging.sh    # build with a local docker instead
deploy/gke.sh deploy us-west1-docker.pkg.dev/paddock-staging-261123/paddock/paddock-code:<tag>
curl --resolve ade.paddockai.dev:443:$(gcloud compute addresses describe padcode-gke-ip --global \
  --project paddock-staging-261123 --format='value(address)') https://ade.paddockai.dev/healthz
```

Every deploy restarts the pod, which also picks up a changed ConfigMap or Secret.

DNS cutover: point `A ade.paddockai.dev` in Cloudflare (DNS only, not proxied) at the address of
`padcode-gke-ip`. The certificate is DNS-authorized, so it serves on either load balancer and the
`_acme-challenge` record stays as it is. Once the GKE deployment is verified, the Cloud Run service,
its NEG, backend service, URL maps, proxies, forwarding rules and `paddock-code-ip` can be deleted.
Keep the certificate map `paddock-code`, the certificate `paddock-code-ade` and the DNS
authorization `paddock-code-ade`: the Gateway uses them.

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
