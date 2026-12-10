import { ThreadId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  resumed: [] as string[],
  applied: [] as unknown[],
  errors: [] as Array<string | null>,
}));

vi.mock(import("../../padcodeApi"), async (importOriginal) => ({
  ...(await importOriginal()),
  resumeFollowUpQueue: async (sessionId: string) => {
    state.resumed.push(sessionId);
    return { sessionId, revision: 1, held: false, messages: [] };
  },
}));

vi.mock(import("../../state/followUpQueue"), async (importOriginal) => ({
  ...(await importOriginal()),
  updateFollowUpQueue: async (call: Promise<unknown>) => {
    const queue = await call;
    state.applied.push(queue);
    return queue as never;
  },
}));

import { render } from "../../../test/render";
import { useComposerResume } from "./useComposerResume";

const thread = ThreadId.make("ses_resume");

function ResumeButton(props: { readonly canResume: boolean }) {
  const { onResume } = useComposerResume({
    routeThreadKey: "agt_a:ses_resume",
    currentRouteThreadKeyRef: { current: "agt_a:ses_resume" },
    activeThread: { id: thread } as never,
    canResume: props.canResume,
    isSendBusy: false,
    threadDetailLoading: false,
    activeEnvironmentUnavailable: false,
    scrollToEnd: () => undefined,
    setThreadError: (_, error) => state.errors.push(error),
  });
  return (
    <button type="button" onClick={() => void onResume()}>
      Resume
    </button>
  );
}

it("resumes the held follow-up queue on the Padcode API and shows its answer", async () => {
  await using screen = await render(<ResumeButton canResume />);
  await screen.getByRole("button", { name: "Resume" }).click();
  await vi.waitFor(() => expect(state.applied).toHaveLength(1));
  expect(state.resumed).toEqual(["ses_resume"]);
  expect(state.applied[0]).toEqual({
    sessionId: "ses_resume",
    revision: 1,
    held: false,
    messages: [],
  });
  expect(state.errors).toEqual([null]);
});

it("does nothing while the queue is not held", async () => {
  state.resumed.length = 0;
  await using screen = await render(<ResumeButton canResume={false} />);
  await screen.getByRole("button", { name: "Resume" }).click();
  expect(state.resumed).toEqual([]);
});
