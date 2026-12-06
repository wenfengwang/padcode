import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { MissingWorkspaceWarning } from "./ThreadWorkspaceDialog";

const thread = scopeThreadRef(EnvironmentId.make("local"), ThreadId.make("thread"));
const path = "/sandboxes/agt_01kdvdna00fpmanbyede8e50ar/home/user/workspace/Hello-World";

const warning = (sandboxDeleted: boolean) => (
  <MissingWorkspaceWarning
    thread={thread}
    path={path}
    sandboxDeleted={sandboxDeleted}
    changeProject
    canMove
    checking={false}
    onCheck={() => {}}
  />
);

it("reports a deleted sandbox as such and offers only the moves that can help", async () => {
  await using _screen = await render(warning(true));

  await expect.element(page.getByText("Workspace sandbox deleted")).toBeVisible();
  await expect.element(page.getByText("Workspace folder missing")).not.toBeInTheDocument();
  await expect.element(page.getByRole("button", { name: "Change workspace folder" })).toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "Continue without workspace" }))
    .toBeVisible();
  await expect.element(page.getByRole("button", { name: "Check again" })).not.toBeInTheDocument();
});

it("keeps the missing-folder warning and its check for a missing folder", async () => {
  await using _screen = await render(warning(false));

  await expect.element(page.getByText("Workspace folder missing")).toBeVisible();
  await expect.element(page.getByText("Workspace sandbox deleted")).not.toBeInTheDocument();
  await expect.element(page.getByRole("button", { name: "Check again" })).toBeVisible();
});
