import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { startFileDrag } from "./fileDrag.ts";

it.effect("never starts a native drag: no environment is hosted on this machine", () =>
  Effect.gen(function* () {
    assert.isFalse(
      yield* startFileDrag.handler({ environmentId: "agent", path: "/tmp/file.txt" }, undefined),
    );
  }),
);
