// @effect-diagnostics nodeBuiltinImport:off
import * as NodeZlib from "node:zlib";

import { PaddockError, type ProjectHandle } from "@paddockai/server";

import { call } from "./paddock.ts";

export const TEMPLATE_NAME = "padcode";

const GH_VERSION = "2.106.1";
const GH_SHA256 = {
  amd64: "1bbab1a7006c882dcfb729ea48dd592958b0a681b38da26692018f941955266d",
  arm64: "b661012cb007e5bb27ddc95946c1a4280d266f93af0c99cae7623b7480b72024",
};
const RG_VERSION = "16.0.0";
const RG_SHA256 = {
  x86_64: "54268ab4643c00a290a29b0086066d64b3f56236dd805ec64629a86f9bd29fd0",
  aarch64: "374f1886be881e8e8683d7107278f7af1b6017fda75eb97de71f5783f42b0110",
};

const document = `name: ${TEMPLATE_NAME}
description: Padcode agent
harness: claude-code
environment:
  setup: setup.sh
`;

const setupScript = `#!/bin/sh
set -eu
need_gh=true
need_rg=true
case "$(gh --version 2>/dev/null || true)" in
  "gh version ${GH_VERSION} "*) need_gh=false ;;
esac
case "$(rg --version 2>/dev/null || true)" in
  "ripgrep ${RG_VERSION} "*) need_rg=false ;;
esac
[ "$need_gh" = true ] || [ "$need_rg" = true ] || exit 0
for tool in curl sha256sum tar install; do
  command -v "$tool" >/dev/null 2>&1 || { echo "setup: $tool is missing" >&2; exit 1; }
done
if [ -w /usr/local/bin ]; then
  as_root=""
elif sudo -n true 2>/dev/null; then
  as_root=sudo
else
  echo "setup: /usr/local/bin is not writable and sudo is not available" >&2
  exit 1
fi
case "$(uname -m)" in
  x86_64 | amd64) gh_arch=amd64 gh_sum=${GH_SHA256.amd64} rg_arch=x86_64 rg_sum=${RG_SHA256.x86_64} ;;
  aarch64 | arm64) gh_arch=arm64 gh_sum=${GH_SHA256.arm64} rg_arch=aarch64 rg_sum=${RG_SHA256.aarch64} ;;
  *) echo "setup: unsupported architecture $(uname -m)" >&2; exit 1 ;;
esac
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
if [ "$need_gh" = true ]; then
  name=gh_${GH_VERSION}_linux_$gh_arch
  curl -fsSL -o "$tmp/gh.tar.gz" "https://github.com/cli/cli/releases/download/v${GH_VERSION}/$name.tar.gz"
  echo "$gh_sum  $tmp/gh.tar.gz" | sha256sum -c - >/dev/null
  tar -xzf "$tmp/gh.tar.gz" -C "$tmp"
  $as_root install -m 0755 "$tmp/$name/bin/gh" /usr/local/bin/gh
fi
if [ "$need_rg" = true ]; then
  name=ripgrep-${RG_VERSION}-$rg_arch-unknown-linux-musl
  curl -fsSL -o "$tmp/rg.tar.gz" "https://github.com/BurntSushi/ripgrep/releases/download/${RG_VERSION}/$name.tar.gz"
  echo "$rg_sum  $tmp/rg.tar.gz" | sha256sum -c - >/dev/null
  tar -xzf "$tmp/rg.tar.gz" -C "$tmp"
  $as_root install -m 0755 "$tmp/$name/rg" /usr/local/bin/rg
fi
`;

const encoder = new TextEncoder();

const tarHeader = (name: string, size: number, mode: number) => {
  const header = new Uint8Array(512);
  const put = (offset: number, length: number, text: string) =>
    header.set(encoder.encode(text).subarray(0, length), offset);
  const octal = (offset: number, length: number, value: number) =>
    put(offset, length, `${value.toString(8).padStart(length - 1, "0")}\0`);
  put(0, 100, name);
  octal(100, 8, mode);
  octal(108, 8, 0);
  octal(116, 8, 0);
  octal(124, 12, size);
  octal(136, 12, 0);
  put(148, 8, "        ");
  put(156, 1, "0");
  put(257, 6, "ustar\0");
  put(263, 2, "00");
  const sum = header.reduce((total, byte) => total + byte, 0);
  put(148, 8, `${sum.toString(8).padStart(6, "0")}\0 `);
  return header;
};

export const templateBundle = (): Uint8Array<ArrayBuffer> => {
  const files: Array<readonly [string, string, number]> = [
    ["paddock.yaml", document, 0o644],
    ["setup.sh", setupScript, 0o755],
  ];
  const parts: Array<Uint8Array> = [];
  for (const [name, text, mode] of files) {
    const data = encoder.encode(text);
    parts.push(
      tarHeader(name, data.length, mode),
      data,
      new Uint8Array((512 - (data.length % 512)) % 512),
    );
  }
  parts.push(new Uint8Array(1024));
  return new Uint8Array(NodeZlib.gzipSync(Buffer.concat(parts)));
};

/**
 * Brings an agent's directory to `version` of the template, run in its sandbox: Paddock tags the
 * version there, and a push to `main` puts the merge into effect. A failure changes nothing.
 */
export const upgradeScript = (version: number) => `set -e
exec 2>&1
cd ~/.paddock
tag=template-${version}
waited=0
until git rev-parse -q --verify "refs/tags/$tag" >/dev/null; do
  if [ "$waited" -ge 60 ]; then
    echo "Version ${version} has not reached this server yet. Try again in ten minutes."
    exit 1
  fi
  waited=$((waited + 1))
  sleep 1
done
setup=$(mktemp)
trap 'rm -f "$setup"' EXIT
git show "$tag:setup.sh" >"$setup"
sh "$setup"
before=$(git rev-parse HEAD)
unchanged() {
  echo "Nothing was changed. Ask the agent to merge $tag in ~/.paddock."
  exit 1
}
git merge --no-edit "$tag" || {
  git merge --abort 2>/dev/null || true
  unchanged
}
git push || {
  git reset --quiet --keep "$before"
  unchanged
}
`;

export interface TemplateRef {
  readonly name: string;
  readonly version: number;
}

const refString = (ref: TemplateRef) => `${ref.name}@${ref.version}`;

const ensured = new Map<string, Promise<TemplateRef>>();

const ensure = (project: ProjectHandle) => {
  const cached = ensured.get(project.id);
  if (cached !== undefined) return cached;
  const pending = project.templates
    .createVersion(TEMPLATE_NAME, { bundle: templateBundle() })
    .then((created) => ({ name: TEMPLATE_NAME, version: created.version.version }));
  ensured.set(project.id, pending);
  pending.catch(() => {
    if (ensured.get(project.id) === pending) ensured.delete(project.id);
  });
  return pending;
};

const templateMissing = (error: unknown) =>
  PaddockError.is(error) &&
  (error.status === 404 || ("field" in error.details && error.details.field === "template"));

export const ensureTemplate = (project: ProjectHandle) => call(() => ensure(project));

export const withTemplate = <A>(
  project: ProjectHandle,
  use: (ref: string, signal: AbortSignal) => Promise<A>,
) =>
  call(async (signal) => {
    const cached = ensure(project);
    try {
      return await use(refString(await cached), signal);
    } catch (error) {
      if (!templateMissing(error)) throw error;
      if (ensured.get(project.id) === cached) ensured.delete(project.id);
      return await use(refString(await ensure(project)), signal);
    }
  });
