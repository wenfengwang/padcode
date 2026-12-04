# Upstream

Paddock Code is a hard fork of [T3 Code](https://github.com/pingdotgg/t3code) (`main` branch). The
upstream repository is never merged into this one, and this one is never rebased onto it. We review
upstream commits from time to time and port the changes we want by hand. Otherwise the two evolve
independently.

Last reviewed upstream commit: `b77fb7ebacbd072d36705ab280475ad1cefb90ac` (2026-12-04)

That commit is where this repository diverged from upstream (the merge base with upstream `main`).

## Reviewing upstream

1. Fetch upstream `main` into a temporary ref. Do not add a permanent remote.

   ```sh
   git fetch https://github.com/pingdotgg/t3code.git main:refs/tmp/upstream-main
   ```

2. List what changed since the last review:

   ```sh
   git log --oneline <last reviewed sha>..refs/tmp/upstream-main
   ```

3. For each change worth taking, port it by hand in a normal pull request (cherry-pick a single
   commit if it applies cleanly, otherwise rewrite it). Say which upstream commit it came from in
   the commit message.
4. Update the "Last reviewed upstream commit" line above to the newest upstream commit you
   reviewed, with its date, in the same or a follow-up pull request.
5. Delete the temporary ref: `git update-ref -d refs/tmp/upstream-main`.
