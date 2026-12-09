import * as Effect from "effect/Effect";
import { Atom } from "effect/reactivity";

import { fetchGitHubStatus, toPadcodeApiError } from "../padcodeApi";

export const gitHubStatusAtom = Atom.make(
  Effect.tryPromise({ try: fetchGitHubStatus, catch: toPadcodeApiError }),
).pipe(Atom.withLabel("padcode-api:github-status"));
