# Jira / Linear server logic (not wired)

Moved here unchanged from the old T3 server `apps/server` when that server was deleted.
The owner asked to keep this code in `apps/api` without wiring it: no route, layer or
migration in `apps/api` uses it, and it does not build or run as is. It is to be rewired
onto `apps/api` later.

It still imports `apps/server` internals that no longer exist (project service, secret
store, source-control drivers, orchestrator, MCP access), so this directory is excluded
from the `apps/api` typecheck, lint, knip and tests, and from the API image. The
integration packages `@t3tools/issue-tracker-jira` and `@t3tools/issue-tracker-linear`
stay as packages; the code here imports them as before.

Layout mirrors `apps/server/src`:

- `issue/`: `IssueService` (list, detail, comments, templates, candidates, create, comment,
  update, set state, react), `IssueTrackerConnections` (list, connect, bind project),
  `IssueTrackerRegistry`, `IssueTrackerHostLive`, `linkedThreads`.
- `persistence/`: `IssueTrackerBindings` repository and SQLite migrations 097, 103, 109.
- `orchestration-v2/ThreadIssueService`: thread ↔ issue links.
- `mcp/toolkits/issues/`: the agent MCP issue tools.

How `apps/server` wired it:

- `server.ts`: `Layer.merge(IssueService.layer, IssueTrackerConnections.layer)` provided with
  `Layer.merge(IssueTrackerRegistry.layer, IssueTrackerBindings.layer)`, plus
  `ThreadIssueService.layer`.
- `ws.ts`: the contracts RPCs `issues.list|detail|comments|templates|candidates|create|comment|update|setState|react`
  went to `IssueService`, `issues.linkedThreads` to `ThreadIssueService`, and
  `issueTrackers.list|connect|bindProject` to `IssueTrackerConnections`.
- `persistence/Migrations.ts`: `[97, "IssueTrackerBindings"]`, `[103, "IssueTrackerAdditionalScopes"]`,
  `[109, "IssueTrackerAccounts"]`.
- `mcp/McpHttpServer.ts`: `toolkitRegistration(IssuesToolkit, IssuesHandlers.layer)` exposed the
  agent MCP issue tools.
- `auth/RpcAuthorization.ts`: the `issues.*` reads used the orchestration-read scope;
  `issueTrackers.connect|bindProject` used settings-write.
- `observability/RpcInstrumentation.ts`: an "issues" span group for those RPCs.
- `environment/ServerEnvironment.ts`: advertised the `issueTrackerAccounts: true` capability the
  clients read.
- `persistence/Errors.ts`: defined `IssueTrackerBindingsRepositoryError`, which
  `persistence/IssueTrackerBindings.ts` imports.
