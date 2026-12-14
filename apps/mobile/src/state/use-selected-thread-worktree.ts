import { useAtomValue } from "@effect/atom-react";
import { Atom } from "effect/reactivity";

import { useSelectedThreadWorktreePath } from "./use-thread-detail";
import { useThreadSelection } from "./use-thread-selection";
import { sessionCwdAtom } from "./paddockSessions";
import { resolvePreferredThreadWorktreePath } from "../features/terminal/terminalLaunchContext";

const NO_CWD_ATOM = Atom.make<string | null>(null);

export function useSelectedThreadWorktree() {
  const { selectedThread } = useThreadSelection();
  const detailWorktreePath = useSelectedThreadWorktreePath();

  const selectedThreadWorktreePath = resolvePreferredThreadWorktreePath({
    threadShellWorktreePath: selectedThread?.worktreePath ?? null,
    threadDetailWorktreePath: detailWorktreePath,
  });

  const selectedThreadCwd = useAtomValue(
    selectedThread === null
      ? NO_CWD_ATOM
      : sessionCwdAtom(selectedThread.environmentId, selectedThread.id),
  );

  return { selectedThreadWorktreePath, selectedThreadCwd };
}
