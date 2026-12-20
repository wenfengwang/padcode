import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { MissingWorkspaceWarning } from "./ThreadWorkspaceDialog";

const thread = scopeThreadRef(EnvironmentId.make("local"), ThreadId.make("thread"));
const path = "/sandboxes/agt_01kdvdna00fpmanbyede8e50ar/home/user/workspace/Hello-World";

const warning = (sandboxDeleted: boolean, agent = false) => (
  <MissingWorkspaceWarning
    thread={thread}
    agent={agent}
    path={path}
    sandboxDeleted={sandboxDeleted}
    changeProject
    canMove={!agent}
    checking={false}
    onCheck={() => {}}
  />
);

it("reports a deleted sandbox as such and offers only the moves that can help", async () => {
  await using _screen = await render(warning(true));

  await expect.element(page.getByText("Server sandbox deleted")).toBeVisible();
  await expect.element(page.getByText("Working directory missing")).not.toBeInTheDocument();
  await expect
    .element(page.getByRole("button", { name: "Change working directory" }))
    .toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "Continue in an empty folder" }))
    .toBeVisible();
  await expect.element(page.getByRole("button", { name: "Check again" })).not.toBeInTheDocument();
});

it("keeps the missing-folder warning and its check for a missing folder", async () => {
  await using _screen = await render(warning(false));

  await expect.element(page.getByText("Working directory missing")).toBeVisible();
  await expect.element(page.getByText("Server sandbox deleted")).not.toBeInTheDocument();
  await expect.element(page.getByRole("button", { name: "Check again" })).toBeVisible();
});

it("says a server's sandbox was lost, and offers no move it cannot make", async () => {
  await using _screen = await render(warning(true, true));

  await expect.element(page.getByText("Server sandbox deleted")).toBeVisible();
  await expect
    .element(page.getByText("The server's sandbox was lost, with the files in this folder."))
    .toBeVisible();
  await expect.element(page.getByText(/Choose another folder/)).not.toBeInTheDocument();
  await expect
    .element(page.getByRole("button", { name: "Change working directory" }))
    .not.toBeInTheDocument();
  await expect.element(page.getByRole("button", { name: "Check again" })).not.toBeInTheDocument();
});
