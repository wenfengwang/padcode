import { type WorktreeLayoutCommand } from "@t3tools/contracts";

export interface WorktreeLayoutApprovalRequest {
  /** Names this request, so an answer reaches only the request whose commands were on screen. */
  readonly id: number;
  readonly projectTitle: string;
  /** The commands that need approval, with the exact text that will be approved. */
  readonly commands: ReadonlyArray<WorktreeLayoutCommand>;
}

/** `open` goes false on an answer while `request` stays, so the closing dialog keeps its text. */
export interface WorktreeLayoutApprovalState {
  readonly request: WorktreeLayoutApprovalRequest | null;
  readonly open: boolean;
}

let state: WorktreeLayoutApprovalState = { request: null, open: false };
let resolvePending: ((approved: boolean) => void) | null = null;
const listeners = new Set<() => void>();

function publish(next: WorktreeLayoutApprovalState): void {
  state = next;
  for (const listener of listeners) listener();
}

export function readWorktreeLayoutApprovalState(): WorktreeLayoutApprovalState {
  return state;
}

/** Only the dialog host subscribes; when it unmounts, an open question resolves as declined. */
export function subscribeWorktreeLayoutApprovalHost(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    if (!listeners.delete(listener) || listeners.size > 0) return;
    if (state.request !== null) respondToWorktreeLayoutApproval(state.request.id, false);
  };
}

/** Answers the request `requestId` names. An answer to one that was since replaced is dropped. */
export function respondToWorktreeLayoutApproval(requestId: number, approved: boolean): void {
  if (state.request?.id !== requestId) return;
  const resolve = resolvePending;
  resolvePending = null;
  if (state.open) publish({ ...state, open: false });
  resolve?.(approved);
}
