import * as Effect from "effect/Effect";
import { Atom } from "effect/reactivity";

import { fetchVoiceConfig, fetchVoiceModels, toPadcodeApiError } from "../padcodeApi";
import { padcodeUserIdAtom } from "./padcodeAuthState";

export const voiceConfigAtom = Atom.make((get) =>
  get(padcodeUserIdAtom) === null
    ? Effect.succeed(null)
    : Effect.tryPromise({ try: fetchVoiceConfig, catch: toPadcodeApiError }),
).pipe(Atom.withLabel("padcode-api:voice-config"));

export const voiceModelsAtom = Atom.family((openRouter: boolean) =>
  Atom.make(
    openRouter
      ? Effect.tryPromise({ try: fetchVoiceModels, catch: toPadcodeApiError })
      : Effect.succeed(null),
  ).pipe(Atom.withLabel("padcode-api:voice-models")),
);
