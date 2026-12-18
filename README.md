# Padcode

Padcode is a web workspace for coding agents. You chat with an agent in a thread, watch its
commands and file edits as they happen, and review the result in a file view, a diff view and a
terminal. The agents do not run on the machine that serves the app: each one runs in a
[Paddock](https://github.com/wenfengwang/paddock) sandbox, and the app talks to Paddock over its API.

The staging deployment is at https://ade.paddockai.dev.

## What works

Checked end to end against staging Paddock with the Claude Code harness (see
[acceptance/m1](./acceptance/m1/README.md)):

- One Paddock sandbox per user. A new user starts with no workspace and adds one by its path in
  the sandbox (a missing folder is created); the server creates the user's Paddock agent the first
  time it is needed.
- Threads: send a message, stream text and tool events, follow up, stop, and reload the history.
  Each thread is one Paddock session.
- Steering a running turn, queued messages, questions from the agent, and switching models between
  turns. The model list comes from Paddock.
- Paddock's three permission modes (Bypass, Auto, Workspace) in the permission picker.
- Files, diffs, git status and terminals for a workspace read the sandbox through Paddock's files,
  exec and PTY APIs. New threads can work in their own git worktree in the sandbox.
- A send that is retried after a lost response, a dropped browser socket or a server restart gives
  one message and one turn. A second browser can pick up a turn that is still running.
- Git push and pull requests from the sandbox, with the GitHub token saved in Settings → Source
  control & issues (github.com). The sandbox only sees a placeholder: Paddock adds the token to the
  sandbox's HTTPS requests to github.com and api.github.com outside it. The agent can use the token
  for anything it allows, so use a fine-grained token limited to the repositories it works on.
  HTTPS remotes only. A checkout cloned before this gets a new agent and workspace, because its old
  agent cannot take Padcode's template; push or copy unfinished work from the old workspace first.

Not working yet: a few UI states listed in the
[issues](https://github.com/wenfengwang/padcode/issues). Pairing a browser still uses a
one-time pairing URL instead of a Paddock login.

## How it connects to Paddock

- `packages/provider-paddock` defines the Paddock provider for clients: its driver kind and
  settings. The server (`apps/api`) calls Paddock through the `@paddockai/server` SDK vendored in
  `vendor/paddockai`.
- Workspace paths that start with `/sandboxes/<agent id>/` are routed to that agent's sandbox for git,
  files and terminals.
- The server needs `PADDOCK_BASE_URL`, `PADDOCK_API_KEY` (a Paddock API key),
  `PADDOCK_PROJECT` (the Paddock project id, `prj_...`, that the server's agents, templates and
  models belong to). The router sets `PADDOCK_PROJECT_ID` to the user's project; it takes
  precedence over `PADDOCK_PROJECT`.
- The model picker offers one Paddock instance per harness: Claude Code (`paddock-claude`), Codex
  (`paddock-codex`) and Pi (`paddock-pi`). A thread keeps the harness of its first turn.
- There is no default repository. A new user starts on an empty page and adds a workspace: a path
  in their sandbox (`/x`, `~/x`, or a bare name under `/home/user/workspace/`), created when it
  does not exist. The server keeps it as `/sandboxes/<agent id>/...`, where the agent is one of
  the user's machines: Paddock agents marked `metadata.app = "paddock-code"`.

T3's projects are called workspaces in the UI, so they are not confused with a Paddock project
(the per-user tenant); internal names keep `project`. Internal names such as the `@t3tools/*` packages, the `t3` CLI and the `T3CODE_*` environment
variables are kept from the upstream source.

## Run and deploy

- Development: [docs/operations/00_development.md](./docs/operations/00_development.md). The
  workspace uses pnpm through Vite+ (`vp`).
- Container: [apps/api/Dockerfile](./apps/api/Dockerfile) builds the API and the web client into one image.
- Staging: [deploy/staging.sh](./deploy/staging.sh) builds the image, pushes it and deploys it to
  the GKE Autopilot cluster `paddock-staging` in `paddock-staging-261123` (namespace `padcode`,
  through [deploy/gke.sh](./deploy/gke.sh)), behind ade.paddockai.dev.
  [deploy/README.md](./deploy/README.md) lists the resources, the configuration, how to deploy and
  the public address.

## Docs

- [docs/](./docs/README.md): the user, operations and internals docs from the upstream source. They
  describe the base app; parts about desktop and mobile apps, releases and the relay do not apply here.
- [deploy/README.md](./deploy/README.md): the staging deployment.
- [acceptance/m1/README.md](./acceptance/m1/README.md): the end-to-end acceptance suite.
- [UPSTREAM.md](./UPSTREAM.md): how this repository relates to the source it was derived from.

## Attribution

Padcode is an unofficial project derived from the
[T3 Code source code](https://github.com/pingdotgg/t3code). It is not affiliated with, endorsed by,
or maintained by T3 Tools, Inc. T3 Code is licensed under the MIT License, and its copyright notice
is kept in [LICENSE](./LICENSE). The MIT License covers the source code only; see
[TRADEMARK.md](./TRADEMARK.md) for T3 Tools, Inc.'s trademark policy.
