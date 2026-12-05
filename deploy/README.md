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
| `staging.sh`       | Build, push, deploy, print the pairing URL; also `setup` for the one-time resources.                                                                                                                                                                                                                                                                                                                                                                            |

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

| Name                                       | Value                                                                                                                                                                           |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PADDOCK_BASE_URL`                         | `https://api.staging.paddockai.dev/v1`                                                                                                                                          |
| `PADDOCK_API_KEY`                          | secret `paddock-code-staging-api-key:latest`                                                                                                                                    |
| `PADDOCK_HARNESS`                          | `claude-code` (override with the env var of the same name)                                                                                                                      |
| `PADDOCK_BOOTSTRAP_REPO`                   | `https://github.com/octocat/Hello-World.git`, a placeholder test repo. Change it with `PADDOCK_BOOTSTRAP_REPO=<git url> deploy/staging.sh deploy <image>` (or on a full build). |
| `T3CODE_HOST` / `T3CODE_PORT`              | `0.0.0.0` / `8080`                                                                                                                                                              |
| `T3CODE_HOME`                              | `/data/t3` (state dir `/data/t3/userdata`)                                                                                                                                      |
| `T3CODE_MODE`, `T3CODE_NO_BROWSER`         | `web`, `1`                                                                                                                                                                      |
| `T3CODE_AUTO_BOOTSTRAP_PROJECT_FROM_CWD`   | `false`                                                                                                                                                                         |
| `T3CODE_TELEMETRY_ENABLED`, `DO_NOT_TRACK` | `false`, `1`: no product analytics or relay traces (the server also has no built-in ingest)                                                                                     |
| `LITESTREAM_REPLICA_URL`                   | `gs://paddock-code-staging-state/litestream`                                                                                                                                    |
| `PERSIST_DIR`                              | `/data/persist` (the GCS volume)                                                                                                                                                |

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

```sh
deploy/staging.sh                     # sync to the build VM, docker build, push, deploy, print the pairing URL
deploy/staging.sh deploy <image>      # redeploy an existing image (also restarts the container)
BUILD_HOST=local deploy/staging.sh    # build with a local docker instead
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
(`deploy/staging.sh deploy <current image>`) and read the new URL.

## Switching `@paddockai/server` from the vendored tarball to npm

Until paddock v0.1.0 is on npm, `packages/provider-paddock` depends on
`file:../../vendor/paddockai/paddockai-server-0.1.0.tgz`. After the release:

1. In `packages/provider-paddock/package.json`, replace the `file:` spec with `"@paddockai/server": "^0.1.0"`.
2. Run `pnpm install` on the build VM to update `pnpm-lock.yaml`.
3. Delete `vendor/paddockai/` (both tarballs), and confirm nothing else references it: `grep -r vendor/paddockai --exclude-dir=node_modules .`.
4. Redeploy. The Dockerfile copies whatever the lockfile needs; nothing in it names the tarball.
