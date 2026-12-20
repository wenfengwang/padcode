import { signInComposer } from "../testing/composerAccount";
import { CommandId, EnvironmentId, MessageId, ProjectId, ThreadId } from "@t3tools/contracts";
import { expect, it, onTestFinished, vi } from "vite-plus/test";

import { appAtomRegistry } from "./atom-registry";
import { startComposerDraftOperation } from "./composerDraftOperations";
import { padcodeAuthAtom } from "./padcodeAuthState";
import { threadOutboxManager, encodeQueuedThreadMessage } from "./thread-outbox";
import {
  appendComposerDraftAttachments,
  composerDraftUploadSourcesAtom,
  createNewTaskDraft,
  getComposerDraftSnapshot,
  installComposerDrafts,
  mergeComposerDraftContent,
  flushComposerDrafts,
  newTaskComposerDraftsAtom,
  setComposerDraftText,
  waitForComposerDraftsLoaded,
} from "./use-composer-drafts";

const files = vi.hoisted(() => new Map<string, string>());
const beforeRead = vi.hoisted(() => vi.fn<() => Promise<void>>());
vi.mock("expo-file-system", () => {
  class Directory {
    readonly path: string;
    constructor(...parts: string[]) {
      this.path = parts.join("/");
    }
    create() {}
    list() {
      return Array.from(files.keys()).flatMap((path) =>
        path.slice(0, path.lastIndexOf("/")) === this.path
          ? [new File(this, path.slice(path.lastIndexOf("/") + 1))]
          : [],
      );
    }
  }
  class File {
    readonly path: string;
    constructor(
      readonly parentDirectory: Directory,
      readonly name: string,
    ) {
      this.path = `${parentDirectory.path}/${name}`;
    }
    get exists() {
      return files.has(this.path);
    }
    async text() {
      await beforeRead();
      return files.get(this.path);
    }
    create() {}
    write(contents: string) {
      files.set(this.path, contents);
    }
    moveSync(destination: File) {
      files.set(destination.path, files.get(this.path)!);
      this.delete();
    }
    delete() {
      files.delete(this.path);
    }
  }
  return { File, Directory, Paths: { document: "docs" } };
});

const environmentId = EnvironmentId.make("agt_shared");
const threadId = ThreadId.make("ses_shared");
const threadKey = `${environmentId}:${threadId}`;
const queued = {
  environmentId,
  threadId,
  messageId: MessageId.make("message"),
  commandId: CommandId.make("command"),
  text: "A queued",
  attachments: [],
  createdAt: "2026-12-10T00:00:00.000Z",
};

async function signIn(userId: string) {
  signInComposer(userId);
  await waitForComposerDraftsLoaded();
  await threadOutboxManager.load();
}

it("keeps unsent drafts, upload sources and queued messages private on the same Padcode session", async () => {
  onTestFinished(installComposerDrafts());
  const legacy = JSON.stringify(encodeQueuedThreadMessage({ ...queued, text: "unowned" }));
  const unowned = JSON.stringify({
    schemaVersion: 1,
    drafts: { [threadKey]: { text: "unowned", attachments: [] } },
  });
  files.set("docs/composer-drafts/drafts.json", unowned);
  files.set("docs/thread-outbox/legacy.json", legacy);
  const drafts = () => appAtomRegistry.get(newTaskComposerDraftsAtom);
  const outbox = () => appAtomRegistry.get(threadOutboxManager.queuedMessagesByThreadKeyAtom);
  const session = () => getComposerDraftSnapshot(threadKey);
  await signIn("A");
  expect(session().text).toBe("");
  expect(outbox()).toEqual({});
  const draftKey = createNewTaskDraft({ environmentId, projectId: ProjectId.make("/app") });
  setComposerDraftText(draftKey, "A new");
  setComposerDraftText(threadKey, "A session");
  const photo = {
    type: "image" as const,
    id: "photo",
    name: "a.png",
    mimeType: "image/png",
    sizeBytes: 3,
    previewUri: "file:///docs/t3-composer-attachments/a.png",
    fileUri: "file:///docs/t3-composer-attachments/a.png",
    uploadedAttachmentId: "pending-a",
    uploadEnvironmentId: environmentId,
  };
  appendComposerDraftAttachments(threadKey, [photo]);
  const pick = startComposerDraftOperation(threadKey);
  const saving = threadOutboxManager.enqueue(queued);
  const confirming = threadOutboxManager.confirmQueued(queued);
  expect(drafts()[draftKey]?.text).toBe("A new");
  appAtomRegistry.set(padcodeAuthAtom, { status: "signedOut" });
  expect(session().text).toBe("");
  expect(drafts()).toEqual({});
  expect(outbox()).toEqual({});
  expect(pick.signal.aborted).toBe(true);
  await signIn("B");
  await saving;
  expect(await confirming).toBe(false);
  expect(drafts()).toEqual({});
  expect(session().text).toBe("");
  expect(appAtomRegistry.get(composerDraftUploadSourcesAtom)).toEqual({});
  expect(await threadOutboxManager.confirmQueued(queued)).toBe(false);
  setComposerDraftText(threadKey, "B session");
  await threadOutboxManager.enqueue({ ...queued, text: "B queued" });
  await signIn("A");
  expect(drafts()[draftKey]?.text).toBe("A new");
  expect(session()).toMatchObject({ text: "A session", attachments: [photo] });
  expect(outbox()[threadKey]?.[0]?.text).toBe("A queued");
  expect(files.get("docs/composer-drafts/drafts.json")).toBe(unowned);
  expect(files.get("docs/thread-outbox/legacy.json")).toBe(legacy);
  appAtomRegistry.set(padcodeAuthAtom, { status: "loading" });
  expect(drafts()).toEqual({});
  expect(outbox()).toEqual({});
});

it("saves edits made before hydration to their owner without publishing a late read or merge", async () => {
  onTestFinished(installComposerDrafts());
  await signIn("early");
  setComposerDraftText(threadKey, "before restart");
  await flushComposerDrafts();
  appAtomRegistry.set(padcodeAuthAtom, { status: "signedOut" });
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  beforeRead.mockImplementationOnce(() => {
    started.resolve();
    return release.promise;
  });
  signInComposer("early");
  const importing = mergeComposerDraftContent(threadKey, { text: "late import", attachments: [] });
  await started.promise;
  const key = createNewTaskDraft({ environmentId, projectId: ProjectId.make("/app") });
  setComposerDraftText(key, "early edit");
  const next = signIn("other");
  release.resolve();
  await expect(importing).rejects.toThrow();
  await next;
  expect(appAtomRegistry.get(composerDraftUploadSourcesAtom)).toEqual({});
  await signIn("early");
  expect(getComposerDraftSnapshot(threadKey).text).toBe("before restart");
  expect(getComposerDraftSnapshot(key).text).toBe("early edit");
});
