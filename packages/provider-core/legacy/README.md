# Provider-core server logic kept unwired

These files were deleted from `src/server` when the old T3 server went away, only because
nothing called them any more. They are design that Padcode keeps: what the server knew about
a harness run, not how it drove the harness process. They are restored here unchanged.

They still import modules that were deleted with the host-side harness driver
(`src/server/IdAllocator.ts` for ID derivation, `src/server/ProviderAdapter.ts` for
`ProviderAdapterV2RuntimePolicy` and `ProviderAdapterFailureReason`), so they do not build
as they are: their relative imports (`./IdAllocator.ts`, `./ProviderAdapter.ts`) and the
tests' `@t3tools/provider-core/server/*` imports no longer resolve. This directory is therefore excluded from the provider-core typecheck, lint,
knip and tests. Bring a file back into `src/server` when it is wired onto Paddock, together
with whatever replaces those imports.

- `server/failure.ts` (+ test): turns harness exits and errors (request too large, an
  OpenCode `/goal` that is too long, a spent handoff budget) into user-facing turn outcomes.
- `server/runtimeInstructions.ts` (+ test): the runtime block of the agent's system prompt,
  including how to link a pull request it opens to the thread and the list of a
  multi-folder thread's folders.
- `server/subagentProjection.ts` (+ test): projects a provider's subagents into child
  threads: titles, conversation artifacts, a note when the provider ran a different model
  than requested, and the provider's stop reason.
