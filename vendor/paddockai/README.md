# Vendored Paddock SDK tarballs

`@paddockai/server` 0.1.0 is not on npm yet (npm has 0.0.17), so `packages/provider-paddock` depends on
`npm pack` tarballs built from paddock `sdk/js` at main `7e40403e31da67e2de5e340945eda0a293c5aa71`:

- `paddockai-server-0.1.0.tgz` (`sdk/js/packages/server`, which bundles the private `@paddockai/wire`)
- `paddockai-client-0.1.0.tgz` (`sdk/js/packages/client`; not used by the server, kept for parity)

Rebuild them from a newer paddock commit (on the build VM, never locally):

```sh
git -C ~/src/paddock archive --format=tar origin/main sdk/js | ssh vm 'mkdir -p sdk && tar x -C sdk'
cd sdk/sdk/js && pnpm install --frozen-lockfile && pnpm -r --filter @paddockai/wire --filter @paddockai/server --filter @paddockai/client build
(cd packages/server && pnpm pack --pack-destination <repo>/vendor/paddockai)
(cd packages/client && pnpm pack --pack-destination <repo>/vendor/paddockai)
pnpm install   # in this repo: refreshes the tarball integrity in pnpm-lock.yaml
```

## Switching to npm once 0.1.0 is published

1. In `packages/provider-paddock/package.json` replace
   `"@paddockai/server": "file:../../vendor/paddockai/paddockai-server-0.1.0.tgz"` with `"@paddockai/server": "^0.1.0"`.
2. Run `pnpm install` to update `pnpm-lock.yaml`.
3. Delete `vendor/paddockai/` and the `COPY vendor` line of the Dockerfile if it has one.
