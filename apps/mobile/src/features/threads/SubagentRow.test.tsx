import {
  EnvironmentId,
  type OrchestrationV2Subagent,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const { passthrough } = vi.hoisted(() => ({
  passthrough: (props: { children?: ReactNode }) => props.children ?? null,
}));

vi.mock("react-native", () => ({ View: passthrough }));
vi.mock("../../components/ui/AppText", () => ({
  AppText: (props: { children?: ReactNode }) => <span>{props.children}</span>,
}));
vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../components/ProviderIcon", () => ({
  ProviderIcon: () => null,
  ProviderInstanceIcon: () => null,
}));
vi.mock("../../state/entities", () => ({
  useEnvironmentServerConfig: () => null,
  useProject: () => null,
  useThreadShell: () => null,
}));

import { SubagentRow } from "./SubagentRow";

const subagent = (fields: Partial<OrchestrationV2Subagent>) =>
  ({
    threadId: ThreadId.make("ses_1"),
    childThreadId: ThreadId.make("ses_1~a1"),
    model: "claude-haiku-4-5",
    driver: ProviderDriverKind.make("paddock"),
    providerInstanceId: ProviderInstanceId.make("claude-code"),
    title: "Explore the repo",
    prompt: "Explore the repo",
    status: "completed",
    result: null,
    ...fields,
  }) as OrchestrationV2Subagent;

async function renderedText(row: OrchestrationV2Subagent): Promise<string> {
  const host = document.createElement("div");
  const root = createRoot(host);
  await act(async () => {
    root.render(
      <SubagentRow environmentId={EnvironmentId.make("agt_1")} subagent={row} elapsed={null} />,
    );
  });
  const text = host.textContent ?? "";
  await act(async () => root.unmount());
  return text;
}

it("names the model a subagent ran on and the one it was asked for when they differ", async () => {
  const text = await renderedText(
    subagent({
      modelSelection: { instanceId: ProviderInstanceId.make("claude-code"), model: "opus" },
    }),
  );
  expect(text).toContain("Claude Haiku 4.5");
  expect(text).toContain("Requested opus");
  expect(text).not.toContain("Not reported");
});

it("leaves a T3 subagent's model selection out, whatever form it takes", async () => {
  const text = await renderedText(
    subagent({
      driver: ProviderDriverKind.make("claudeAgent"),
      providerInstanceId: ProviderInstanceId.make("claudeAgent"),
      modelSelection: {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-haiku-4-5[1m]",
      },
    }),
  );
  expect(text).not.toContain("Requested");
});

it("names only the model when the subagent ran on the one it was asked for", async () => {
  const text = await renderedText(subagent({}));
  expect(text).toContain("Claude Haiku 4.5");
  expect(text).not.toContain("Requested");
});
