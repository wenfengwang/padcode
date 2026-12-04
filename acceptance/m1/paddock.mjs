// Paddock-side assertions for the milestone 1 acceptance run.
// Uses the vendored server SDK; credentials only from PADDOCK_API_KEY / PADDOCK_BASE_URL.
import * as NodeModule from "node:module";
const require = NodeModule.createRequire(
  new URL("../../packages/provider-paddock/package.json", import.meta.url),
);
const { Paddock } = await import(require.resolve("@paddockai/server"));

export const api = new Paddock({
  apiKey: process.env.PADDOCK_API_KEY,
  baseUrl: process.env.PADDOCK_BASE_URL,
});

export async function exec(agentId, script, timeoutSeconds = 120) {
  return api.sandbox.exec(agentId, { command: ["bash", "-lc", script], timeoutSeconds });
}

/** Every event of a session's view (or the agent's when sessionId is undefined), oldest first. */
export async function sessionEvents(agentId, sessionId, types) {
  const out = [];
  for await (const page of api.agents.eventPages(agentId, {
    session: sessionId,
    after: 0,
    limit: 1000,
    ...(types ? { types } : {}),
  }))
    out.push(...page.data);
  return out;
}

export async function sessionsByKey(agentId, key) {
  const found = [];
  for await (const s of api.sessions.list(agentId, { limit: 200 }))
    if (s.key === key) found.push(s);
  return found;
}

/** Counts of message kinds, turns and stops of one session. */
export async function sessionSummary(agentId, sessionId) {
  const events = await sessionEvents(agentId, sessionId);
  const count = (pred) => events.filter(pred).length;
  return {
    userText: count((e) => e.type === "message.queued" && e.data?.message?.kind === "user.text"),
    userStop: count((e) => e.type === "message.queued" && e.data?.message?.kind === "user.stop"),
    turnsStarted: count((e) => e.type === "session.turn.started"),
    turnsEnded: events.filter((e) => e.type === "session.turn.ended").map((e) => e.data.outcome),
    accepted: events
      .filter((e) => e.type === "message.accepted")
      .map((e) => ({ messageId: e.data.messageId, turnId: e.turnId })),
    queued: events
      .filter((e) => e.type === "message.queued")
      .map((e) => ({
        id: e.data.message.id,
        kind: e.data.message.kind,
        text: e.data.message.content?.text,
      })),
    questions: events
      .filter((e) => e.type.startsWith("session.question."))
      .map((e) => ({ type: e.type, id: e.id, data: e.data })),
    models: events.filter((e) => e.type === "session.config.applied").map((e) => e.data.changes),
    events,
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [cmd, ...args] = process.argv.slice(2);
  const result =
    cmd === "summary"
      ? await sessionSummary(args[0], args[1])
      : cmd === "sessions"
        ? await sessionsByKey(args[0], args[1])
        : cmd === "exec"
          ? await exec(args[0], args.slice(1).join(" "))
          : cmd === "agent"
            ? await api.agents.get(args[0])
            : cmd === "list-sessions"
              ? await (async () => {
                  const o = [];
                  for await (const s of api.sessions.list(args[0]))
                    o.push({ id: s.id, key: s.key, cwd: s.cwd, running: s.running });
                  return o;
                })()
              : undefined;
  if (result && result.events) delete result.events;
  console.log(JSON.stringify(result, null, 2));
}
