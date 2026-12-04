// Plan §3.3: git status round trip through Paddock exec (what RoutingSpawner does per git call).
import { api } from "./paddock.mjs";
const [agentId, root, n = "30"] = process.argv.slice(2);
const samples = [];
for (let i = 0; i < Number(n); i++) {
  const t0 = performance.now();
  const r = await api.sandbox.exec(agentId, {
    command: ["git", "status", "--porcelain=v2", "--branch"],
    cwd: root,
  });
  samples.push(performance.now() - t0);
  if (r.exitCode !== 0) throw new Error(r.stderr);
}
samples.sort((a, b) => a - b);
const pct = (p) =>
  samples[Math.min(samples.length - 1, Math.floor((p / 100) * samples.length))].toFixed(0);
console.log(
  JSON.stringify({
    n: samples.length,
    p50ms: Number(pct(50)),
    p95ms: Number(pct(95)),
    maxms: Number(samples.at(-1).toFixed(0)),
  }),
);
