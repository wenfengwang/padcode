// Stands in for `t3 serve` in the router tests: answers readiness, reports what it was started
// with and what reached it, issues WebSocket tickets and echoes WebSocket text frames.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";

if (process.argv[2] === "padcode-seed") {
  // The admin seed hook: records what it was given at the path the hand-over file names.
  const flag = (name) => process.argv[process.argv.indexOf(name) + 1];
  const handover = JSON.parse(NodeFS.readFileSync(flag("--file"), "utf8"));
  NodeFS.writeFileSync(
    handover.marker,
    JSON.stringify({ home: flag("--home"), apiKey: process.env.PADDOCK_API_KEY ?? null }),
  );
  process.exit(handover.fail ? 3 : 0);
}

const secret = process.env.PADCODE_ROUTER_SECRET;
const authorized = (req) => req.headers.authorization === `Bearer ${secret}`;
const tickets = new Set();

const server = NodeHttp.createServer((req, res) => {
  const url = new URL(req.url, "http://localhost");
  if (url.pathname === "/.well-known/t3/environment") {
    res.writeHead(200, { "content-type": "application/json" });
    return res.end(JSON.stringify({ ok: true }));
  }
  if (!authorized(req)) {
    res.writeHead(401);
    return res.end();
  }
  if (url.pathname === "/whoami") {
    res.writeHead(200, { "content-type": "application/json", "set-cookie": "t3_session=leak" });
    return res.end(
      JSON.stringify({
        home: process.env.T3CODE_HOME,
        apiKey: process.env.PADDOCK_API_KEY,
        projectId: process.env.PADDOCK_PROJECT_ID,
        agentIdKey: process.env.PADDOCK_AGENT_ID_KEY ?? null,
        harness: process.env.PADDOCK_HARNESS ?? null,
        databaseUrl: process.env.DATABASE_URL ?? null,
        cookie: req.headers.cookie ?? null,
        host: req.headers.host,
        forwardedHost: req.headers["x-forwarded-host"],
        padcodeHeader: req.headers["x-padcode-anything"] ?? null,
        pid: process.pid,
      }),
    );
  }
  if (url.pathname.startsWith("/api/auth/websocket-ticket")) {
    const ticket = NodeCrypto.randomBytes(16).toString("hex");
    tickets.add(ticket);
    res.writeHead(200, { "content-type": "application/json" });
    return res.end(
      JSON.stringify({ ticket, expiresAt: new Date(Date.now() + 300_000).toISOString() }),
    );
  }
  res.writeHead(404);
  res.end();
});

server.on("upgrade", (req, socket) => {
  const url = new URL(req.url, "http://localhost");
  const ticket = url.searchParams.get("wsTicket");
  if (!authorized(req) || (ticket !== null && !tickets.has(ticket))) {
    socket.end("HTTP/1.1 401 Unauthorized\r\n\r\n");
    return;
  }
  const accept = NodeCrypto.createHash("sha1")
    .update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
    .digest("base64");
  socket.write(
    `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
  );
  let buffer = Buffer.alloc(0);
  socket.on("data", (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    // Short masked frames only (payload < 126 bytes), which is all the tests send.
    while (buffer.length >= 6) {
      const opcode = buffer[0] & 0x0f;
      const length = buffer[1] & 0x7f;
      if (buffer.length < 6 + length) return;
      const mask = buffer.subarray(2, 6);
      const payload = Buffer.from(
        buffer.subarray(6, 6 + length).map((byte, i) => byte ^ mask[i % 4]),
      );
      buffer = buffer.subarray(6 + length);
      if (opcode === 0x8) {
        socket.end(Buffer.from([0x88, 0]));
        return;
      }
      if (opcode === 0x1) {
        const reply = Buffer.from(`echo:${payload.toString("utf8")}:${process.pid}`);
        socket.write(Buffer.concat([Buffer.from([0x81, reply.length]), reply]));
      }
    }
  });
  socket.on("error", () => socket.destroy());
});

// A home named "...slow..." starts late, to stand in for a slow restore or start.
const delay = process.env.T3CODE_HOME?.includes("slow")
  ? Number(process.env.T3CODE_FAKE_DELAY_MS ?? 1500)
  : 0;
setTimeout(() => server.listen(Number(process.env.T3CODE_PORT), process.env.T3CODE_HOST), delay);
process.on("SIGTERM", () => {
  server.close();
  server.closeAllConnections();
  process.exit(0);
});
