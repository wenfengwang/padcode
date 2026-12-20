# Padcode 0.2 cut-over

Padcode moves from the router deployment (Login with Paddock in front of one T3 server per user, on
`code.paddockai.dev`) to the 0.2 service: `apps/api`, which serves the API on
`api.code.paddockai.dev` and the web app on `code.paddockai.dev` from one deployment
([`deploy/README.md`](../deploy/README.md)). Paddock production moves to 0.2 in the same cut-over.
The Paddock it moves to must be built from the commit in `vendor/paddockai/PIN` or later: Padcode's
clients carry no project (client tokens cover a set of agents or one session), read each agent's
session list and watch and the agent's model catalog with a client token, delete sessions with one
and read a steer from an input's `turnId` and `queuedDuringTurn`, which older Paddock builds do
not serve. Paddock staging must run the same build before Padcode staging is redeployed. The web
app holds one session watch per agent, so the Paddock API must be served over HTTP/2 (HTTP/1.1
allows six connections per host, paddock#560). It also
relies on behaviour older builds lack: a stop takes effect while a follow-up is being delivered,
a metadata-only session update leaves `lastActivityAt` (the sidebar order) alone, terminal input
given before the connection opens is sent at the open, the composer's send carries message
metadata (the context chips), and an exec `cwd` the sandbox printed is used as it is.

Two kinds of state exist before the switch: Paddock's (the owner's agents, their sandboxes and
files, and their sessions) and Padcode's own from the router era (a per-user T3 SQLite with
projects, conversation titles, pins, archive, settled and snooze times, order, tags, PR links,
read state, settings, keybindings, project scripts, voice settings and schedules). 0.2 has no T3
SQLite; it reads a conversation's shared attributes from its Paddock session's `metadata`, and
each person's pins, order, settle and snooze from their own read state in Padcode's database.

The owner names the sessions that stay in use; the agents that hold them carry over with their
sandboxes and files. Every other session in the project is archived at the cut-over
(`metadata.archived = "true"`): conversations deleted in production, leftover text-generation
sessions, the extra sessions a conversation got for each harness it switched to, and the
conversations production shows as archived. 0.2 lists every session of the project, so an
unarchived leftover would show up as an active conversation. Of Padcode's own data, only the title
of each named session's conversation is carried over, into the session's `metadata.title`.
When Padcode itself archives a session it writes the time of archiving (`metadata.archived` = an
ISO time) and shows it as the archive time; `"true"` still reads as archived, with the session's
last activity shown as its archive time, so the cut-over keeps writing `"true"`.
Nothing else is migrated: pins (`pinned`/`pinOrder`), settled and snooze (`snoozedUntil`), order
(`activeOrder`), tags, PR links, read state, user settings, keybindings, project scripts, voice
settings and schedules. There are no other users.

Message history is not converted. Old messages keep the text production sent to the harness:
quotes expanded into `[assistant-quote-N]` markers and an `<assistant_citations>` block,
`Attached file:` lines, context wrappers and `(empty message)`. Padcode shows them as they are and
reads the quotes back into quote links; the API's titles and search read the quotes as their
words. Messages sent from 0.2 carry the written text in `metadata.text`, and Padcode shows that.

Every step below runs only with the owner's go. Staging goes first (hosts `ade.paddockai.dev` and
`api.ade.paddockai.dev`, `PADCODE_ENV=staging`), as a rehearsal of the same steps.

## Before the switch

1. **Name the sessions.** The owner names the sessions that stay in use (agent id and session id
   of each). Every other session of the project is archived in step 3 of the switch; with no
   list, every session is.
2. **Check old sessions in the 0.2 view.** On staging, open sessions created under Paddock 0.1 in
   the new Padcode and check that they render (history, tool calls, subagents, quotes as quote
   links). Old attachments show as their `Attached file:` path, as the history is not converted.
3. **Empty the queues and schedules.** No queued turn may be waiting: production's T3 queues are
   not carried over, and Paddock's `summary.queued` must be 0 on every named session, or the
   queued input is lost or stays queued with nothing to send it. No schedule may be enabled:
   0.2 does not run Padcode's schedules.
4. **Paddock version for the writes.** The cut-over writes `metadata.title` and
   `metadata.archived` on many sessions at once. A metadata-only update must leave the session's
   `lastActivityAt` alone (paddock#559, in every Paddock from the commit in
   `vendor/paddockai/PIN`); on an older Paddock every written session moves to the top of the
   sidebar in write order.
5. **API host: certificate and DNS.**
   - Staging: `deploy/gke.sh setup` creates the DNS authorization and certificate `padcode-api-ade`
     and the map entry `api-ade`, and prints the `_acme-challenge` CNAME to add in Cloudflare; add an
     `A` record `api.ade.paddockai.dev` to the Gateway's address.
   - Production: paddock-cloud's Terraform (`deploy/gcp/padcode.tf`) has one `padcode_host` before the switch. It
     needs a certificate (DNS authorization), a map entry in `padcode-production` and Cloudflare
     records for `api.code.paddockai.dev` as well. `deploy/gke.sh setup` refuses to continue until
     the map has an entry for both hosts.
6. **Clerk and cloud-api.** Padcode signs people in with the Padcode OAuth application of the
   Clerk instance and calls Paddock with each person's Clerk OAuth access token; cloud-api maps
   the application's client id to the app `padcode` (`CLOUD_APPS`; staging already maps
   `padcode=iAKG4X5w1WQpz0bz`). The application must:
   - be a confidential client (`CLERK_OAUTH_CLIENT_ID`/`CLERK_OAUTH_CLIENT_SECRET` on the API)
     with PKCE;
   - allow the scopes `openid profile email offline_access`. Padcode asks for all four;
     `offline_access` makes Clerk issue a refresh token, which the API needs to keep working for
     the person while they are away (background watch, follow-up queue). Without it sign-in fails;
   - list the redirect URI `https://api.code.paddockai.dev/auth/paddock/callback` (staging:
     `https://api.ade.paddockai.dev/auth/paddock/callback`). Keep the old one until the switch is
     done.

   cloud-api's `CLOUD_APP_ALLOWLIST` must list the owner, or the console refuses the grant.
   cloud-api's `CLOUD_APP_RETURN_URLS` must list
   `padcode=https://api.code.paddockai.dev/auth/paddock/continue` (staging:
   `padcode=https://api.ade.paddockai.dev/auth/paddock/continue`; paddock-cloud#316) and be live
   before this API is deployed: Padcode sends that URL as `return_to` on the sign-in grant lookup, and
   cloud-api refuses an unregistered one with 400 `return_to_unregistered`, which fails sign-in.

7. **Secrets.** `deploy/gke.sh setup` generates `voice-key-secret` and `github-token-secret` and
   keeps the existing `key-secret` (it now encrypts the stored Clerk access and refresh tokens),
   `session-secret` and Clerk secrets. Set the optional ones by hand
   if wanted: `github-oauth-client-id`/`-secret` (GitHub connect; the GitHub OAuth app's callback is
   `https://api.code.paddockai.dev/github/connect/callback`), the APNs and FCM settings (push).
   Set `database-ca` by hand too (the Cloud SQL server CA, see
   [`deploy/README.md`](../deploy/README.md)): the API verifies the database server certificate
   and does not start without it.

8. **The image.** The web app is built with `VITE_PADCODE_API_URL`, the API's URL, so production
   needs its own build: `deploy/staging.sh push-production` builds with
   `https://api.code.paddockai.dev` (from `config.production.env`), then `deploy/gke.sh promote`.
9. **Desktop.** The desktop app loads the web app from `t3code://app` (`t3code-dev://app` for dev
   builds) and calls the API cross-origin from there; both origins are in `PADCODE_WEB_ORIGINS` in
   the ConfigMaps, next to the web host, so CORS allows them.
10. **iOS.** The app's callback (`/auth/app/callback`) and the Apple app site association file are on
    the API host now. The app's Associated Domains (`apps/mobile/app.config.ts`, before the switch
    `code.paddockai.dev` and `ade.paddockai.dev`) must list the API hosts. Push now goes from the API
    straight to APNs: the Push Notifications capability must be on for all three iOS App IDs (the
    app, `.widgets` and `.sharing`), and the app build now carries the `aps-environment`
    entitlement. Set `APNS_KEY_ID`, `APNS_TEAM_ID`, `APNS_PRIVATE_KEY` (the `.p8` key) and
    `APNS_BUNDLE_IDS` (comma-separated bundle ids) on the API. Both changes need a new iOS build and a
    TestFlight release before iOS sign-in and push work against 0.2.
11. **Android push.** Set `FCM_SERVICE_ACCOUNT_JSON` (the Firebase service account) on the API, and
    build the app with the project's `google-services.json`.

## The switch

Production commands run with `export PADCODE_ENV=production PADCODE_CONFIRM=production`.

1. **Adopt and grant the project.** Move the owner's existing Padcode project (`app:padcode`) into
   the owner's org and grant it to Padcode for the owner, in one step on cloud-api:
   `cloud-api adopt-project --org <owner's org id> --project <project id> --app padcode --user
   <owner's Clerk user id>` (needs `CLOUD_CLERK_SECRET_KEY`; the owner must be a member of the org
   and must not have granted Padcode a project yet; the app allowlist is not checked here). No
   agent, sandbox or session moves. The grant is what Padcode reads
   at sign-in (`GET /cloud/v1/apps/grant`); without it the owner is sent straight to the console's
   grant page (`/apps/padcode/authorize?return_to=…`), must pick this project there, and the
   console sends them back to `/auth/paddock/continue`, which finishes the sign-in.
2. **Mark the agents.** With an API key of the owner's org (Paddock's agent update), set
   `metadata.app = "padcode"` on every agent that holds a named session: they carry
   `metadata.app = "paddock-code"` before the switch. `app = "padcode"` is how Padcode tells its agents from
   other apps' agents in the project: the 0.2 service lists only those agents, mints client tokens
   only for them, and the API's background work (titles, push, search, follow-up queue wake) skips
   every other agent's sessions entirely. Copy `metadata.machineName` to `metadata.name` where the
   agent has no name.
3. **Archive the rest and write the titles.** With the same key (`PATCH /v1/sessions/{id}`, run on
   the Paddock of before-the-switch step 4):
   - set `metadata.archived = "true"` on every session of the project that is not named;
   - set `metadata.title` on each named session to its conversation's title as production shows
     it, read from the owner's T3 data (replicated in the bucket `padcode-<env>-users`).

   These are the only conversation attributes written. A session without a title gets one from the
   API: the first user message of its main thread, read as written (`metadata.text` when the
   message has it, else its text with quotes read as their words), cut at 50 characters; the API
   never overwrites a title that is set.

4. **Deploy.** `deploy/gke.sh setup`, then `deploy/gke.sh deploy <promoted image>`. This replaces the
   router Deployment `padcode` in the same namespace with the API (same name, new pod spec) and
   points the route for `code.paddockai.dev` at it; the router's per-user T3 servers stop with its
   pod. On start the API applies its migrations, which create its tables in the `padcode` database
   next to the router's.
5. **Bind the owner,** before the owner signs in: insert the row
   `users (user_id, email, project_id)` with the owner's Clerk user id, email and the re-parented
   project's id (`psql` in a throwaway pod in the namespace, as `deploy/gke.sh check-db` runs one).
   Sign-in then accepts only that project for the owner (`project_mismatch` otherwise). The
   owner's Clerk access and refresh tokens are stored, encrypted, at the first sign-in; nothing is
   inserted for them.
6. **Sign in and upgrade the agents.** The owner signs in on `https://code.paddockai.dev`; the
   `padcode` template is ensured in the project then. Upgrade each marked agent in place to it with
   its setup rerun (`POST https://api.code.paddockai.dev/paddock/agents/<id>/upgrade` as the owner;
   setup installs `gh` 2.106.1 and ripgrep 16.0.0). Sandboxes are not recreated; files stay.
7. **Check.** `curl https://api.code.paddockai.dev/healthz` answers 200;
   `https://code.paddockai.dev/` and a deep link (`https://code.paddockai.dev/<any page>`) load the
   web app; exactly the named sessions appear as active conversations, each with its production
   title, and every other session is under Archived; send a message.

## After the switch

- Revoking Padcode's grant in the console (`/apps`), granting it another project, or a refresh
  token Clerk no longer accepts signs the person out of Padcode everywhere at the next Paddock call
  Paddock refuses (a 401 renews the token once through the server SDK's `renew` and then checks
  `GET /cloud/v1/apps/grant`; a 403 checks the grant) or the next token
  refresh: their sessions end, their stored tokens are dropped and the API's background work stops
  for them. Granting the same project again and signing in resumes it; a grant of another project
  shows the project-mismatch page. Clerk rotates refresh tokens: a refresh whose answer is lost
  (process killed mid-request) leaves only the old, now invalid token, and the person signs in
  again.

- Remove the old Clerk redirect URI `https://code.paddockai.dev/auth/paddock/callback`.
- Drop the router's tables in the `padcode` database (`padcode_users`, `padcode_sessions`,
  `padcode_app_codes`); the 0.2 tables have other names.
- Delete the router-era storage once the titles are written and the attachments are confirmed in
  the sandboxes: the bucket `padcode-<env>-users` holds the Litestream replicas of the per-user T3
  data, and old messages name their attachments by sandbox path (`Attached file: …`), so check
  that those files exist in the named sessions' sandboxes before deleting it. Then delete the
  bucket and the service account `padcode-<env>` with its Workload Identity binding; production's
  are in paddock-cloud's Terraform.
- The API's background work (push on turn end and questions, search index, titles, follow-up
  queue wake) follows one Paddock project session watch per user and reads a changed session's log
  after its own cursor. On its first start for a user it reads every session's log once to fill the
  search index and title untitled sessions; expect one burst of reads per user after the switch.
  A session whose log cannot be read for a while (a sandbox waking, 503 `view_building`) is
  retried on its own with backoff (Paddock's `retryAt` or `Retry-After` when it gives one, else
  1 s doubling to 5 min) while the user's other sessions go on.
- Follow-up queues (migration `012_FollowUpQueue`, applied on start like the others): a message
  the user queues waits in the API database with its attachments (up to 32 MiB a message) until the
  API sends it as the next turn; `POST`/`PUT` on `/queue/...` accept bodies up to 48 MiB, so a proxy
  in front of the API must let those through. Nothing to migrate: T3 queues are not carried over.
- A stopped guest link ends within two minutes: guest tokens last 120 seconds and are not renewed
  once the link is stopped (Paddock cannot revoke a client token, paddock#583; the client SDK renews
  a token 60 s before expiry, so 60 s tokens would be re-minted on every call).
