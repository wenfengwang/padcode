import { msg } from "gt-i18n";
import { MarkedText, translatableMessage } from "../errors/translatable.ts";
import { decodeRelayJwt } from "@t3tools/shared/relayJwt";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Atom, AtomRegistry } from "effect/reactivity";

const CLERK_TOKEN_EXPIRY_SKEW_MS = 5_000;
// Clerk retries a failed token request itself, but waits 3 s before the first
// retry and longer before each next one. A fresh request usually answers at
// once, so a slow read is replaced instead of waited out.
const CLERK_TOKEN_READ_TIMEOUT_MS = 4_000;
const CLERK_TOKEN_READ_ATTEMPTS = 3;

export interface ManagedRelaySession {
  readonly accountId: string;
  readonly readClerkToken: () => Effect.Effect<string | null, ManagedRelaySessionError>;
}

export interface ManagedRelaySessionInput {
  readonly accountId: string;
  readonly readClerkToken: () => Promise<string | null>;
}

interface ManagedRelaySessionControl {
  readonly updateReadClerkToken: (
    readClerkToken: ManagedRelaySessionInput["readClerkToken"],
  ) => void;
}

export interface ManagedRelayQueryEvent {
  readonly operation: "environments" | "devices" | "t3chat-link";
  readonly stage: "clerk-token" | "relay-request";
  readonly phase: "start" | "success" | "failure";
  readonly accountId: string;
  readonly environmentId?: string;
  readonly message?: string;
  readonly traceId?: string | null;
}

export class ManagedRelaySessionError extends Schema.TaggedError<ManagedRelaySessionError>()(
  "ManagedRelaySessionError",
  {
    message: Schema.String,
    i18nMessage: Schema.optionalKey(MarkedText),
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export const managedRelaySessionAtom = Atom.make<ManagedRelaySession | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("managed-relay:session"),
);

const managedRelaySessionControls = new WeakMap<ManagedRelaySession, ManagedRelaySessionControl>();

export function createManagedRelaySession(input: ManagedRelaySessionInput): ManagedRelaySession {
  let cachedToken: { readonly token: string; readonly expiresAtMillis: number } | null = null;
  let pendingToken: {
    readonly operation: Promise<string | null>;
    readonly startedAtMillis: number;
  } | null = null;
  let readClerkToken = input.readClerkToken;
  let tokenProviderGeneration = 0;

  const readCachedClerkToken = async (nowMillis: number): Promise<string | null> => {
    if (cachedToken && cachedToken.expiresAtMillis > nowMillis + CLERK_TOKEN_EXPIRY_SKEW_MS) {
      return cachedToken.token;
    }
    // A read that outlived its timeout is left running, since it still fills
    // the cache, but later readers start a fresh one instead of joining it.
    if (pendingToken && nowMillis - pendingToken.startedAtMillis < CLERK_TOKEN_READ_TIMEOUT_MS) {
      return await pendingToken.operation;
    }

    const operationGeneration = tokenProviderGeneration;
    const operation = readClerkToken().then((token) => {
      if (operationGeneration !== tokenProviderGeneration) {
        return token;
      }
      if (!token) {
        cachedToken = null;
        return null;
      }
      const expiresAtSeconds = Effect.runSync(
        decodeRelayJwt(token).pipe(
          Effect.map((claims) => claims.exp),
          Effect.orElseSucceed(() => undefined),
        ),
      );
      cachedToken =
        typeof expiresAtSeconds === "number"
          ? { token, expiresAtMillis: expiresAtSeconds * 1_000 }
          : null;
      return token;
    });
    const pending = { operation, startedAtMillis: nowMillis };
    pendingToken = pending;
    try {
      return await operation;
    } finally {
      if (pendingToken === pending) {
        pendingToken = null;
      }
    }
  };

  const session: ManagedRelaySession = {
    accountId: input.accountId,
    readClerkToken: Effect.fn("clientRuntime.managedRelaySession.readClerkToken")(function* () {
      for (let attempt = 0; attempt < CLERK_TOKEN_READ_ATTEMPTS; attempt += 1) {
        const nowMillis = yield* Clock.currentTimeMillis;
        const token = yield* Effect.tryPromise({
          try: () => readCachedClerkToken(nowMillis),
          catch: (cause) =>
            new ManagedRelaySessionError({
              ...translatableMessage(msg("Could not obtain the T3 Connect session token.")),
              cause,
            }),
        }).pipe(Effect.timeoutOption(CLERK_TOKEN_READ_TIMEOUT_MS));
        if (Option.isSome(token)) return token.value;
      }
      return yield* new ManagedRelaySessionError(
        translatableMessage(msg("Timed out obtaining the T3 Connect session token.")),
      );
    }),
  };
  managedRelaySessionControls.set(session, {
    updateReadClerkToken: (nextReadClerkToken) => {
      readClerkToken = nextReadClerkToken;
      tokenProviderGeneration += 1;
      pendingToken = null;
    },
  });
  return session;
}

export function setManagedRelaySession(
  registry: AtomRegistry.AtomRegistry,
  input: ManagedRelaySessionInput | null,
): void {
  const current = registry.get(managedRelaySessionAtom);
  if (input === null) {
    if (current !== null) {
      registry.set(managedRelaySessionAtom, null);
    }
    return;
  }
  if (current?.accountId === input.accountId) {
    const control = managedRelaySessionControls.get(current);
    if (control) {
      // Clerk can replace its token reader during routine same-account refreshes.
      // Keep the session stable so those refreshes do not invalidate queries or reconnect leases.
      control.updateReadClerkToken(input.readClerkToken);
      return;
    }
  }
  registry.set(managedRelaySessionAtom, createManagedRelaySession(input));
}

export function managedRelayAccountChanges(
  registry: AtomRegistry.AtomRegistry,
): Stream.Stream<string | null> {
  return AtomRegistry.toStream(registry, managedRelaySessionAtom).pipe(
    Stream.map((session) => session?.accountId ?? null),
    Stream.changes,
    Stream.drop(1),
  );
}
