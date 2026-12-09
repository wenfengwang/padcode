import type {
  AgentSecretInput,
  ClientToken,
  CreateModelProviderRequest,
  ExecResult,
  Grant,
  Harness as PaddockHarness,
  MCPServerInput,
  TokenScope,
} from "@paddockai/server";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import * as Auth from "./auth.ts";
import { ApiError } from "./http.ts";
import * as GitHubAccounts from "./github/accounts.ts";
import {
  call,
  collect,
  listPadcodeAgents,
  notFound,
  ownedAgent,
  ownedSessionAgent,
  PADCODE_APP,
  PADCODE_APP_KEY,
  userPaddock,
} from "./paddock.ts";
import { ensureTemplate, withTemplate } from "./template.ts";

const TOKEN_TTL_SECONDS = 3600;
const AGENT_GRANTS: ReadonlyArray<Grant> = [
  "sessions:manage",
  "files:read",
  "files:write",
  "terminal",
];
const SESSION_GRANTS: ReadonlyArray<Grant> = ["sessions:manage"];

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
  Schema.Struct({ agentId: Schema.NonEmptyString }),
  Schema.Struct({ sessionId: Schema.NonEmptyString }),
]);

/**
 * `POST /paddock/token`: the client SDK's token callback. The body is the SDK's scope, `{agentId}`
 * or `{sessionId}`; the answer is a one-hour `ClientToken` for that scope with the user as
 * author. An agent token has every grant; a session token has `sessions:manage`.
 */
const mintToken = Effect.gen(function* () {
  const scope: TokenScope = yield* body(
    TokenScopeBody,
    "The body must be {agentId} or {sessionId}",
  );
  const user = yield* userPaddock;
  const author = { id: user.userId, name: user.email };
  let token: ClientToken;
  if ("agentId" in scope) {
    const agent = yield* ownedAgent(user, scope.agentId);
    token = yield* call((signal) =>
      user.paddock
        .agent(agent.id)
        .tokens.create(
          { author, grants: [...AGENT_GRANTS], ttlSeconds: TOKEN_TTL_SECONDS },
          { signal },
        ),
    );
  } else {
    const agent = yield* ownedSessionAgent(user, scope.sessionId);
    token = yield* call((signal) =>
      user.paddock.agent(agent.id).tokens.create(
        {
          sessionId: scope.sessionId,
          author,
          grants: [...SESSION_GRANTS],
          ttlSeconds: TOKEN_TTL_SECONDS,
        },
        { signal },
      ),
    );
  }
  return json(token);
});

const listAgents = Effect.gen(function* () {
  const user = yield* userPaddock;
  return json({ data: yield* listPadcodeAgents(user) });
});

const EXEC_MAX_TIMEOUT_SECONDS = 600;
const EXEC_MAX_OUTPUT_CHARS = 4 * 1024 * 1024;

const ExecBody = Schema.Struct({
  command: Schema.Array(Schema.String).check(Schema.isMinLength(1)),
  cwd: Schema.optionalKey(Schema.NullOr(Schema.String)),
  env: Schema.optionalKey(StringMap),
  stdin: Schema.optionalKey(Schema.NullOr(Schema.String.check(Schema.isMaxLength(1024 * 1024)))),
  timeoutSeconds: Schema.optionalKey(
    Schema.NullOr(
      Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: EXEC_MAX_TIMEOUT_SECONDS })),
    ),
  ),
});

const capOutput = (result: ExecResult): ExecResult => {
  const over =
    result.stdout.length > EXEC_MAX_OUTPUT_CHARS || result.stderr.length > EXEC_MAX_OUTPUT_CHARS;
  if (!over) return result;
  return {
    ...result,
    stdout: result.stdout.slice(0, EXEC_MAX_OUTPUT_CHARS),
    stderr: result.stderr.slice(0, EXEC_MAX_OUTPUT_CHARS),
    truncated: true,
  };
};

/**
 * `POST /paddock/agents/:agentId/exec`: runs a command in the sandbox of one of the user's
 * Padcode agents, as the user, and answers its collected output. The client SDK has no exec
 * (paddock#571), so the web's git, gh and rg calls come here. A command the sandbox does not
 * have answers 404 `command_not_found`.
 */
const execInAgent = Effect.gen(function* () {
  const agentId = yield* pathParam("agentId");
  const { command, ...rest } = yield* body(ExecBody, "The body must be an exec request");
  const user = yield* userPaddock;
  yield* ownedAgent(user, agentId);
  const result = yield* call((signal) =>
    user.paddock.agent(agentId).exec.run({ command: [...command], ...rest }, { signal }),
  ).pipe(
    Effect.catchIf(
      (error) => error.status === 404,
      () =>
        Effect.fail(
          new ApiError({
            status: 404,
            code: "command_not_found",
            message: `${command[0]} is not installed in the agent's sandbox`,
          }),
        ),
    ),
  );
  return json(capOutput(result));
});

const AgentName = Schema.Struct({ name: Schema.String });

const agentName = Effect.gen(function* () {
  const input = yield* body(AgentName, "name must be a string");
  const name = input.name.trim();
  if (name.length === 0 || name.length > 64)
    return yield* invalid("name must be 1 to 64 characters");
  return name;
});

const createAgent = Effect.gen(function* () {
  const name = yield* agentName;
  const user = yield* userPaddock;
  const secrets = yield* GitHubAccounts.agentSecrets(user.userId);
  const agent = yield* withTemplate(user.project, (template, signal) =>
    user.project.agents.create(
      {
        template,
        metadata: { [PADCODE_APP_KEY]: PADCODE_APP, name },
        ...(secrets !== undefined ? { secrets } : {}),
      },
      { signal },
    ),
  );
  return json(agent);
});

const renameAgent = Effect.gen(function* () {
  const agentId = yield* pathParam("agentId");
  const name = yield* agentName;
  const user = yield* userPaddock;
  yield* ownedAgent(user, agentId);
  const agent = yield* call((signal) =>
    user.paddock.agent(agentId).update({ metadata: { name } }, { signal }),
  );
  return json(agent);
});

const deleteAgent = Effect.gen(function* () {
  const agentId = yield* pathParam("agentId");
  const user = yield* userPaddock;
  yield* ownedAgent(user, agentId);
  yield* call((signal) => user.paddock.agent(agentId).delete({ signal }));
  return noContent;
});

const upgradeAgent = Effect.gen(function* () {
  const agentId = yield* pathParam("agentId");
  const user = yield* userPaddock;
  yield* ownedAgent(user, agentId);
  const agent = yield* withTemplate(user.project, (template, signal) =>
    user.paddock.agent(agentId).upgrade({ template, rerunSetup: true }, { signal }),
  );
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

const ProviderKind = Schema.Literals([
  "anthropic",
  "openai",
  "anthropic-compatible",
  "openai-compatible",
] satisfies ReadonlyArray<CreateModelProviderRequest["kind"]>);

const CreateProviderBody = Schema.Struct({
  name: Schema.String,
  kind: ProviderKind,
  baseUrl: Schema.optionalKey(Schema.NullOr(Schema.String)),
  apiKey: Schema.String,
  models: Schema.Array(Schema.String),
  testModel: Schema.optionalKey(Schema.NullOr(Schema.String)),
});

const UpdateProviderBody = Schema.Struct({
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
    user.project.modelProviders.create({ ...input, models: [...input.models] }, { signal }),
  );
  return json(provider);
});

const updateProvider = Effect.gen(function* () {
  const name = yield* pathParam("name");
  const { models, ...input } = yield* body(
    UpdateProviderBody,
    "The body must be a model provider change",
  );
  const user = yield* userPaddock;
  const provider = yield* call((signal) =>
    user.project.modelProviders.update(
      name,
      { ...input, ...(models !== undefined ? { models: [...models] } : {}) },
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

const Harness = Schema.Literals([
  "claude-code",
  "codex",
  "pi",
] satisfies ReadonlyArray<PaddockHarness>);
const decodeHarness = Schema.decodeUnknownOption(Harness);

const listModels = Effect.gen(function* () {
  const params = yield* HttpServerRequest.ParsedSearchParams;
  const raw = params.harness;
  let harness: typeof Harness.Type | undefined;
  if (raw !== undefined) {
    const decoded = decodeHarness(raw);
    if (decoded._tag === "None") return yield* invalid("harness must be claude-code, codex or pi");
    harness = decoded.value;
  }
  const user = yield* userPaddock;
  const models = yield* collect((signal) =>
    user.project.models.list({ limit: 200, ...(harness ? { harness } : {}) }, { signal }),
  );
  return json({ data: models });
});

const deleteSession = Effect.gen(function* () {
  const sessionId = yield* pathParam("sessionId");
  const user = yield* userPaddock;
  yield* ownedSessionAgent(user, sessionId);
  yield* call((signal) => user.paddock.session(sessionId).delete({ signal }));
  return noContent;
});

export const layer = Layer.mergeAll(
  HttpRouter.add("POST", "/paddock/token", mintToken),
  HttpRouter.add("POST", "/paddock/template", currentTemplate),
  HttpRouter.add("GET", "/paddock/agents", listAgents),
  HttpRouter.add("POST", "/paddock/agents", createAgent),
  HttpRouter.add("PATCH", "/paddock/agents/:agentId", renameAgent),
  HttpRouter.add("DELETE", "/paddock/agents/:agentId", deleteAgent),
  HttpRouter.add("POST", "/paddock/agents/:agentId/upgrade", upgradeAgent),
  HttpRouter.add("POST", "/paddock/agents/:agentId/exec", execInAgent),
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
  HttpRouter.add("GET", "/paddock/models", listModels),
  HttpRouter.add("DELETE", "/paddock/sessions/:sessionId", deleteSession),
).pipe(Layer.provide(Auth.layerMiddleware));
