import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";

const port = Number(process.env.PORT);
const clientId = process.env.FAKE_CLOUD_CLIENT_ID;
const clientSecret = NodeFS.readFileSync(process.env.FAKE_CLOUD_CLIENT_SECRET_FILE, "utf8").trim();
const accessToken = NodeFS.readFileSync(process.env.FAKE_CLOUD_ACCESS_TOKEN_FILE, "utf8").trim();
const projectId = process.env.FAKE_CLOUD_PROJECT_ID;
const userId = process.env.FAKE_CLOUD_USER_ID;
const registeredReturnTo = process.env.FAKE_CLOUD_RETURN_TO;
const origin = `http://127.0.0.1:${port}`;

const { privateKey, publicKey } = NodeCrypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: "jwk" }), kid: "e2e", alg: "RS256", use: "sig" };
const codes = new Map();
const refreshTokens = new Set();
let granted = false;

const b64 = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
const idToken = () => {
  const now = Math.floor(Date.now() / 1000);
  const body = `${b64({ alg: "RS256", kid: "e2e", typ: "JWT" })}.${b64({
    iss: origin,
    aud: clientId,
    sub: userId,
    email: `${userId}@example.com`,
    iat: now,
    exp: now + 600,
  })}`;
  return `${body}.${NodeCrypto.sign("RSA-SHA256", Buffer.from(body), privateKey).toString("base64url")}`;
};
const tokens = () => {
  const refreshToken = NodeCrypto.randomBytes(16).toString("hex");
  refreshTokens.add(refreshToken);
  return {
    access_token: accessToken,
    refresh_token: refreshToken,
    token_type: "Bearer",
    expires_in: 3600,
  };
};

const escapeAttribute = (value) => value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
const send = (res, status, body, type = "application/json") => {
  res.writeHead(status, { "content-type": type });
  res.end(type === "application/json" ? JSON.stringify(body) : body);
};
const readBody = (req) =>
  new Promise((resolve) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
  });

NodeHttp.createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", origin);
  if (url.pathname === "/.well-known/jwks.json") return send(res, 200, { keys: [jwk] });
  if (url.pathname === "/oauth/authorize") {
    if (url.searchParams.get("client_id") !== clientId) return send(res, 400, { error: "client" });
    if (!(url.searchParams.get("scope") ?? "").split(" ").includes("offline_access")) {
      return send(res, 400, { error: "invalid_scope" });
    }
    const code = NodeCrypto.randomBytes(16).toString("hex");
    codes.set(code, {
      challenge: url.searchParams.get("code_challenge"),
      redirectUri: url.searchParams.get("redirect_uri"),
    });
    const back = new URL(url.searchParams.get("redirect_uri"));
    back.searchParams.set("code", code);
    back.searchParams.set("state", url.searchParams.get("state") ?? "");
    res.writeHead(302, { location: back.toString() });
    return res.end();
  }
  if (url.pathname === "/oauth/token" && req.method === "POST") {
    const basic = `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString("base64")}`;
    if (req.headers.authorization !== basic) return send(res, 401, { error: "invalid_client" });
    const form = new URLSearchParams(await readBody(req));
    if (form.get("grant_type") === "refresh_token") {
      if (!refreshTokens.delete(form.get("refresh_token"))) {
        return send(res, 400, { error: "invalid_grant" });
      }
      return send(res, 200, tokens());
    }
    const pending = codes.get(form.get("code"));
    codes.delete(form.get("code"));
    const challenge = NodeCrypto.createHash("sha256")
      .update(form.get("code_verifier") ?? "")
      .digest("base64url");
    if (
      !pending ||
      pending.challenge !== challenge ||
      pending.redirectUri !== form.get("redirect_uri")
    ) {
      return send(res, 400, { error: "invalid_grant" });
    }
    return send(res, 200, { ...tokens(), id_token: idToken() });
  }
  if (url.pathname === "/cloud/v1/apps/grant") {
    if (req.headers.authorization !== `Bearer ${accessToken}`) {
      return send(res, 401, { error: { code: "unauthenticated", details: {} } });
    }
    if (!granted) {
      const grantUrl = new URL("/apps/padcode/authorize", origin);
      const returnTo = url.searchParams.get("return_to");
      if (returnTo !== null && returnTo !== registeredReturnTo) {
        return send(res, 400, {
          error: {
            code: "invalid_request",
            details: { field: "returnTo", reason: "return_to_unregistered" },
          },
        });
      }
      if (returnTo !== null) grantUrl.searchParams.set("return_to", returnTo);
      return send(res, 404, {
        error: {
          code: "not_found",
          reason: "grant_required",
          details: { reason: "grant_required", grantUrl: grantUrl.toString() },
        },
      });
    }
    return send(res, 200, { id: "grt_e2e", app: "padcode", projectId, createdAt: "" });
  }
  if (url.pathname === "/apps/padcode/authorize" && req.method === "GET") {
    return send(
      res,
      200,
      `<!doctype html><title>Authorize Padcode</title><h1>Authorize Padcode</h1>
<form method="post" action="${escapeAttribute(url.pathname + url.search)}"><button type="submit">Grant ${projectId}</button></form>`,
      "text/html; charset=utf-8",
    );
  }
  if (url.pathname === "/apps/padcode/authorize" && req.method === "POST") {
    granted = true;
    const returnTo = url.searchParams.get("return_to");
    if (returnTo !== null && returnTo === registeredReturnTo) {
      res.writeHead(303, { location: returnTo });
      return res.end();
    }
    return send(
      res,
      200,
      `<!doctype html><title>Granted</title><h1>Padcode works in ${projectId}</h1><p>You can return to Padcode.</p>`,
      "text/html; charset=utf-8",
    );
  }
  send(res, 404, {});
}).listen(port, "127.0.0.1");
