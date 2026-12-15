import { RegistryContext } from "@effect/atom-react";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { EnvironmentId, ProjectId, type WorkspaceListFoldersResult } from "@t3tools/contracts";
import { AtomRegistry } from "effect/reactivity";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  isAgent: true,
  canReadFiles: true,
  accessError: null as string | null,
  asleep: false,
  agentRead: "found" as "found" | "waiting" | "failed" | "stale",
  agentReads: [] as unknown[],
  t3Reads: [] as unknown[],
}));

vi.mock("react-native", () => ({
  Pressable: (props: {
    accessibilityLabel: string;
    disabled?: boolean;
    onPress: () => void;
    children?: ReactNode;
  }) => (
    <button aria-label={props.accessibilityLabel} disabled={props.disabled} onClick={props.onPress}>
      {props.children}
    </button>
  ),
}));
vi.mock("../../components/ui/AppText", () => ({
  AppText: (props: { children?: ReactNode }) => <span>{props.children}</span>,
}));
vi.mock("../../components/ui/Dialog", () => ({ alert: () => {}, confirm: () => {} }));
vi.mock("../../components/ui/ListActionRow", () => ({
  ListActionRow: (props: { label: string; disabled?: boolean; onPress: () => void }) => (
    <button disabled={props.disabled} onClick={props.onPress}>
      {props.label}
    </button>
  ),
}));
vi.mock("../../components/ui/ListRowLayout", () => ({
  ListRowLayout: (props: {
    label: string;
    description?: string;
    meta?: ReactNode;
    accessory?: ReactNode;
  }) => (
    <div role="listitem" aria-label={props.label}>
      {props.description}
      {props.meta}
      {props.accessory}
    </div>
  ),
}));
vi.mock("./components/SettingsSection", () => ({
  SettingsSection: (props: { title: string; footer?: string; children?: ReactNode }) => (
    <section aria-label={props.title}>
      {props.children}
      {props.footer ? <p>{props.footer}</p> : null}
    </section>
  ),
}));
vi.mock("../../state/agents", async () => {
  const { Atom } = await import("effect/reactivity");
  return { isAgentAtom: () => Atom.make(mocks.isAgent) };
});
vi.mock("../../state/sandboxActivity", () => ({ useSandboxAsleep: () => mocks.asleep }));
vi.mock("../../state/agentFiles", async () => {
  const { AsyncResult, Atom } = await import("effect/reactivity");
  const Cause = await import("effect/Cause");
  const Option = await import("effect/Option");
  const folders: WorkspaceListFoldersResult = {
    folders: [
      { name: "api", path: "/home/user/workspace/api", state: "git", discovered: true },
      { name: "web", path: "/home/user/workspace/web", state: "git", discovered: true },
    ],
  };
  return {
    useAgentAccess: () => ({
      canReadFiles: mocks.canReadFiles,
      isPending: false,
      error: mocks.accessError,
    }),
    listAgentRepositories: (target: unknown) => {
      mocks.agentReads.push(target);
      const failed = Cause.fail(new Error("find exited with 2"));
      return Atom.make(
        mocks.agentRead === "found"
          ? AsyncResult.success(folders)
          : mocks.agentRead === "waiting"
            ? AsyncResult.initial(true)
            : mocks.agentRead === "stale"
              ? AsyncResult.failure(failed, {
                  previousSuccess: Option.some(AsyncResult.success(folders)),
                })
              : AsyncResult.failure(failed),
      );
    },
  };
});
vi.mock("../../state/filesystem", async () => {
  const { AsyncResult, Atom } = await import("effect/reactivity");
  const never = Atom.make(AsyncResult.initial(true));
  return {
    filesystemEnvironment: {
      listFolders: (target: unknown) => {
        mocks.t3Reads.push(target);
        return never;
      },
      scanFolders: (target: unknown) => {
        mocks.t3Reads.push(target);
        return never;
      },
    },
  };
});
vi.mock("../../state/session", () => ({ useEnvironmentScope: () => true }));
vi.mock("../../state/projects", () => ({ projectEnvironment: { update: "update" } }));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => vi.fn() }));

import { SANDBOX_OFFLINE_LABEL } from "@t3tools/client-runtime/state/paddock-sandbox";
import { ProjectRepositoriesSection } from "./ProjectRepositoriesSection";

const AGENT = EnvironmentId.make("agt_repositories");
const FOLDER = "/home/user/workspace";
const member = {
  environmentId: AGENT,
  id: ProjectId.make(FOLDER),
  title: "workspace",
  workspaceRoot: FOLDER,
  scripts: [],
} as unknown as EnvironmentProject;

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  container = document.createElement("div");
  root = createRoot(container);
  mocks.isAgent = true;
  mocks.canReadFiles = true;
  mocks.accessError = null;
  mocks.asleep = false;
  mocks.agentRead = "found";
  mocks.agentReads.length = 0;
  mocks.t3Reads.length = 0;
});

afterEach(() => {
  act(() => root.unmount());
});

async function renderSection() {
  await act(async () =>
    root.render(
      <RegistryContext value={AtomRegistry.make()}>
        <ProjectRepositoriesSection member={member} title="Repositories" />
      </RegistryContext>,
    ),
  );
}

const rows = () =>
  [...container.querySelectorAll('[role="listitem"]')].map((row) => row.getAttribute("aria-label"));

it("lists the repositories found in an agent workspace's folder, with nothing to add or remove", async () => {
  await renderSection();

  expect(rows()).toEqual(["api", "web"]);
  expect(mocks.agentReads).toEqual([{ environmentId: AGENT, input: { projectId: FOLDER } }]);
  expect(mocks.t3Reads).toEqual([]);
  expect(container.querySelectorAll("button")).toHaveLength(0);
});

const footer = () => container.querySelector("section p")?.textContent ?? null;

it("says when the agent's files cannot be read", async () => {
  mocks.canReadFiles = false;
  await renderSection();

  expect(rows()).toEqual([]);
  expect(footer()).toBe("You cannot read files on this agent.");
  expect(mocks.agentReads).toEqual([]);
  expect(mocks.t3Reads).toEqual([]);
});

it("says why the agent's access could not be read, not that its files are off limits", async () => {
  mocks.canReadFiles = false;
  mocks.accessError = "This agent is not available.";
  await renderSection();

  expect(footer()).toBe("This agent is not available.");
  expect(mocks.agentReads).toEqual([]);
});

it("says the sandbox is offline while it sleeps, not that the workspace has no repositories", async () => {
  mocks.agentRead = "waiting";
  mocks.asleep = true;
  await renderSection();

  expect(rows()).toEqual([]);
  expect(footer()).toBe(SANDBOX_OFFLINE_LABEL);
});

it("shows why the repositories could not be read", async () => {
  mocks.agentRead = "failed";
  await renderSection();

  expect(footer()).toBe("find exited with 2");
});

it("keeps the repositories it read and says why reading them again failed", async () => {
  mocks.agentRead = "stale";
  await renderSection();

  expect(rows()).toEqual(["api", "web"]);
  expect(footer()).toBe("find exited with 2");
});

it("keeps reading a T3 workspace's tracked folders and its workspace file", async () => {
  mocks.isAgent = false;
  await renderSection();

  expect(mocks.agentReads).toEqual([]);
  expect(mocks.t3Reads).toEqual([
    { environmentId: AGENT, input: { projectId: FOLDER } },
    { environmentId: AGENT, input: { workspaceRoot: FOLDER } },
  ]);
});
