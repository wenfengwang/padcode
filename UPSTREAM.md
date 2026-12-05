# Upstream

Padcode is a hard fork of [T3 Code](https://github.com/pingdotgg/t3code) (`main` branch). The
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

## Divergences

Behavior Padcode changed on purpose. Keep it when porting upstream changes that touch it.

- **Response streaming.** Upstream offers only `paragraph` (the default) and `turn`, and dropped
  its token mode. Padcode adds `live`, its default, which delivers each assistant message's latest
  text at most every 100 ms (`apps/server/src/orchestration-v2/assistantStreaming.ts`). A saved
  `token` loads as `live`. To keep those updates cheap, the web client also splits streaming
  Markdown at headings whose only inline syntax is code spans, which upstream re-parses whole
  (`apps/web/src/components/chat/markdownStreamBlocks.ts`).
- **Inline code file chips.** Upstream turns any inline code that starts with `~/`, `./`, `../`,
  `/` or a drive letter into a file chip, so a folder such as `~/.config` on the agent's machine
  shows as a file. Padcode makes such a path a chip only when it has a line position or its last
  segment looks like a file: a name with an extension, a known extensionless name such as
  `Makefile`, a known dotfile such as `.bashrc` or `.env`, or `config` or `hosts` inside `.ssh`,
  `.kube` or `etc`. Any other dot-name, and a path with a trailing `/`, stays plain code
  (`inlineCodeFilePathCandidate` in `packages/shared/src/markdownLinks.ts`).

- **The working timer counts from the send.** Upstream counts a run's work from the send until
  the provider turn starts, then from the provider turn start (`startedAt`). The timer therefore
  restarts from 0 after a slow provider session start, such as a Paddock sandbox wake. Here a run
  counts from its `workStartedAt`, else from its `requestedAt`, and never from `startedAt`. The rule
  is `orchestrationV2RunWorkStartedAt` in `packages/contracts/src/orchestrationV2.ts`, with a SQL
  copy in `apps/server/src/orchestration-v2/ProjectionStore.ts`. The clients take the timer start
  only from that rule: `resolveThreadWorkingStartedAt` in
  `packages/client-runtime/src/state/models.ts` no longer falls back to the latest run's
  `startedAt`.

  A run that starts work later than it was requested sets `workStartedAt` to that moment. In
  `apps/server/src/orchestration-v2/Orchestrator.ts` this happens when a queued run leaves the
  queue and when a workspace preparation is retried. In
  `apps/server/src/orchestration-v2/ProviderRuntimeRecoveryService.ts` it happens when a prompt is
  sent again after a server restart.

  A wake run, such as a background-task notification, carries the previous run's work start only
  when no idle gap shows between the two runs (`wakeWorkStartedAt` in
  `apps/server/src/orchestration-v2/Orchestrator.ts`). There is no gap when the wake was requested
  before the previous run ended, when the thread still lists pending background work or an active
  subagent at the wake's request, or when the wake continues a run that a restart cut. Otherwise
  the wake counts from its own request. Upstream always carries the previous start. Paddock tasks
  are never reported as pending background work, so under that rule a 10-second Paddock wake hours
  after a finished turn would count those hours as work. Work whose record is cleared before its
  wake is created, such as a finished Claude background command or a PR watch whose checks
  settled, no longer shows at the wake, so such a wake after a gap counts from its own request.
  A prompt sent again after a restart keeps a work start it had inherited.

  The "Worked for" total of the latest finished turn counts from the same start to the run's
  `completedAt`, so it equals the timer's last value; upstream counts it from `startedAt`.
  `summarizeThreadRun` in `packages/client-runtime/src/state/threadExecution.ts` copies that start
  into `ThreadRunSummary.workStartedAt`, which the web and mobile timelines read. A wake turn's
  total therefore spans the work it continues, as its timer does. Earlier turns keep upstream's
  total, the span of their timeline entries.

- **Background work that outlives the session.** Upstream waits for a session's pending
  background work to finish before it releases the session to switch provider, start a fresh
  context or change worktree, because that work dies with the session. A Paddock session's
  background tasks run in Paddock's sandbox and keep running after Padcode releases the session.
  Its runtime sets `backgroundWorkOutlivesSession` (`packages/provider-core/src/server/ProviderAdapter.ts`),
  and `sessionHasBackgroundWork` in `apps/server/src/orchestration-v2/Orchestrator.ts` then reports
  no background work, so these changes go ahead at once. After the switch nothing watches the old
  Paddock session: its background work keeps running, but the turns it wakes are not shown.
