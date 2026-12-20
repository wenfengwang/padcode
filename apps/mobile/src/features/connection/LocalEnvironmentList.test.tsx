import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const harness = vi.hoisted(() => ({
  directory: null as unknown,
  status: "signedIn",
  refreshAgents: vi.fn(),
}));

vi.mock("react-native", () => ({
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock("@effect/atom-react", () => ({ useAtomValue: () => harness.directory }));
vi.mock("../../state/padcodeAuthState", () => ({
  usePadcodeAuth: () => ({ status: harness.status }),
}));
vi.mock("../../state/agents", () => ({
  agentDirectoryAtom: "agent-directory",
  refreshAgents: harness.refreshAgents,
}));
vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <p>{children}</p>,
}));
vi.mock("../../components/ui/Button", () => ({
  Button: ({ label, onPress }: { label: string; onPress: () => void }) => (
    <button onClick={onPress}>{label}</button>
  ),
}));
vi.mock("../layout/workspace/useSelectWorkspaceTab", () => ({
  useOpenServerSessions: () => vi.fn(),
}));
vi.mock("./ConnectionEnvironmentRow", () => ({ ConnectionEnvironmentRow: () => null }));

import { LocalEnvironmentList } from "./LocalEnvironmentList";

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  root = createRoot(container);
  harness.refreshAgents.mockReset();
  harness.status = "signedIn";
});

afterEach(() => {
  act(() => root.unmount());
});

const show = () =>
  act(() =>
    root.render(
      <LocalEnvironmentList
        environments={[]}
        expandedId={null}
        onToggle={() => {}}
        connectionReadOnly={false}
        onReconnect={() => {}}
        onRemove={() => {}}
        onSetEnabled={() => {}}
        onUpdate={async () => AsyncResult.success(undefined)}
        opensDetails
      />,
    ),
  );

it("explains that + opens Paddock sign-in when signed out", () => {
  harness.status = "signedOut";
  harness.directory = AsyncResult.success([]);
  show();
  expect(container.textContent).toContain("sign in with Paddock");
  expect(container.textContent).not.toContain("No servers yet");
});

it("says No agents yet only once the agent list is read and empty", () => {
  harness.directory = AsyncResult.initial(true);
  show();
  expect(container.textContent).toContain("Loading servers…");
  expect(container.textContent).not.toContain("No servers yet");

  harness.directory = AsyncResult.failure(Cause.fail(new Error("Padcode API is unreachable")));
  show();
  expect(container.textContent).toContain("Could not load servers");
  expect(container.textContent).toContain("Padcode API is unreachable");
  expect(container.textContent).not.toContain("No servers yet");
  act(() =>
    [...container.querySelectorAll("button")].find((b) => b.textContent === "Retry")!.click(),
  );
  expect(harness.refreshAgents).toHaveBeenCalledOnce();

  harness.directory = AsyncResult.success([{ environmentId: "agt_1" }]);
  show();
  expect(container.textContent).toContain("Loading servers…");

  harness.directory = AsyncResult.success([]);
  show();
  expect(container.textContent).toContain("No servers yet");
  expect(container.textContent).not.toContain("Could not load servers");
});
