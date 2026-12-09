# Padcode 0.2 cut-over

Padcode moves from the router deployment (Login with Paddock in front of one T3 server per user, on
`code.paddockai.dev`) to the 0.2 service: `apps/api`, which serves the API on
`api.code.paddockai.dev` and the web app on `code.paddockai.dev` from one deployment
([`deploy/README.md`](../deploy/README.md)). Paddock production moves to 0.2 in the same cut-over.

Only Paddock-side state carries over: the owner's agents, their sandboxes and files, and their
sessions. Padcode's own data from the router era (per-user T3 SQLite: projects, titles, pins,
archive, tags, read state, settings, keybindings, scheduled tasks) is not migrated. There are no
other users.

Every step below runs only with the owner's go. Staging goes first (hosts `ade.paddockai.dev` and
`api.ade.paddockai.dev`, `PADCODE_ENV=staging`), as a rehearsal of the same steps.

## Before the switch

1. **Check old sessions in the 0.2 view.** On staging, open sessions created under Paddock 0.1 in
   the new Padcode and check that they render fully (history, tool calls, subagents, attachments).
2. **API host: certificate and DNS.**
   - Staging: `deploy/gke.sh setup` creates the DNS authorization and certificate `padcode-api-ade`
     and the map entry `api-ade`, and prints the `_acme-challenge` CNAME to add in Cloudflare; add an
     `A` record `api.ade.paddockai.dev` to the Gateway's address.
   - Production: paddock-cloud's Terraform (`deploy/gcp/padcode.tf`) has one `padcode_host` today. It
     needs a certificate (DNS authorization), a map entry in `padcode-production` and Cloudflare
     records for `api.code.paddockai.dev` as well. `deploy/gke.sh setup` refuses to continue until
     the map has an entry for both hosts.
3. **Clerk.** Add the redirect URI `https://api.code.paddockai.dev/auth/paddock/callback` to the
   Padcode OAuth application (staging: `https://api.ade.paddockai.dev/auth/paddock/callback`). Keep
   the old one until the switch is done.
4. **Secrets.** `deploy/gke.sh setup` generates `voice-key-secret` and `github-token-secret` and
   keeps the existing `key-secret`, `session-secret` and Clerk secrets. Set the optional ones by hand
   if wanted: `github-oauth-client-id`/`-secret` (GitHub connect; the GitHub OAuth app's callback is
   `https://api.code.paddockai.dev/github/connect/callback`), the APNs and FCM settings (push).
5. **The image.** The web app is built with `VITE_PADCODE_API_URL`, the API's URL, so production
   needs its own build: `deploy/staging.sh push-production` builds with
   `https://api.code.paddockai.dev` (from `config.production.env`), then `deploy/gke.sh promote`.
6. **iOS.** The app's callback (`/auth/app/callback`) and the Apple app site association file are on
   the API host now. The app's Associated Domains (`apps/mobile/app.config.ts`, today
   `code.paddockai.dev` and `ade.paddockai.dev`) must list the API hosts, which needs a new app build
   and a TestFlight release before iOS sign-in works against 0.2.

## The switch

1. **Re-parent the project.** Move the owner's existing Padcode project (`app:padcode`) into the
   owner's org as a normal project. No agent, sandbox or session moves.
2. **Bind the owner.** Bind the owner's Padcode user to that project ahead of the first sign-in (the
   `users` row with the project id and the encrypted credential), so the first sign-in does not pick
   or create another project. The binding is immutable.
3. **Mark the agents.** Set `metadata.app = "padcode"` on every existing agent: they carry
   `metadata.app = "paddock-code"` today, and the 0.2 service lists only agents with `app =
   "padcode"`. Copy `metadata.machineName` to `metadata.name` where the agent has no name.
4. **Upgrade the agents.** Upgrade every agent in place to the new `padcode` template (setup installs
   `gh` 2.106.1 and ripgrep 16.0.0), with its setup rerun (`POST /paddock/agents/:id/upgrade` as the
   owner, or Paddock's agent upgrade with `rerunSetup`). Sandboxes are not recreated; files stay.
5. **Deploy.** `PADCODE_ENV=production PADCODE_CONFIRM=production deploy/gke.sh setup`, then
   `deploy/gke.sh deploy <promoted image>`. This replaces the router Deployment `padcode` in the same
   namespace with the API (same name, new pod spec) and points the route for `code.paddockai.dev` at
   it. The router's per-user T3 servers stop with its pod.
6. **Check.** `curl https://api.code.paddockai.dev/healthz` answers 200; `https://code.paddockai.dev/`
   and a deep link (`https://code.paddockai.dev/<any page>`) load the web app; sign in, see the
   agents and their sessions as conversations, send a message.

## After the switch

- Remove the old Clerk redirect URI `https://code.paddockai.dev/auth/paddock/callback`.
- Drop the router's tables in the `padcode` database (`padcode_users`, `padcode_sessions`,
  `padcode_app_codes`, and the router's migrations table); the 0.2 tables have other names.
- Delete the router-era storage when no longer needed: the bucket `padcode-<env>-users` (Litestream
  replicas of the per-user T3 data) and the service account `padcode-<env>` with its Workload
  Identity binding; production's are in paddock-cloud's Terraform.
