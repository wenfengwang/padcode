import "~/index.css";

import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

const saved = vi.hoisted(() => ({ order: [] as unknown }));
vi.mock(import("../../hooks/useSettings"), async (importOriginal) => ({
  ...(await importOriginal()),
  updateClientSettings: (async (patch: { threadDetailsOrder: unknown }) => {
    saved.order = patch.threadDetailsOrder;
  }) as never,
}));

import { render } from "../../../test/render";
import { ThreadDetailsBlocks } from "./ThreadDetailsBlocks";

const row = (name: string) => <div style={{ height: 40 }}>{name}</div>;
const blocks = { branch: row("Branch"), repositories: row("Repositories") };
const card = (open: boolean, order = ["branch", "git", "repositories"]) => (
  <ThreadDetailsBlocks
    order={order as never}
    density="full"
    blocks={{ ...blocks, git: open && row("Git") } as never}
  />
);
const lineOn = () =>
  document.querySelector<HTMLElement>("[data-thread-details-drop-line]")?.parentElement?.dataset
    .threadDetailsBlockId;

it("marks the drop past a block that empties mid-drag, and keeps the section mounted", async () => {
  await using screen = await render(card(true));
  const repositories = page.getByText("Repositories").element();
  page.getByRole("button", { name: "Move Branch and pull request" }).element().focus();
  await userEvent.keyboard(" ");
  await screen.rerender(card(false));
  await userEvent.keyboard("{ArrowDown}");
  await expect.poll(lineOn).toBe("repositories");
  await userEvent.keyboard("{ArrowLeft}");
  expect(lineOn()).toBe("repositories");
  await userEvent.keyboard(" ");
  expect(saved.order).toEqual(["git", "repositories", "branch"]);
  await screen.rerender(card(false, ["repositories", "branch", "git"]));
  expect(repositories.isConnected).toBe(true);
});
