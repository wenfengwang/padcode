# #287 milestone 1 acceptance

Playwright drives the unchanged web UI; Paddock-side facts are read through the API with the
server SDK. Run on the build VM (Chromium is installed there), never locally.

```sh
export PADDOCK_API_KEY=... PADDOCK_BASE_URL=https://api.staging.paddockai.dev/v1 PADDOCK_PROJECT=prj_...   # the paired user's project
export PLAYWRIGHT_MODULE=$PWD/node_modules/.pnpm/playwright@1.64.1/node_modules/playwright/index.mjs
export M1_BASE_URL=https://ade.paddockai.dev M1_OUT=/tmp/m1-out
M1_PAIRING_URL='https://ade.paddockai.dev/pair#token=...' node acceptance/m1/m1.mjs   # pairs once, saves state.json
node acceptance/m1/m1.mjs add-workspace connect thread samecheckout recover steer queue question question-stop question-dismiss model worktree pty
M1_RESTART_CMD='...' node acceptance/m1/m1.mjs recover-restart   # restarts the server mid-turn
node acceptance/m1/retry.mjs a                                     # lost socket answer
```

`retry.mjs b` and `c` need a server started with `PADDOCK_FAULT_DROP_SEND_RESPONSES=1` or
`PADDOCK_FAULT_EXIT_AFTER_SEND=<marker file>` (see `packages/provider-paddock/src/sandbox.ts`).
There is no default repository: when the sidebar does not have the repository yet,
`add-workspace` opens "Add workspace" from the empty state, clones `M1_REPO_URL` (default
`https://github.com/octocat/Hello-World.git`) into the user's sandbox through exec, and adds its
folder as the workspace. Results land in `$M1_OUT/results.json`, `retry-*.json`, screenshots and `m1.log`.
