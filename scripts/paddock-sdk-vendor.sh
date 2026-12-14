#!/usr/bin/env bash
set -euo pipefail

checkout="$(cd "${1:?usage: $0 <paddock-checkout>}" && pwd)"
repo="$(cd "$(dirname "$0")/.." && pwd)"
sdk="$checkout/sdk/js"
out="$repo/vendor/paddockai"
packages=(client react react-dom server)

clean() {
  if [ -n "$(git -C "$checkout" status --porcelain --untracked-files=no)" ]; then
    echo "$checkout has uncommitted changes" >&2
    exit 1
  fi
}

clean
(cd "$sdk" && pnpm install --frozen-lockfile && pnpm -r --filter "./packages/*" build)
clean

pack="$(mktemp -d)"
trap 'rm -rf "$pack"' EXIT
for name in "${packages[@]}"; do
  pnpm --dir "$sdk/packages/$name" pack --pack-destination "$pack" >/dev/null
done

rm -f "$out"/*.tgz
mkdir -p "$out"
cp "$pack"/*.tgz "$out"/
git -C "$checkout" log -1 --format='%H %cs' >"$out/PIN"

ls -l "$out"
