import type { UserEvent } from "@t3tools/padcode-api/contract/events";
import type { VoiceConfig, VoiceConfigInput } from "@t3tools/padcode-api/contract/voice";
import { AsyncResult, Atom, type AtomRegistry } from "effect/reactivity";

const empty: VoiceConfig = { configured: false, provider: null, model: null, maskedKey: null };

interface Session {
  readonly userId: string;
  readonly lifetime: AbortController;
  reading: AbortController | null;
  saving: Promise<void> | null;
  unsubscribe: () => void;
}

export function createVoiceConfigStore(source: {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly fetch: (signal: AbortSignal) => Promise<VoiceConfig>;
  readonly save: (input: VoiceConfigInput, signal: AbortSignal) => Promise<VoiceConfig>;
  readonly remove: (signal: AbortSignal) => Promise<void>;
  readonly subscribe: (listener: {
    readonly onLoad: () => void;
    readonly onResume: () => void;
    readonly onEvent: (event: UserEvent) => void;
  }) => () => void;
}) {
  const { registry } = source;
  const configAtom = Atom.make<AsyncResult.AsyncResult<VoiceConfig | null, unknown>>(
    AsyncResult.success(null),
  ).pipe(Atom.keepAlive, Atom.withLabel("padcode-api:voice-config"));
  let session: Session | null = null;

  const publish = (config: VoiceConfig) => {
    const current = registry.get(configAtom);
    const previous = AsyncResult.isSuccess(current) ? current.value : null;
    if (
      previous?.configured === config.configured &&
      previous.provider === config.provider &&
      previous.model === config.model &&
      previous.maskedKey === config.maskedKey &&
      (!config.configured || (previous.configured && previous.revision === config.revision))
    )
      return;
    registry.set(configAtom, AsyncResult.success(config));
  };

  const refresh = async () => {
    const owner = session;
    if (!owner) return;
    owner.reading?.abort();
    const request = new AbortController();
    owner.reading = request;
    // A change can reach the stream before the corresponding PUT or DELETE answers.
    if (owner.saving) await owner.saving;
    if (request.signal.aborted) return;
    try {
      const config = await source.fetch(request.signal);
      if (!request.signal.aborted) publish(config);
    } catch (error) {
      if (!request.signal.aborted) registry.set(configAtom, AsyncResult.fail(error));
    } finally {
      if (owner.reading === request) owner.reading = null;
    }
  };

  const update = async (input: VoiceConfigInput | null) => {
    const owner = session;
    if (!owner) throw new Error("No one is signed in.");
    const { signal } = owner.lifetime;
    const interrupted = owner.reading !== null;
    owner.reading?.abort();
    owner.reading = null;
    const write = (owner.saving ?? Promise.resolve()).then(async () => {
      if (signal.aborted) throw new Error("The signed-in user changed.");
      const config =
        input === null
          ? await source.remove(signal).then(() => empty)
          : await source.save(input, signal);
      if (signal.aborted) throw new Error("The signed-in user changed.");
      publish(config);
    });
    owner.saving = write.catch(() => {
      if (interrupted && !signal.aborted && !owner.reading) void refresh();
    });
    return write;
  };

  const clear = () => {
    const previous = session;
    if (!previous) return;
    session = null;
    previous.unsubscribe();
    previous.reading?.abort();
    previous.lifetime.abort();
    registry.set(configAtom, AsyncResult.success(null));
  };

  const start = (userId: string) => {
    clear();
    const owner: Session = {
      userId,
      lifetime: new AbortController(),
      reading: null,
      saving: null,
      unsubscribe: () => {},
    };
    session = owner;
    registry.set(configAtom, AsyncResult.initial(true));
    const load = () => (owner === session ? refresh() : undefined);
    owner.unsubscribe = source.subscribe({
      onLoad: load,
      onResume: load,
      onEvent: (event) => (event.type === "voice.changed" ? load() : undefined),
    });
    if (!owner.reading) void load();
    return () => {
      if (session === owner) clear();
    };
  };

  return { configAtom, start, clear, refresh, update };
}
