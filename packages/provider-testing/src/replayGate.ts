import type * as Duration from "effect/Duration";

export interface ProviderReplayGate {
  readonly beforeEmit: (label: string | undefined, signal?: AbortSignal) => Promise<void>;
  readonly waitForReached: (label: string) => Promise<boolean>;
  readonly hasReached: (label: string) => boolean;
  readonly release: (label: string) => boolean;
  readonly releaseAll: () => void;
  /** Replay scenarios must advance TestClock by the recorded debounce after finish is armed. */
  readonly recordFinishArmed: (debounce: Duration.Input) => void;
  readonly finishArmedCount: () => number;
  readonly waitForFinishArmed: (seen: number) => Promise<Duration.Input>;
}
