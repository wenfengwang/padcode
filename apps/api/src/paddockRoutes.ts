import {
  type AgentSecretInput,
  type CreateModelProviderRequest,
  type MCPServerInput,
  PaddockError,
  type SandboxProvider,
} from "@paddockai/server";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as SqlClient from "effect/sql/SqlClient";

import * as Auth from "./auth.ts";
import { GitPushRequest } from "./contract/git.ts";
import * as GitPush from "./gitPush.ts";
import { ApiError } from "./http.ts";
import * as GitHubAccounts from "./github/accounts.ts";
import {
  call,
  collect,
  notFound,
  ownedAgent,
  PADCODE_APP,
  PADCODE_APP_KEY,
  userPaddock,
} from "./paddock.ts";
import type { SandboxProviderOption } from "./contract/agents.ts";
import { SessionId } from "./contract/readState.ts";
import { ServerInviteRequest } from "./contract/servers.ts";
import * as Servers from "./servers.ts";
import * as ServerInvites from "./serverInvites.ts";
import { ensureTemplate, upgradeScript, withTemplate } from "./template.ts";
import { firstMessage, titleFromMessage } from "./streams/titles.ts";

const MAX_TOKEN_AGENTS = 100;
const noStore = { "cache-control": "no-store" };

const StringMap = Schema.Record(Schema.String, Schema.String);

const json = (body: unknown) => HttpServerResponse.jsonUnsafe(body, { headers: noStore });
const noContent = HttpServerResponse.empty({ status: 204 });

const invalid = (message: string) =>
  new ApiError({ status: 400, code: "invalid_request", message });

const body = <A>(schema: Schema.Decoder<A>, message: string) =>
  HttpServerRequest.schemaBodyJson(schema, { onExcessProperty: "error" }).pipe(
    Effect.mapError(() => invalid(message)),
  );

const pathParam = (name: string) =>
  Effect.flatMap(HttpRouter.params, (params) => {
    const value = params[name];
    return value ? Effect.succeed(value) : Effect.fail(notFound);
  });

const TokenScopeBody = Schema.Union([
  Schema.Struct({ sessionId: SessionId }),
  Schema.Struct({
    agentIds: Schema.Array(Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{1,128}$/))).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(MAX_TOKEN_AGENTS),
    ),
  }),
]);

const mintToken = Effect.gen(function* () {
  const scope = yield* body(TokenScopeBody, "The body must be {sessionId} or {agentIds}");
  return json(yield* Servers.mintToken(yield* Auth.CurrentUser, scope));
});

const listAgents = Effect.gen(function* () {
  return json(yield* Servers.directory(yield* userPaddock));
});

const listMembers = Effect.gen(function* () {
  return json(yield* ServerInvites.members(yield* userPaddock, yield* pathParam("agentId")));
});

const replaceInvite = Effect.gen(function* () {
  return json(yield* ServerInvites.replace(yield* userPaddock, yield* pathParam("agentId")));
});

const revokeInvite = Effect.gen(function* () {
  yield* ServerInvites.revoke(yield* userPaddock, yield* pathParam("agentId"));
  return noContent;
});

const removeMember = Effect.gen(function* () {
  yield* ServerInvites.revoke(
    yield* userPaddock,
    yield* pathParam("agentId"),
    yield* pathParam("userId"),
  );
  return noContent;
});

const openInvite = Effect.fn("openInvite")(function* (action: "preview" | "accept") {
  const { userId } = yield* Auth.CurrentUser;
  const { token } = yield* HttpServerRequest.schemaBodyJson(ServerInviteRequest, {
    onExcessProperty: "error",
  }).pipe(Effect.mapError(() => ServerInvites.invalidInvite));
  return json(yield* ServerInvites.open(userId, token, action));
});

const EXEC_MAX_TIMEOUT_SECONDS = 600;
const EXEC_MAX_ARGS = 256;
const EXEC_MAX_ARG_CHARS = 64 * 1024;

const ExecBody = Schema.Struct({
  command: Schema.Array(Schema.String.check(Schema.isMaxLength(EXEC_MAX_ARG_CHARS))).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(EXEC_MAX_ARGS),
  ),
  cwd: Schema.optionalKey(Schema.NullOr(Schema.String.check(Schema.isMaxLength(4096)))),
  env: Schema.optionalKey(StringMap),
  stdin: Schema.optionalKey(Schema.NullOr(Schema.String.check(Schema.isMaxLength(1024 * 1024)))),
  timeoutSeconds: Schema.optionalKey(
    Schema.NullOr(
      Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: EXEC_MAX_TIMEOUT_SECONDS })),
    ),
  ),
});

/**
 * `POST /paddock/agents/:agentId/exec`: runs a command in one of the user's Padcode agents as the
 * user (the client SDK has no exec, paddock#571). Paddock bounds the output at 1 MiB; a program
 * the sandbox lacks answers 404 `command_not_found`, and 404 `not_found` means the agent is not
 * the user's.
 */
const execInAgent = Effect.gen(function* () {
  const agentId = yield* pathParam("agentId");
  const { command, ...rest } = yield* body(ExecBody, "The body must be an exec request");
  const { owner } = yield* Servers.serverAccess((yield* Auth.CurrentUser).userId, agentId);
  const result = yield* call((signal) =>
    owner.paddock
      .agent(agentId)
      .exec.run({ command: [...command], ...rest }, { signal })
      .catch((error: unknown) => {
        if (PaddockError.is(error) && error.status === 404) return null;
        throw error;
      }),
  );
  if (result === null) {
    return yield* new ApiError({
      status: 404,
      code: "command_not_found",
      message: `${command[0]} is not installed in the agent's sandbox`,
    });
  }
  return json(result);
});

const pushGit = Effect.gen(function* () {
  const agentId = yield* pathParam("agentId");
  const input = yield* body(GitPushRequest, "The body must be a Git push request");
  return HttpServerResponse.stream(yield* GitPush.push(agentId, input), {
    contentType: "application/x-ndjson",
    headers: { ...noStore, "x-accel-buffering": "no" },
  });
});

// Paddock gives a project SSH machine to one agent, the one that names it or still has its
// sandbox there (a lost one too), and keeps it taken while a deleted agent's sandbox remains.
const isExclusive = (provider: SandboxProvider) =>
  provider.scope === "project" && provider.kind === "ssh";

const listSandboxProviders = Effect.gen(function* () {
  const user = yield* userPaddock;
  const providers = yield* collect((signal) => user.project.sandboxProviders.list({ signal }));
  const agents = providers.some(isExclusive)
    ? yield* collect((signal) => user.project.agents.list({ limit: 200 }, { signal }))
    : [];
  const held = new Set(
    agents.flatMap((agent) =>
      agent.projectId === user.projectId ? [agent.sandboxProvider, agent.sandbox.provider] : [],
    ),
  );
  return json({
    data: providers.map((provider): SandboxProviderOption => ({
      id: provider.id,
      name: provider.name,
      kind: provider.kind,
      scope: provider.scope,
      default: provider.default,
      inUse: isExclusive(provider) && (provider.orphans.length > 0 || held.has(provider.id)),
    })),
  });
});

const AgentName = Schema.Struct({ name: Schema.String });

const NewAgent = Schema.Struct({
  ...AgentName.fields,
  sandboxProvider: Schema.optionalKey(
    Schema.String.check(Schema.isMinLength(1), Schema.isTrimmed()),
  ),
});

const agentName = (input: string) => {
  const name = input.trim();
  return name.length === 0 || name.length > 64
    ? Effect.fail(invalid("name must be 1 to 64 characters"))
    : Effect.succeed(name);
};

const createAgent = Effect.gen(function* () {
  const input = yield* body(NewAgent, "The body must be {name, sandboxProvider?}");
  const name = yield* agentName(input.name);
  const { sandboxProvider } = input;
  const user = yield* userPaddock;
  const secrets = yield* GitHubAccounts.agentSecrets(user.userId);
  const agent = yield* withTemplate(user.project, (template, signal) =>
    user.project.agents
      .create(
        {
          template,
          metadata: { [PADCODE_APP_KEY]: PADCODE_APP, name },
          ...(secrets !== undefined ? { secrets } : {}),
          ...(sandboxProvider !== undefined ? { sandboxProvider } : {}),
        },
        { signal },
      )
      .catch((error: unknown) => {
        if (
          sandboxProvider !== undefined &&
          PaddockError.is(error) &&
          error.status === 400 &&
          error.details.field === "sandboxProvider"
        ) {
          throw new ApiError({
            status: 400,
            code: "sandbox_provider_unavailable",
            message: "The sandbox provider is not available in your Paddock project",
          });
        }
        throw error;
      }),
  );
  yield* Servers.created(user, agent);
  return json(agent);
});

const renameAgent = Effect.gen(function* () {
  const agentId = yield* pathParam("agentId");
  const name = yield* agentName((yield* body(AgentName, "name must be a string")).name);
  const user = yield* userPaddock;
  yield* ownedAgent(user, agentId);
  const agent = yield* call((signal) =>
    user.paddock.agent(agentId).update({ metadata: { name } }, { signal }),
  );
  yield* Servers.changed(user.userId, agentId);
  return json(agent);
});

const AGENT_PROJECTS_KEY = "projects";
const MAX_AGENT_PROJECTS = 100;
const MAX_PROJECT_PATH_CHARS = 1024;
const MAX_PROJECTS_BYTES = 8 * 1024;

const ProjectFolders = Schema.Array(Schema.String).check(Schema.isMaxLength(MAX_AGENT_PROJECTS));
const AgentProjectsBody = Schema.Struct({
  add: Schema.optionalKey(ProjectFolders),
  remove: Schema.optionalKey(ProjectFolders),
});

const isProjectFolder = (path: string) =>
  path.length <= MAX_PROJECT_PATH_CHARS &&
  path.startsWith("/") &&
  path !== "/" &&
  !path.endsWith("/") &&
  path
    .split("/")
    .slice(1)
    .every((part) => part !== "" && part !== "." && part !== "..");

function agentProjectFolders(metadata: Readonly<Record<string, unknown>>): string[] {
  const value = metadata[AGENT_PROJECTS_KEY];
  if (typeof value !== "string") return [];
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed)
      ? parsed.filter((path): path is string => typeof path === "string" && isProjectFolder(path))
      : [];
  } catch {
    return [];
  }
}

/**
 * `PATCH /paddock/agents/:agentId/projects`: adds or removes folders of the agent's project list
 * (`metadata.projects`, a JSON array of absolute paths). Changes of one agent are serialized by a
 * Postgres advisory lock, so two devices never overwrite each other's change.
 */
function projectsMetadataValue(folders: ReadonlyArray<string>): string {
  return JSON.stringify(folders);
}

const updateAgentProjects = Effect.gen(function* () {
  const agentId = yield* pathParam("agentId");
  const { add = [], remove = [] } = yield* body(
    AgentProjectsBody,
    "The body must be {add} or {remove}: arrays of absolute folder paths",
  );
  if (add.length === 0 && remove.length === 0) {
    return yield* invalid("Name at least one folder to add or remove");
  }
  if (![...add, ...remove].every(isProjectFolder)) {
    return yield* invalid(
      `Folders must be normalized absolute paths of at most ${MAX_PROJECT_PATH_CHARS} characters`,
    );
  }
  const { userId } = yield* Auth.CurrentUser;
  const sql = yield* SqlClient.SqlClient;
  yield* Servers.serverAccess(userId, agentId);
  const agent = yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`SET LOCAL lock_timeout = '10s'`;
      yield* sql`SELECT pg_advisory_xact_lock(hashtextextended(${`padcode:agent-projects:${agentId}`}, 0))`;
      const { owner, agent: current } = yield* Servers.serverAccess(userId, agentId);
      const removed = new Set(remove);
      const folders = [...new Set([...agentProjectFolders(current.metadata), ...add])].filter(
        (path) => !removed.has(path),
      );
      if (folders.length > MAX_AGENT_PROJECTS) {
        return yield* invalid(`An agent keeps at most ${MAX_AGENT_PROJECTS} project folders`);
      }
      const value = projectsMetadataValue(folders);
      if (new TextEncoder().encode(value).length > MAX_PROJECTS_BYTES) {
        return yield* invalid(
          `An agent's project folders take at most ${MAX_PROJECTS_BYTES} bytes of metadata`,
        );
      }
      const updated = yield* call((signal) =>
        owner.paddock
          .agent(agentId)
          .update({ metadata: { [AGENT_PROJECTS_KEY]: value } }, { signal }),
      );
      yield* Servers.changed(owner.userId, agentId);
      return updated;
    }),
  );
  return json(agent);
});

const regenerateTitle = Effect.gen(function* () {
  const sessionId = yield* pathParam("sessionId");
  const { owner } = yield* Servers.sessionAccess((yield* Auth.CurrentUser).userId, sessionId);
  const message = yield* firstMessage(owner.paddock, sessionId);
  const title = message === undefined ? undefined : titleFromMessage(message);
  if (title === undefined) {
    return yield* new ApiError({
      status: 409,
      code: "no_messages",
      message: "The thread has no message to title yet",
    });
  }
  yield* call((signal) =>
    owner.paddock.session(sessionId).update({ metadata: { title } }, { signal }),
  );
  return json({ title });
});

const deleteAgent = Effect.gen(function* () {
  const agentId = yield* pathParam("agentId");
  const user = yield* userPaddock;
  yield* Servers.deleteServer(user, agentId);
  return noContent;
});

const UPGRADE_SECONDS = 900;
const MAX_UPGRADE_ERROR = 600;

const upgradeAgent = Effect.gen(function* () {
  const agentId = yield* pathParam("agentId");
  const user = yield* userPaddock;
  yield* ownedAgent(user, agentId);
  const { version } = yield* ensureTemplate(user.project);
  const handle = user.paddock.agent(agentId);
  const done = yield* call((signal) =>
    handle.exec.run(
      { command: ["sh", "-c", upgradeScript(version)], timeoutSeconds: UPGRADE_SECONDS },
      { signal },
    ),
  );
  if (done.exitCode !== 0) {
    return yield* new ApiError({
      status: 409,
      code: "not_upgraded",
      message: done.stdout.trim().slice(-MAX_UPGRADE_ERROR),
    });
  }
  const agent = yield* call((signal) => handle.get({ signal }));
  yield* Servers.changed(user.userId, agentId);
  return json(agent);
});

const currentTemplate = Effect.gen(function* () {
  const user = yield* userPaddock;
  return json(yield* ensureTemplate(user.project));
});

const getConfig = Effect.gen(function* () {
  const agentId = yield* pathParam("agentId");
  const user = yield* userPaddock;
  yield* ownedAgent(user, agentId);
  return json(yield* call((signal) => user.paddock.agent(agentId).config.get({ signal })));
});

const ConfigBody = Schema.Struct({
  env: Schema.optionalKey(Schema.NullOr(StringMap)),
  rules: Schema.optionalKey(
    Schema.NullOr(
      Schema.Struct({ allow: Schema.Array(Schema.String), deny: Schema.Array(Schema.String) }),
    ),
  ),
});

const updateConfig = Effect.gen(function* () {
  const agentId = yield* pathParam("agentId");
  const patch = yield* body(ConfigBody, "The body may set env and rules only");
  const user = yield* userPaddock;
  yield* ownedAgent(user, agentId);
  const layers = yield* call((signal) =>
    user.paddock.agent(agentId).config.update(
      {
        ...(patch.env !== undefined ? { env: patch.env } : {}),
        ...(patch.rules !== undefined
          ? { rules: patch.rules && { allow: [...patch.rules.allow], deny: [...patch.rules.deny] } }
          : {}),
      },
      { signal },
    ),
  );
  return json(layers);
});

const McpServerBody = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("stdio"),
    command: Schema.String,
    args: Schema.optionalKey(Schema.NullOr(Schema.Array(Schema.String))),
    env: Schema.optionalKey(Schema.NullOr(StringMap)),
    enabled: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.Struct({
    kind: Schema.Literal("http"),
    url: Schema.String,
    headers: Schema.optionalKey(Schema.NullOr(StringMap)),
    enabled: Schema.optionalKey(Schema.Boolean),
  }),
]);

const mcpServerInput = (spec: typeof McpServerBody.Type): MCPServerInput => {
  if (spec.kind === "http") return spec;
  const { args, ...rest } = spec;
  return args === undefined ? rest : { ...rest, args: args && [...args] };
};

const setMcpServer = Effect.gen(function* () {
  const agentId = yield* pathParam("agentId");
  const name = yield* pathParam("name");
  const spec = yield* body(McpServerBody, "The body must be an MCP server spec");
  const user = yield* userPaddock;
  yield* ownedAgent(user, agentId);
  const layers = yield* call((signal) =>
    user.paddock.agent(agentId).config.mcpServers.set(name, mcpServerInput(spec), { signal }),
  );
  return json(layers);
});

const Enabled = Schema.Struct({ enabled: Schema.Boolean });

const setMcpServerEnabled = Effect.gen(function* () {
  const agentId = yield* pathParam("agentId");
  const name = yield* pathParam("name");
  const { enabled } = yield* body(Enabled, "enabled must be a boolean");
  const user = yield* userPaddock;
  yield* ownedAgent(user, agentId);
  const layers = yield* call((signal) =>
    user.paddock.agent(agentId).config.mcpServers.setEnabled(name, enabled, { signal }),
  );
  return json(layers);
});

const removeMcpServer = Effect.gen(function* () {
  const agentId = yield* pathParam("agentId");
  const name = yield* pathParam("name");
  const user = yield* userPaddock;
  yield* ownedAgent(user, agentId);
  const layers = yield* call((signal) =>
    user.paddock.agent(agentId).config.mcpServers.remove(name, { signal }),
  );
  return json(layers);
});

const listSecrets = Effect.gen(function* () {
  const agentId = yield* pathParam("agentId");
  const user = yield* userPaddock;
  yield* ownedAgent(user, agentId);
  const secrets = yield* collect((signal) =>
    user.paddock.agent(agentId).secrets.list({ limit: 200 }, { signal }),
  );
  return json({ data: secrets });
});

type SecretHostAuth = NonNullable<NonNullable<AgentSecretInput["hosts"]>[number]["auth"]>;

const SecretHost = Schema.Struct({
  host: Schema.String,
  header: Schema.optionalKey(Schema.String),
  auth: Schema.optionalKey(
    Schema.Literals(["bearer", "basic", "raw"] satisfies ReadonlyArray<SecretHostAuth>),
  ),
  username: Schema.optionalKey(Schema.String),
});

const SecretBody = Schema.Struct({
  value: Schema.String,
  hosts: Schema.optionalKey(Schema.Array(SecretHost)),
});

const setSecret = Effect.gen(function* () {
  const agentId = yield* pathParam("agentId");
  const name = yield* pathParam("name");
  const input = yield* body(SecretBody, "The body must be {value, hosts?}");
  const user = yield* userPaddock;
  yield* ownedAgent(user, agentId);
  const secret = yield* call((signal) =>
    user.paddock.agent(agentId).secrets.set(
      name,
      {
        value: input.value,
        ...(input.hosts !== undefined ? { hosts: input.hosts.map((host) => ({ ...host })) } : {}),
      },
      { signal },
    ),
  );
  return json(secret);
});

const deleteSecret = Effect.gen(function* () {
  const agentId = yield* pathParam("agentId");
  const name = yield* pathParam("name");
  const user = yield* userPaddock;
  yield* ownedAgent(user, agentId);
  yield* call((signal) => user.paddock.agent(agentId).secrets.delete(name, { signal }));
  return noContent;
});

const ProviderProtocols = Schema.Array(
  Schema.Literals(["anthropic", "openai"] satisfies CreateModelProviderRequest["protocols"]),
);

const CreateProviderBody = Schema.Struct({
  name: Schema.String,
  protocols: ProviderProtocols,
  baseUrl: Schema.optionalKey(Schema.NullOr(Schema.String)),
  apiKey: Schema.String,
  models: Schema.Array(Schema.String),
  testModel: Schema.optionalKey(Schema.NullOr(Schema.String)),
});

const UpdateProviderBody = Schema.Struct({
  protocols: Schema.optionalKey(ProviderProtocols),
  baseUrl: Schema.optionalKey(Schema.String),
  apiKey: Schema.optionalKey(Schema.String),
  models: Schema.optionalKey(Schema.Array(Schema.String)),
  testModel: Schema.optionalKey(Schema.String),
});

const TestProviderBody = Schema.Struct({
  testModel: Schema.optionalKey(Schema.NullOr(Schema.String)),
});

const listProviders = Effect.gen(function* () {
  const user = yield* userPaddock;
  const providers = yield* collect((signal) =>
    user.project.modelProviders.list({ limit: 200 }, { signal }),
  );
  return json({ data: providers });
});

const createProvider = Effect.gen(function* () {
  const input = yield* body(CreateProviderBody, "The body must be a model provider");
  const user = yield* userPaddock;
  const provider = yield* call((signal) =>
    user.project.modelProviders.create(
      { ...input, protocols: [...input.protocols], models: [...input.models] },
      { signal },
    ),
  );
  return json(provider);
});

const updateProvider = Effect.gen(function* () {
  const name = yield* pathParam("name");
  const { protocols, models, ...input } = yield* body(
    UpdateProviderBody,
    "The body must be a model provider change",
  );
  const user = yield* userPaddock;
  const provider = yield* call((signal) =>
    user.project.modelProviders.update(
      name,
      {
        ...input,
        ...(protocols !== undefined ? { protocols: [...protocols] } : {}),
        ...(models !== undefined ? { models: [...models] } : {}),
      },
      { signal },
    ),
  );
  return json(provider);
});

const deleteProvider = Effect.gen(function* () {
  const name = yield* pathParam("name");
  const user = yield* userPaddock;
  yield* call((signal) => user.project.modelProviders.delete(name, { signal }));
  return noContent;
});

const testProvider = Effect.gen(function* () {
  const name = yield* pathParam("name");
  const input = yield* body(TestProviderBody, "testModel must be a string");
  const user = yield* userPaddock;
  return json(yield* call((signal) => user.project.modelProviders.test(name, input, { signal })));
});

export const layer = Layer.mergeAll(
  HttpRouter.add("POST", "/paddock/token", mintToken),
  HttpRouter.add("GET", "/paddock/agents/:agentId/members", listMembers),
  HttpRouter.add("DELETE", "/paddock/agents/:agentId/members/:userId", removeMember),
  HttpRouter.add("POST", "/paddock/agents/:agentId/invite", replaceInvite),
  HttpRouter.add("DELETE", "/paddock/agents/:agentId/invite", revokeInvite),
  HttpRouter.add("POST", "/paddock/invites/preview", openInvite("preview")),
  HttpRouter.add("POST", "/paddock/invites/accept", openInvite("accept")),
  HttpRouter.add("POST", "/paddock/template", currentTemplate),
  HttpRouter.add("GET", "/paddock/agents", listAgents),
  HttpRouter.add("GET", "/paddock/sandbox-providers", listSandboxProviders),
  HttpRouter.add("POST", "/paddock/agents", createAgent),
  HttpRouter.add("PATCH", "/paddock/agents/:agentId", renameAgent),
  HttpRouter.add("DELETE", "/paddock/agents/:agentId", deleteAgent),
  HttpRouter.add("PATCH", "/paddock/agents/:agentId/projects", updateAgentProjects),
  HttpRouter.add("POST", "/paddock/sessions/:sessionId/title", regenerateTitle),
  HttpRouter.add("POST", "/paddock/agents/:agentId/upgrade", upgradeAgent),
  HttpRouter.add("POST", "/paddock/agents/:agentId/exec", execInAgent),
  HttpRouter.add("POST", "/paddock/agents/:agentId/git/push", pushGit),
  HttpRouter.add("GET", "/paddock/agents/:agentId/config", getConfig),
  HttpRouter.add("PATCH", "/paddock/agents/:agentId/config", updateConfig),
  HttpRouter.add("PUT", "/paddock/agents/:agentId/config/mcp-servers/:name", setMcpServer),
  HttpRouter.add(
    "PUT",
    "/paddock/agents/:agentId/config/mcp-servers/:name/enabled",
    setMcpServerEnabled,
  ),
  HttpRouter.add("DELETE", "/paddock/agents/:agentId/config/mcp-servers/:name", removeMcpServer),
  HttpRouter.add("GET", "/paddock/agents/:agentId/secrets", listSecrets),
  HttpRouter.add("PUT", "/paddock/agents/:agentId/secrets/:name", setSecret),
  HttpRouter.add("DELETE", "/paddock/agents/:agentId/secrets/:name", deleteSecret),
  HttpRouter.add("GET", "/paddock/model-providers", listProviders),
  HttpRouter.add("POST", "/paddock/model-providers", createProvider),
  HttpRouter.add("PATCH", "/paddock/model-providers/:name", updateProvider),
  HttpRouter.add("DELETE", "/paddock/model-providers/:name", deleteProvider),
  HttpRouter.add("POST", "/paddock/model-providers/:name/test", testProvider),
).pipe(Layer.provide(Auth.layerMiddleware));
