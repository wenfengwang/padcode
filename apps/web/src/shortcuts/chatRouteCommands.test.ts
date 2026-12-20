import { DEFAULT_CLIENT_SETTINGS, EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { AnyRouter } from "@tanstack/react-router";
import { describe, expect, it, vi } from "vite-plus/test";

import * as commandPalette from "../commandPaletteBus";
import { DraftId, useComposerDraftStore } from "../composerDraftStore";
import * as previewActions from "../components/preview/previewActionBus";
import * as settings from "../hooks/useSettings";
import * as storage from "../hooks/useLocalStorage";
import * as newThread from "../hooks/useHandleNewThread";
import * as previewFocus from "../lib/previewFocus";
import { useUiStateStore } from "../uiStateStore";
import { useRightPanelStore } from "../rightPanelStore";
import * as entities from "../state/entities";
import * as projectsState from "../state/projects";
import * as session from "../state/session";
import { Atom } from "effect/reactivity";
import type { Project } from "../types";
import { installChatRouteCommands } from "./chatRouteCommands";
import * as dispatcher from "./dispatcher";

function project(id: string): Project {
  return {
    id: ProjectId.make(id),
    environmentId: EnvironmentId.make("local"),
    title: id,
    workspaceRoot: `/projects/${id}`,
    repositoryIdentity: null,
    defaultModelSelection: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    scripts: [],
  };
}

describe("new thread commands", () => {
  const local = project("active");
  const idle = project("idle");
  const remote = { ...idle, environmentId: EnvironmentId.make("remote") };
  const folders = [local, idle];
  const servers = [local, remote];
  const selected = ["server:remote"];
  const multi = ["server:remote", "server:local"];

  it.each([
    { mode: "normal", projects: folders, command: "chat.new", scope: [], target: idle },
    { mode: "boring", projects: folders, command: "chat.new", scope: [], target: idle },
    { mode: "boring", projects: [local], command: "chat.new", scope: [], target: local },
    { mode: "boring", projects: folders, command: "chat.newLocal", scope: [], target: idle },
    { mode: "recent", projects: servers, command: "chat.new", scope: [], target: remote },
    { mode: "draft", projects: servers, command: "chat.new", scope: selected, target: remote },
    { mode: "draft", projects: servers, command: "chat.new", scope: multi, target: local },
    { mode: "draft", projects: servers, command: "chat.newLocal", scope: selected, target: local },
    { mode: "draft", projects: [local], command: "chat.new", scope: selected, target: null },
  ] as const)("$command: $mode, scope=$scope, target=$target.id", (scenario) => {
    using _settings = vi.spyOn(settings, "getClientSettings").mockReturnValue({
      ...DEFAULT_CLIENT_SETTINGS,
      boringSidebarEnabled: scenario.mode === "boring",
    });
    using _projects = vi.spyOn(entities, "readProjects").mockReturnValue(scenario.projects);
    using _ready = vi
      .spyOn(projectsState, "defaultProjectFallbackReadyAtom")
      .mockReturnValue(Atom.make(true));
    using storedProject = vi.spyOn(storage, "getLocalStorageItem").mockReturnValue("local:active");
    using openPicker = vi.spyOn(commandPalette, "openCommandPalette").mockImplementation(() => {});
    const startThread = vi.fn<newThread.NewThreadHandler>().mockResolvedValue(null);
    using _handler = vi.spyOn(newThread, "createNewThreadHandler").mockReturnValue(startThread);
    using register = vi.spyOn(dispatcher, "registerCommands").mockReturnValue(() => {});
    using stack = new DisposableStack();
    const previous = useUiStateStore.getState().sidebarProjectScopeKeys;
    stack.defer(() => useUiStateStore.setState({ sidebarProjectScopeKeys: previous }));
    const draftId = DraftId.make("draft-current");
    const matches = scenario.mode === "draft" ? [{ params: { draftId } }] : [];
    if (scenario.mode === "draft") {
      useComposerDraftStore
        .getState()
        .setProjectDraftThreadId(
          { environmentId: local.environmentId, projectId: local.id },
          draftId,
        );
      stack.defer(() => useComposerDraftStore.getState().clearDraftThread(draftId));
    }
    const router = { state: { matches } } as unknown as AnyRouter;
    stack.defer(installChatRouteCommands(router));
    useUiStateStore.setState({ sidebarProjectScopeKeys: [...scenario.scope] });
    storedProject.mockReturnValue(`${scenario.projects.at(1)?.environmentId ?? "local"}:idle`);
    const event = { preventDefault: vi.fn(), stopPropagation: vi.fn() } as unknown as KeyboardEvent;
    register.mock.calls[0]![0][scenario.command]!(event);

    expect(useUiStateStore.getState().sidebarProjectScopeKeys).toEqual(scenario.scope);
    if (scenario.target === null) {
      expect(openPicker).toHaveBeenCalledExactlyOnceWith({ open: "new-thread-in" });
      expect(startThread).not.toHaveBeenCalled();
    } else {
      expect(openPicker).not.toHaveBeenCalled();
      expect(startThread).toHaveBeenCalledExactlyOnceWith({
        environmentId: scenario.target.environmentId,
        projectId: scenario.target.id,
      });
    }
  });
});

describe("preview commands", () => {
  it("reads the active thread's right panel visibility at shortcut time", () => {
    const threadRef = scopeThreadRef(EnvironmentId.make("local"), ThreadId.make("panel-thread"));
    const router = {
      state: { matches: [{ params: threadRef }] },
    } as unknown as AnyRouter;
    using register = vi.spyOn(dispatcher, "registerCommands").mockReturnValue(() => {});
    using stack = new DisposableStack();
    const panels = useRightPanelStore.getState();
    stack.defer(() => useRightPanelStore.setState(panels, true));
    stack.defer(installChatRouteCommands(router));
    const readContext = register.mock.calls[0]![1]!.context!;

    panels.toggle(threadRef, "diff");
    expect(readContext()).toMatchObject({ rightPanelOpen: true, previewOpen: false });

    panels.close(threadRef);
    expect(readContext()).toMatchObject({ rightPanelOpen: false, previewOpen: false });
  });

  it.each([
    { command: "preview.find", action: "find" },
    { command: "preview.refresh", action: "refresh" },
    { command: "preview.focusUrl", action: "focus-url" },
  ] as const)("$command reaches the right panel on a draft thread", ({ command, action }) => {
    const draftId = DraftId.make("draft-1");
    useComposerDraftStore
      .getState()
      .setProjectDraftThreadId(
        { environmentId: EnvironmentId.make("local"), projectId: ProjectId.make("active") },
        draftId,
      );
    using stack = new DisposableStack();
    stack.defer(() => useComposerDraftStore.getState().clearDraftThread(draftId));
    using _focus = vi.spyOn(previewFocus, "isPanelFindAvailable").mockReturnValue(true);
    using _scope = vi.spyOn(session, "readEnvironmentScope").mockReturnValue(true);
    using dispatch = vi.spyOn(previewActions, "dispatchPreviewAction").mockImplementation(() => {});
    using register = vi.spyOn(dispatcher, "registerCommands").mockReturnValue(() => {});
    const router = {
      state: { matches: [{ routeId: "/_chat/draft/$draftId", params: { draftId } }] },
    } as unknown as AnyRouter;
    stack.defer(installChatRouteCommands(router));
    const event = { preventDefault: vi.fn(), stopPropagation: vi.fn() } as unknown as KeyboardEvent;

    register.mock.calls[0]![0][command]!(event);

    expect(dispatch).toHaveBeenCalledWith(action);
  });

  it("preview.find leaves the key unclaimed on non-thread chat routes", () => {
    using _focus = vi.spyOn(previewFocus, "isPanelFindAvailable").mockReturnValue(true);
    using dispatch = vi.spyOn(previewActions, "dispatchPreviewAction").mockImplementation(() => {});
    using register = vi.spyOn(dispatcher, "registerCommands").mockReturnValue(() => {});
    const router = {
      state: { matches: [{ routeId: "/_chat/pull-requests", params: {} }] },
    } as unknown as AnyRouter;
    using stack = new DisposableStack();
    stack.defer(installChatRouteCommands(router));
    const event = { preventDefault: vi.fn(), stopPropagation: vi.fn() } as unknown as KeyboardEvent;

    const result = register.mock.calls[0]![0]["preview.find"]!(event);

    expect(result).toBe(false);
    expect(event.preventDefault).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
  });
});
