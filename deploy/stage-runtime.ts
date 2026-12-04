// Stages the server's runtime-external dependencies (node-pty, playwright-core, @cursor/sdk, ...)
// into a standalone node_modules for the container image, the way scripts/build-cli-archive.ts
// does for the CLI archive. The bundle in apps/server/dist inlines everything else.
//
// Usage (in the Docker build stage, after `pnpm install` and the build):
//   node deploy/stage-runtime.ts <outDir>
// Then run `pnpm install --prod` in <outDir>.
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";

import { selectCliRuntimeExternalDependencies } from "../scripts/lib/cli-external-packages.ts";

const repoRoot = NodePath.resolve(import.meta.dirname, "..");
const outDir = NodePath.resolve(process.argv[2] ?? "");
if (!process.argv[2]) throw new Error("usage: node deploy/stage-runtime.ts <outDir>");

const requireFromServer = NodeModule.createRequire(
  NodePath.join(repoRoot, "apps/server/package.json"),
);
const YAML = requireFromServer("yaml") as { parse(text: string): any };

const readJson = (file: string) => JSON.parse(NodeFS.readFileSync(file, "utf8"));
const rootPackage = readJson(NodePath.join(repoRoot, "package.json"));
const serverPackage = readJson(NodePath.join(repoRoot, "apps/server/package.json"));
const workspace = YAML.parse(
  NodeFS.readFileSync(NodePath.join(repoRoot, "pnpm-workspace.yaml"), "utf8"),
);
const catalog: Record<string, string> = workspace.catalog ?? {};

const resolveCatalog = (deps: Record<string, string>): Record<string, string> =>
  Object.fromEntries(
    Object.entries(deps).map(([name, spec]) => {
      if (typeof spec !== "string" || !spec.startsWith("catalog:")) return [name, spec];
      const key = spec.slice("catalog:".length).trim();
      const selector = name.split(">").at(-1) ?? name;
      const at = selector.indexOf("@", 1);
      const pkg = at === -1 ? selector : selector.slice(0, at);
      const resolved = catalog[key || pkg];
      if (!resolved) throw new Error(`cannot resolve ${name}: ${spec}`);
      return [name, resolved];
    }),
  );

const serverDeps = resolveCatalog(serverPackage.dependencies);
const fffVersion = serverDeps["@ff-labs/fff-node"];
const dependencies: Record<string, string> = {
  ...selectCliRuntimeExternalDependencies(serverDeps),
  // fff loads its platform binary from a sibling package (linux x64 glibc in this image).
  ...(fffVersion ? { "@ff-labs/fff-bin-linux-x64-gnu": fffVersion } : {}),
};

const patchName = (key: string) => {
  const at = key.lastIndexOf("@");
  return at > 0 ? key.slice(0, at) : key;
};
const patchedDependencies = Object.fromEntries(
  Object.entries((workspace.patchedDependencies ?? {}) as Record<string, string>).filter(([key]) =>
    Object.hasOwn(dependencies, patchName(key)),
  ),
);

NodeFS.mkdirSync(outDir, { recursive: true });
NodeFS.writeFileSync(
  NodePath.join(outDir, "package.json"),
  `${JSON.stringify(
    {
      name: "t3-runtime",
      version: serverPackage.version,
      private: true,
      packageManager: rootPackage.packageManager,
      dependencies,
    },
    null,
    2,
  )}\n`,
);

const stageWorkspace: Record<string, unknown> = {
  supportedArchitectures: { os: ["linux"], cpu: ["x64"], libc: ["glibc"] },
  nodeLinker: "hoisted",
  overrides: resolveCatalog(workspace.overrides ?? {}),
  ...(workspace.allowBuilds ? { allowBuilds: workspace.allowBuilds } : {}),
  ...(workspace.minimumReleaseAgeExclude
    ? { minimumReleaseAgeExclude: workspace.minimumReleaseAgeExclude }
    : {}),
  ...(Object.keys(patchedDependencies).length > 0 ? { patchedDependencies } : {}),
};
NodeFS.writeFileSync(NodePath.join(outDir, "pnpm-workspace.yaml"), JSON.stringify(stageWorkspace));
if (Object.keys(patchedDependencies).length > 0) {
  NodeFS.cpSync(NodePath.join(repoRoot, "patches"), NodePath.join(outDir, "patches"), {
    recursive: true,
  });
}
console.log(`[stage-runtime] ${Object.keys(dependencies).join(", ")}`);
