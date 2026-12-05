/** In-process stand-ins for Clerk's OAuth endpoints and Paddock's cloud-api. */
import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";

import type { Db } from "../src/db.ts";

/** PGlite as the router's `Db`; its transactions run one at a time, like the advisory lock. */
export function pgliteDb(pglite: {
  query: (text: string, params?: unknown[]) => Promise<{ rows: unknown[] }>;
  transaction: <T>(
    run: (tx: {
      query: (text: string, params?: unknown[]) => Promise<{ rows: unknown[] }>;
    }) => Promise<T>,
  ) => Promise<T>;
}): Db {
  const wrap = (q: typeof pglite.query) =>
    ((text: string, params?: ReadonlyArray<unknown>) =>
      q(text, params ? [...params] : undefined)) as Db["query"];
  return {
    query: wrap((text, params) => pglite.query(text, params)),
    transaction: (run) =>
      pglite.transaction((tx) => run({ query: wrap((text, params) => tx.query(text, params)) })),
  };
}

export interface FakeService {
  readonly url: string;
  close(): Promise<void>;
}

async function listen(handler: NodeHttp.RequestListener): Promise<FakeService> {
  const server = NodeHttp.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as NodeNet.AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

function readBody(req: NodeHttp.IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
  });
}

const json = (res: NodeHttp.ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
};

/**
 * Clerk: the test "approves" an authorize URL for a user with `approve`, which returns the code
 * Clerk would put on the redirect. The token endpoint checks client auth, redirect URI and PKCE.
 */
export async function fakeClerk(input: { clientId: string; clientSecret: string }) {
  const { privateKey, publicKey } = NodeCrypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: "jwk" }), kid: "test-key", alg: "RS256", use: "sig" };
  const codes = new Map<
    string,
    { userId: string; email: string; challenge: string; redirectUri: string }
  >();
  let issuer = "";
  /** Makes the next id tokens wrong in one way, to test that the router refuses them. */
  const faults: { tamper: "signature" | "audience" | "expired" | undefined } = {
    tamper: undefined,
  };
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
  const service = await listen(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname === "/.well-known/jwks.json") return json(res, 200, { keys: [jwk] });
    if (url.pathname === "/oauth/token" && req.method === "POST") {
      const expected = `Basic ${Buffer.from(`${input.clientId}:${input.clientSecret}`).toString("base64")}`;
      if (req.headers.authorization !== expected)
        return json(res, 401, { error: "invalid_client" });
      const form = new URLSearchParams(await readBody(req));
      const grant = codes.get(form.get("code") ?? "");
      codes.delete(form.get("code") ?? "");
      const verifier = form.get("code_verifier") ?? "";
      const challenge = NodeCrypto.createHash("sha256").update(verifier).digest("base64url");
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
  issuer = service.url;
  return {
    ...service,
    faults,
    /** Signs `userId` in at the authorize URL the router redirected to; returns the callback URL. */
    approve(authorizeUrl: string, userId: string): string {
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
      return callback.toString();
    },
  };
}

/** cloud-api `/apps/connect`: users on `allowed` get a project; each issueKey mints a new key. */
export async function fakeCloudApi(allowed: ReadonlySet<string>) {
  const issued: Array<{ userId: string; key: string }> = [];
  const service = await listen(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname !== "/apps/connect" || req.method !== "POST") return json(res, 404, {});
    const userId = /^Bearer clerk-access:(.+)$/.exec(req.headers.authorization ?? "")?.[1];
    if (!userId) {
      return json(res, 401, { error: { code: "unauthenticated", message: "no token" } });
    }
    if (!allowed.has(userId)) {
      return json(res, 403, {
        error: {
          code: "forbidden",
          message: "not on the allowlist",
          details: { reason: "not_allowed" },
        },
      });
    }
    const { issueKey } = JSON.parse(await readBody(req)) as { issueKey: boolean };
    const body: Record<string, string> = { app: "padcode", userId, projectId: `prj_${userId}` };
    if (issueKey) {
      body.key = `pdk_sk_${userId}_${issued.length + 1}`;
      body.keyId = `key_${issued.length + 1}`;
      issued.push({ userId, key: body.key });
    }
    json(res, 200, body);
  });
  return { ...service, issued };
}
