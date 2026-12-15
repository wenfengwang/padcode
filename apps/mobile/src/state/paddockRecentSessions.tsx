import { useAtomValue } from "@effect/atom-react";
import { useLive } from "@paddockai/react";
import { withRecentThread } from "@t3tools/client-runtime/paddock-recent-sessions";
import { Atom } from "effect/reactivity";
import { useEffect } from "react";
import { AppState } from "react-native";

import { appAtomRegistry } from "./atom-registry";
import { padcodeUserIdAtom } from "./padcodeAuthState";

const recentSessionsAtom = Atom.family((userId: string) =>
  Atom.make<ReadonlyArray<string>>([]).pipe(
    Atom.keepAlive,
    Atom.withLabel(`mobile-paddock-recent-sessions:${userId}`),
  ),
);

export function openRecentPaddockSession(threadId: string): void {
  const userId = appAtomRegistry.get(padcodeUserIdAtom);
  if (userId === null) return;
  const recent = recentSessionsAtom(userId);
  const current = appAtomRegistry.get(recent);
  const next = withRecentThread(current, threadId);
  if (next[0] !== current[0]) appAtomRegistry.set(recent, next);
}

function OpenSession({ sessionId }: { readonly sessionId: string }) {
  useLive(sessionId);
  return null;
}

export function PaddockRecentSessions({ userId }: { readonly userId: string }) {
  const recent = useAtomValue(recentSessionsAtom(userId));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- under memory pressure only the thread opened last stays live
  useEffect(() => {
    const subscription = AppState.addEventListener("memoryWarning", () => {
      const atom = recentSessionsAtom(userId);
      appAtomRegistry.set(atom, appAtomRegistry.get(atom).slice(0, 1));
    });
    return () => subscription.remove();
  }, [userId]);
  return recent.map((sessionId) => <OpenSession key={sessionId} sessionId={sessionId} />);
}
