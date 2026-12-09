import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { render, stubGlobal } from "../../../test/render";
import { GuestPage } from "./GuestPage";

const API = "http://api.test";
const SHARE_ID = `shr_${"a".repeat(43)}`;

const ended = () =>
  Response.json(
    { error: { code: "share_not_found", message: "This link has ended or is not valid" } },
    { status: 404 },
  );

function guestPageAt(hash: string, storedName: string | null) {
  vi.stubEnv("VITE_PADCODE_API_URL", API);
  sessionStorage.clear();
  if (storedName !== null) sessionStorage.setItem(`padcode:guest-name:${SHARE_ID}`, storedName);
  window.history.replaceState(null, "", `/guest${hash}`);
  const cleanup = new DisposableStack();
  cleanup.defer(() => {
    vi.unstubAllEnvs();
    sessionStorage.clear();
    window.history.replaceState(null, "", "/");
  });
  return cleanup;
}

describe("GuestPage", () => {
  it("says the link is not valid when the URL holds no share", async () => {
    using _page = guestPageAt("", null);
    await using screen = await render(<GuestPage />);
    await expect.element(screen.getByText("This link has ended or is not valid")).toBeVisible();
  });

  it("asks for a name and asks Padcode for a guest token with it", async () => {
    using _page = guestPageAt(`#${SHARE_ID}`, null);
    const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => ended());
    using _fetch = stubGlobal("fetch", fetchMock);
    await using screen = await render(<GuestPage />);
    await userEvent.fill(screen.getByLabelText("Your name"), "  Ada ");
    await userEvent.click(screen.getByRole("button", { name: "Join" }));
    await expect
      .element(screen.getByRole("alert"))
      .toHaveTextContent("This link has ended or is not valid");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe(`${API}/shares/${SHARE_ID}/token`);
    expect(init.method).toBe("POST");
    expect(JSON.parse(String(init.body))).toEqual({ name: "Ada" });
    expect(sessionStorage.getItem(`padcode:guest-name:${SHARE_ID}`)).toBeNull();
  });

  it("goes back in with the name this tab joined with, and ends when the share has ended", async () => {
    using _page = guestPageAt(`#${SHARE_ID}`, "Ada");
    const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => ended());
    using _fetch = stubGlobal("fetch", fetchMock);
    await using screen = await render(<GuestPage />);
    await expect.element(screen.getByText("Ask the owner for a new link.")).toBeVisible();
    expect(screen.getByLabelText("Your name").query()).toBeNull();
    expect(JSON.parse(String(fetchMock.mock.calls[0]![1].body))).toEqual({ name: "Ada" });
  });
});
