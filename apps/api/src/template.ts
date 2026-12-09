// @effect-diagnostics nodeBuiltinImport:off
import * as NodeZlib from "node:zlib";

import type { ProjectHandle } from "@paddockai/server";
import * as Effect from "effect/Effect";

import { call } from "./paddock.ts";

export const TEMPLATE_NAME = "padcode";

const GH_VERSION = "2.106.1";
const GH_SHA256 = {
  amd64: "1bbab1a7006c882dcfb729ea48dd592958b0a681b38da26692018f941955266d",
  arm64: "b661012cb007e5bb27ddc95946c1a4280d266f93af0c99cae7623b7480b72024",
};

const document = `name: ${TEMPLATE_NAME}
description: Padcode agent
harness: claude-code
environment:
  setup: setup.sh
`;

const setupScript = `#!/bin/sh
set -eu
command -v gh >/dev/null 2>&1 && exit 0
case "$(uname -m)" in
  x86_64 | amd64) arch=amd64 sum=${GH_SHA256.amd64} ;;
  aarch64 | arm64) arch=arm64 sum=${GH_SHA256.arm64} ;;
  *) echo "gh: unsupported architecture $(uname -m)" >&2; exit 1 ;;
esac
name=gh_${GH_VERSION}_linux_$arch
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
curl -fsSL -o "$tmp/gh.tar.gz" "https://github.com/cli/cli/releases/download/v${GH_VERSION}/$name.tar.gz"
echo "$sum  $tmp/gh.tar.gz" | sha256sum -c - >/dev/null
tar -xzf "$tmp/gh.tar.gz" -C "$tmp"
if sudo -n true 2>/dev/null; then
  sudo install -m 0755 "$tmp/$name/bin/gh" /usr/local/bin/gh
else
  mkdir -p "$HOME/.local/bin"
  install -m 0755 "$tmp/$name/bin/gh" "$HOME/.local/bin/gh"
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

/** The template bundle as the Paddock CLI packs one: a gzip tar of the manifest and the template files. */
export const templateBundle = (): Uint8Array<ArrayBuffer> => {
  const files: Array<readonly [string, string, number]> = [
    [".paddock/bundle.json", JSON.stringify({ format: 1, template: "." }), 0o644],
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

const ensured = new Map<string, Promise<string>>();

/**
 * Makes this build's template the latest version of `padcode` in the project and returns its ref,
 * `padcode@N`. Paddock answers an upload whose content equals the latest version with that version,
 * so the upload is idempotent and safe to race; the ref is cached per project for this process.
 */
export const ensureTemplate = (project: ProjectHandle) =>
  call(() => {
    const cached = ensured.get(project.id);
    if (cached !== undefined) return cached;
    const pending = project.templates
      .createVersion(TEMPLATE_NAME, { bundle: templateBundle() })
      .then((created) => `${TEMPLATE_NAME}@${created.version.version}`);
    ensured.set(project.id, pending);
    pending.catch(() => ensured.delete(project.id));
    return pending;
  });

export const forgetTemplate = (project: ProjectHandle) =>
  Effect.sync(() => ensured.delete(project.id));
