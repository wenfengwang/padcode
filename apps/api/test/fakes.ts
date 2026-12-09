// @effect-diagnostics globalDate:off
// @effect-diagnostics globalTimers:off
// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";

import * as Effect from "effect/Effect";

const listen = (handler: (req: NodeHttp.IncomingMessage, res: NodeHttp.ServerResponse) => void) =>
  Effect.acquireRelease(
    Effect.promise(
      () =>
        new Promise<NodeHttp.Server>((resolve) => {
          const server = NodeHttp.createServer(handler);
          server.listen(0, "127.0.0.1", () => resolve(server));
        }),
    ),
    (server) =>
      Effect.promise(
        () =>
          new Promise<void>((resolve) => {
            server.closeAllConnections();
            server.close(() => resolve());
          }),
      ),
  ).pipe(
    Effect.map((server) => `http://127.0.0.1:${(server.address() as NodeNet.AddressInfo).port}`),
  );

const readBody = (req: NodeHttp.IncomingMessage) =>
  new Promise<string>((resolve) => {
    const chunks: Array<Buffer> = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
  });

const json = (res: NodeHttp.ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
};

export const fakeClerk = (input: { readonly clientId: string; readonly clientSecret: string }) =>
  Effect.gen(function* () {
    const { privateKey, publicKey } = NodeCrypto.generateKeyPairSync("rsa", {
      modulusLength: 2048,
    });
    const jwk = {
      ...publicKey.export({ format: "jwk" }),
      kid: "test-key",
      alg: "RS256",
      use: "sig",
    };
    const codes = new Map<
      string,
      { userId: string; email: string; challenge: string; redirectUri: string }
    >();
    const faults: { tamper: "signature" | "audience" | "expired" | undefined } = {
      tamper: undefined,
    };
    let issuer = "";
    const idToken = (userId: string, email: string) => {
      const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
      const now = Math.floor(Date.now() / 1000);
      const body = `${encode({ alg: "RS256", kid: "test-key", typ: "JWT" })}.${encode({
        iss: issuer,
        aud: faults.tamper === "audience" ? "someone-else" : input.clientId,
        sub: userId,
        email,
        iat: now,
        exp: faults.tamper === "expired" ? now - 3600 : now + 600,
      })}`;
      const signature = NodeCrypto.sign("RSA-SHA256", Buffer.from(body), privateKey);
      if (faults.tamper === "signature") signature[0] = (signature[0] ?? 0) ^ 0xff;
      return `${body}.${signature.toString("base64url")}`;
    };
    issuer = yield* listen(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://localhost");
      if (url.pathname === "/.well-known/jwks.json") return json(res, 200, { keys: [jwk] });
      if (url.pathname === "/oauth/token" && req.method === "POST") {
        const expected = `Basic ${Buffer.from(`${input.clientId}:${input.clientSecret}`).toString("base64")}`;
        if (req.headers.authorization !== expected) {
          return json(res, 401, { error: "invalid_client" });
        }
        const form = new URLSearchParams(await readBody(req));
        const grant = codes.get(form.get("code") ?? "");
        codes.delete(form.get("code") ?? "");
        const challenge = NodeCrypto.createHash("sha256")
          .update(form.get("code_verifier") ?? "")
          .digest("base64url");
        if (
          !grant ||
          grant.challenge !== challenge ||
          grant.redirectUri !== form.get("redirect_uri")
        ) {
          return json(res, 400, { error: "invalid_grant" });
        }
        return json(res, 200, {
          access_token: `clerk-access:${grant.userId}`,
          token_type: "Bearer",
          id_token: idToken(grant.userId, grant.email),
        });
      }
      json(res, 404, {});
    });
    return {
      url: issuer,
      faults,
      approve(authorizeUrl: string, userId: string): URL {
        const url = new URL(authorizeUrl);
        if (url.searchParams.get("client_id") !== input.clientId) throw new Error("wrong client");
        if (url.searchParams.get("code_challenge_method") !== "S256") throw new Error("no PKCE");
        const code = NodeCrypto.randomBytes(16).toString("hex");
        const redirectUri = url.searchParams.get("redirect_uri") ?? "";
        codes.set(code, {
          userId,
          email: `${userId}@example.com`,
          challenge: url.searchParams.get("code_challenge") ?? "",
          redirectUri,
        });
        const callback = new URL(redirectUri);
        callback.searchParams.set("code", code);
        callback.searchParams.set("state", url.searchParams.get("state") ?? "");
        return callback;
      },
    };
  });

export const fakeCloudApi = Effect.gen(function* () {
  const issued: Array<{ userId: string; key: string }> = [];
  const refusals = new Map<string, { status: number; error: unknown }>();
  const projects = new Map<string, string>();
  const url = yield* listen(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname !== "/apps/connect" || req.method !== "POST") return json(res, 404, {});
    const userId = /^Bearer clerk-access:(.+)$/.exec(req.headers.authorization ?? "")?.[1];
    if (!userId) return json(res, 401, { error: { code: "unauthenticated" } });
    const refusal = refusals.get(userId);
    if (refusal) return json(res, refusal.status, { error: refusal.error });
    if (userId.startsWith("denied_")) {
      return json(res, 403, {
        error: { code: "forbidden", message: "no", details: { reason: "not_allowed" } },
      });
    }
    const { issueKey } = JSON.parse(await readBody(req)) as { issueKey: boolean };
    const body: Record<string, string> = {
      app: "padcode",
      userId,
      projectId: projects.get(userId) ?? `prj_${userId}`,
    };
    if (issueKey) {
      body.key = `pdk_sk_${userId}_${issued.length + 1}`;
      body.keyId = `key_${issued.length + 1}`;
      issued.push({ userId, key: body.key });
    }
    json(res, 200, body);
  });
  return { url, issued, refusals, projects };
});

export interface VoiceRequest {
  readonly path: string;
  readonly authorization: string | undefined;
  readonly contentType: string | undefined;
  readonly body: Buffer;
}

export const fakeVoiceProviders = Effect.gen(function* () {
  const requests: Array<VoiceRequest> = [];
  const reply = { status: 200, text: "", delayMs: 0 };
  const url = yield* listen(async (req, res) => {
    const path = new URL(req.url ?? "/", "http://localhost").pathname;
    if (path === "/openrouter/models" && req.method === "GET") {
      return json(res, 200, {
        data: [
          { id: "acme/whisper-x", name: " Acme Whisper X " },
          { id: "openrouter/auto" },
          { id: "beta/ear" },
        ],
      });
    }
    const chunks: Array<Buffer> = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    requests.push({
      path,
      authorization: req.headers.authorization,
      contentType: req.headers["content-type"],
      body: Buffer.concat(chunks),
    });
    if (reply.delayMs > 0) await new Promise((resolve) => setTimeout(resolve, reply.delayMs));
    if (reply.status !== 200) return json(res, reply.status, { error: "nope" });
    json(res, 200, { text: reply.text });
  });
  return {
    endpoints: {
      openai: `${url}/openai`,
      xai: `${url}/xai`,
      openrouter: `${url}/openrouter`,
      openrouterCatalog: `${url}/openrouter/models`,
    },
    requests,
    reply,
  };
});
