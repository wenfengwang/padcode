# Deploying Padcode

Padcode is one service, `apps/api`, in one image that also contains the built web app. One
deployment answers two hosts:

|         | staging                 | production               |
| ------- | ----------------------- | ------------------------ |
| Web app | `ade.paddockai.dev`     | `code.paddockai.dev`     |
| API     | `api.ade.paddockai.dev` | `api.code.paddockai.dev` |

The service picks by the `Host` header: on `PADCODE_WEB_HOST` it serves the web app's files, with
`index.html` for any other page path (the app routes on the client); on every other host it serves
the API at the root. The web app calls the API cross-origin with credentials; the session cookie is
set for `PADCODE_COOKIE_DOMAIN` (the web host's domain, which covers the API host). Apps and the
desktop use bearer app tokens.

Staging runs on GKE in the GCP project `paddock-staging-261123`, region `us-west1`; production in
paddock's production cluster (see the end). The cut-over from the router deployment is in
[`docs/CUTOVER.md`](../docs/CUTOVER.md).

## How it runs

The cluster `paddock-staging` (Autopilot), namespace `padcode`. The Deployment runs two replicas
with a rolling update and a disruption budget of one. The API keeps no state of its own: Padcode's
data is in the Postgres database `padcode`, and the background work (the Paddock event stream
consumer, the GitHub pull request tracker) is fenced by leases in that database, so any number of
replicas can run. The pods run as the image's `node` user with a read-only root filesystem.

Settings come from the environment (the ConfigMap) or, when unset there, from the file of the same
name in `/etc/padcode/secrets` (`PADCODE_SECRETS_DIR`), where the Secret is mounted.

Files:

- `../apps/api/Dockerfile`: the image. It builds the web app with `VITE_PADCODE_API_URL` (a required
  build argument, so an image belongs to one environment), puts it in `/api/web`
  (`PADCODE_WEB_DIR`), and runs `node /api/src/main.ts`.
- `k8s/namespace.yaml`: the namespace and the Kubernetes service account `padcode`.
- `k8s/config.env`, `k8s/config.production.env`: the ConfigMap `padcode-config` (hosts, cookie
  domain, Clerk issuer, Paddock and cloud-api URLs).
- `k8s/deployment.yaml`: the Deployment (`gke.sh deploy` fills in the image digest) and its
  PodDisruptionBudget. Startup and readiness use `/healthz`; liveness only checks that port 8080
  accepts connections.
- `k8s/gateway.yaml`: the Service, the Gateway (`gke-l7-global-external-managed`, static IP
  `padcode-gke-ip`, certificate map `paddock-code`), one HTTPS route for both hosts, an HTTP to
  HTTPS redirect, a 3600 s backend timeout (it bounds each `/events` stream; the client resumes
  it), and the health check.
- `k8s/networkpolicy.yaml`: ingress only to port 8080; egress to DNS and to anything outside the
  cluster's pod range.
- `gke.sh`: `setup`, `deploy IMAGE`, `check-db`, `status`, and `promote` for production.
- `staging.sh`: builds the image on the build VM (or locally), pushes it and runs `gke.sh deploy`.

GCP resources (staging; created by `deploy/gke.sh setup`, idempotent):

- Cloud SQL database `padcode` (owned by `padcode`) and user `padcode` on
  `paddock-staging-postgres` (private IP, TLS required); its URL in the secret
  `padcode-staging-database-url`. The URL ends in `sslmode=require&uselibpqcompat=true`:
  node-postgres reads plain `sslmode=require` as verify-full, which fails against the private IP.
- Secret Manager, one secret per setting, `padcode-staging-<setting without PADCODE_, lower case,
  dashes>`:
  - generated once by `setup` (32 random bytes, never rotated by the script): `key-secret`,
    `session-secret`, `voice-key-secret`, `github-token-secret`;
  - set by hand: `clerk-oauth-client-id`, `clerk-oauth-client-secret`;
  - `database-ca`: the Cloud SQL instance's server CA (PEM, `gcloud sql instances describe
    <instance> --format='value(serverCaCert.cert)'`). The API verifies the server certificate against it
    (not the host name: Cloud SQL certificates name the instance, not its private IP); without it
    Node's default CAs apply and the connection to Cloud SQL fails;
  - optional, set by hand, included only when they have a value: `github-oauth-client-id` and
    `-secret` (GitHub connect), `apns-key-id`, `apns-team-id`, `apns-private-key`,
    `apns-bundle-ids` (iOS push), `fcm-service-account-json` (Android push).
- Global static IP `padcode-gke-ip`.
- Certificate Manager map `paddock-code` with a DNS-authorized certificate per host: entry `ade`
  (certificate and DNS authorization `paddock-code-ade`) for the web host, entry `api-ade`
  (`padcode-api-ade`) for the API host. `setup` prints each DNS authorization's CNAME and each
  certificate's state.

`deploy` writes the ConfigMap and the Secret `padcode-secrets` (from Secret Manager, without
printing a value or putting one in a command line), applies the manifests with the image and waits
for the rollout. `check-db` runs a throwaway `psql` pod in the namespace against `DATABASE_URL`.

## Deploy

Needs `gcloud` on `PATH`, logged in with access to the project, and (for the default
`BUILD_HOST=vm`) the build VM helper `vmx.sh`.

```sh
deploy/staging.sh                     # build on the build VM, push, deploy to GKE
deploy/staging.sh push                # build and push only; prints the image digest
BUILD_HOST=local deploy/staging.sh    # build with a local docker instead
deploy/gke.sh deploy us-west1-docker.pkg.dev/paddock-staging-261123/paddock/paddock-code:<tag>
curl https://api.ade.paddockai.dev/healthz
curl -H 'accept: text/html' https://ade.paddockai.dev/
```

With `BUILD_HOST=vm` the image is built from the committed `HEAD`: the script refuses a tree with
uncommitted changes or a `HEAD` that is not on `origin`, and builds on `paddock-dev-1` in a clean
detached worktree of that commit (log: `~/build/logs/paddock-code-docker-build.log`). The VM's
service account can only read storage, so the script pushes with a short-lived access token from
the local gcloud login.

## Public addresses

Both hosts are Cloudflare `A` records (zone `paddockai.dev`, DNS only, not proxied) to the Gateway's
address, plus the `_acme-challenge` CNAMEs of their DNS authorizations, so the certificates renew
without the load balancer's help.

## Production (GKE)

`PADCODE_ENV=production deploy/gke.sh …` deploys the same manifests to paddock's production
cluster `paddock-prod` (project `paddock-prod-261123`), namespace `padcode`. Every production
command but `status` also needs `PADCODE_CONFIRM=production`.

|                          | staging                          | production                                                                                                                                                                           |
| ------------------------ | -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Config                   | `k8s/config.env`                 | `k8s/config.production.env`                                                                                                                                                          |
| Cloud SQL                | `paddock-staging-postgres`       | `paddock-production-postgres`                                                                                                                                                        |
| Address, certificate map | `padcode-gke-ip`, `paddock-code` | `padcode-production`, `padcode-production`                                                                                                                                           |
| Secrets                  | `padcode-staging-*`              | `padcode-production-*`                                                                                                                                                               |
| GCP resources created by | `gke.sh setup`                   | paddock-cloud's Terraform (`deploy/gcp/padcode.tf`); `gke.sh setup` checks them (including a certificate map entry for each host) and creates the generated secrets that are missing |

`gke.sh` rewrites the address, certificate map and hosts in the manifests for the environment; the
hosts come from `PADCODE_PUBLIC_URL` and `PADCODE_WEB_HOST` in the config file.

The production image is built for the production API and copied into the production registry (the
production nodes read only that one), keeping its digest:

```sh
IMG=$(deploy/staging.sh push-production)
export PADCODE_ENV=production PADCODE_CONFIRM=production
IMG=$(deploy/gke.sh promote "$IMG")
deploy/gke.sh setup
deploy/gke.sh deploy "$IMG"
deploy/gke.sh check-db
```
