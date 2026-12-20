import { EnvironmentId } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

interface PressableProps {
  readonly children?: ReactNode;
  readonly accessibilityLabel?: string;
  readonly disabled?: boolean;
  readonly onPress?: () => void;
}

vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  Pressable: ({ children, accessibilityLabel, disabled, onPress }: PressableProps) => (
    <button aria-label={accessibilityLabel} disabled={disabled} onClick={onPress}>
      {children}
    </button>
  ),
}));
const sandbox = vi.hoisted(() => ({ status: null as unknown, role: "owner" }));
const SANDBOX_STATUS = vi.hoisted(() => ({ atom: "sandbox-status" }));
vi.mock("@effect/atom-react", () => ({
  useAtomValue: (atom: unknown) =>
    atom === SANDBOX_STATUS
      ? sandbox.status
      : atom === "entry"
        ? { agent: { role: sandbox.role } }
        : null,
}));
vi.mock("../../state/server", () => ({
  serverEnvironment: { configValueAtom: () => null },
}));
vi.mock("../../state/presentation", () => ({
  environmentPresentations: { presentationAtom: () => null },
}));
vi.mock("./ConnectionDiagnosisDetails", () => ({
  ConnectionDiagnosisDetails: () => null,
  useConnectionDiagnosis: () => ({ diagnosis: null, state: { attempt: 0 } }),
}));
vi.mock("./ConnectionTraceId", () => ({ ConnectionTraceId: () => null }));
vi.mock("./ConnectionStatusDot", () => ({
  ConnectionStatusDot: () => null,
  sandboxToneDotState: () => null,
}));
vi.mock("../../state/agents", () => ({
  agentEntryAtom: () => "entry",
  agentSandboxStatusAtom: () => SANDBOX_STATUS,
}));
vi.mock("../../components/EnvironmentMachineSymbol", () => ({
  EnvironmentMachineSymbol: () => null,
}));
vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
}));
vi.mock("../../components/ui/Button", () => ({ Button: () => null }));
vi.mock("../../components/ui/IconButton", () => ({ IconButton: () => null }));
vi.mock("../../components/ui/ThemedSwitch", () => ({
  ThemedSwitch: ({
    accessibilityLabel,
    disabled,
    value,
    onValueChange,
  }: {
    accessibilityLabel: string;
    disabled?: boolean;
    value: boolean;
    onValueChange: (next: boolean) => void;
  }) => (
    <input
      type="checkbox"
      aria-label={accessibilityLabel}
      disabled={disabled}
      checked={value}
      onChange={(event) => onValueChange(event.currentTarget.checked)}
    />
  ),
}));
vi.mock("./ConnectionFormField", () => ({
  ConnectionFormField: ({
    label,
    value,
    editable,
    onChangeText,
  }: {
    label: string;
    value: string;
    editable?: boolean;
    onChangeText: (value: string) => void;
  }) => (
    <input
      aria-label={label}
      value={value}
      readOnly={editable === false}
      onChange={(event) => onChangeText(event.currentTarget.value)}
    />
  ),
}));

import { ConnectionEnvironmentRow } from "./ConnectionEnvironmentRow";

const agentId = EnvironmentId.make("agt_row");

it("an agent's row renames and removes it, and its switch, URL and Reconnect are read-only", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const onUpdate = vi.fn(async () => AsyncResult.success<unknown, unknown>(undefined));
  const onRemove = vi.fn();
  const onSetEnabled = vi.fn();
  const onReconnect = vi.fn();
  const onToggle = vi.fn();
  const onOpenSessions = vi.fn();
  const el = document.createElement("div");
  const root = createRoot(el);
  const render = () =>
    act(() =>
      root.render(
        <ConnectionEnvironmentRow
          environment={{
            environmentId: agentId,
            environmentLabel: "Laptop agent",
            displayUrl: "",
            isRelayManaged: false,
            isEnabled: true,
            connectionState: "connected",
            connectionError: null,
            connectionErrorTraceId: null,
          }}
          expanded
          connectionReadOnly
          onToggle={onToggle}
          onOpenSessions={onOpenSessions}
          onReconnect={onReconnect}
          onRemove={onRemove}
          onSetEnabled={onSetEnabled}
          onUpdate={onUpdate}
        />,
      ),
    );
  render();
  try {
    const query = <T extends Element>(selector: string) => el.querySelector<T>(selector)!;
    expect(query<HTMLInputElement>('input[aria-label="Enable Laptop agent"]').disabled).toBe(true);
    expect(query<HTMLInputElement>('input[aria-label="URL"]').readOnly).toBe(true);
    expect(query<HTMLButtonElement>('button[aria-label="Reconnect server"]').disabled).toBe(true);

    act(() =>
      query<HTMLButtonElement>('button[aria-label="Open sessions on Laptop agent"]').click(),
    );
    expect(onOpenSessions).toHaveBeenCalledWith(agentId);
    expect(onToggle).not.toHaveBeenCalled();
    act(() =>
      query<HTMLButtonElement>('button[aria-label="Collapse details for Laptop agent"]').click(),
    );
    expect(onToggle).toHaveBeenCalledOnce();
    onToggle.mockClear();
    const label = query<HTMLInputElement>('input[aria-label="Label"]');
    expect(label.readOnly).toBe(false);
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        label,
        " Desk agent ",
      );
      label.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const save = [...el.querySelectorAll("button")].find((button) =>
      button.textContent?.includes("Save"),
    )!;
    await act(async () => save.click());
    expect(onUpdate).toHaveBeenCalledWith(agentId, { label: "Desk agent", displayUrl: "" });
    expect(onToggle).toHaveBeenCalledOnce();

    act(() => query<HTMLButtonElement>('button[aria-label="Remove server"]').click());
    expect(onRemove).toHaveBeenCalledWith(agentId);
    expect(onSetEnabled).not.toHaveBeenCalled();
    expect(onReconnect).not.toHaveBeenCalled();
    sandbox.role = "member";
    render();
    expect(query<HTMLInputElement>('input[aria-label="Label"]').readOnly).toBe(true);
    expect(el.textContent).not.toContain("Save");
    expect(query<HTMLButtonElement>('button[aria-label="Remove server"]').disabled).toBe(true);
  } finally {
    sandbox.role = "owner";
    act(() => root.unmount());
  }
});

it("an agent's row says its sandbox status from the tracker", () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const el = document.createElement("div");
  const root = createRoot(el);
  const render = () =>
    act(() =>
      root.render(
        <ConnectionEnvironmentRow
          environment={{
            environmentId: agentId,
            environmentLabel: "Laptop agent",
            displayUrl: "",
            isRelayManaged: false,
            isEnabled: true,
            connectionState: "connected",
            connectionError: null,
            connectionErrorTraceId: null,
          }}
          expanded={false}
          connectionReadOnly
          onToggle={vi.fn()}
          onReconnect={vi.fn()}
          onRemove={vi.fn()}
          onSetEnabled={vi.fn()}
          onUpdate={vi.fn(async () => AsyncResult.success<unknown, unknown>(undefined))}
        />,
      ),
    );
  try {
    sandbox.status = { state: "lost" };
    render();
    expect(el.textContent).toContain("Sandbox lost");
    sandbox.status = { state: "asleep" };
    render();
    expect(el.textContent).toContain("Sleeping");
    expect(el.textContent).not.toContain("Sandbox lost");
  } finally {
    sandbox.status = null;
    act(() => root.unmount());
  }
});
