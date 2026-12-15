import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { render, stubGlobal } from "../../../test/render";
import type { ExpandedImagePreview } from "../chat/ExpandedImagePreview";
import { toastManager } from "../ui/toast";
import { GuestPage, useGuestImageExpand } from "./GuestPage";

const API = "http://api.test";
const SHARE_ID = `shr_${"a".repeat(43)}`;
const GUEST_ID = "g".repeat(22);

const ended = () =>
  Response.json(
    { error: { code: "share_not_found", message: "This link has ended or is not valid" } },
    { status: 404 },
  );

function guestPageAt(hash: string, storedName: string | null) {
  vi.stubEnv("VITE_PADCODE_API_URL", API);
  sessionStorage.clear();
  if (storedName !== null) {
    sessionStorage.setItem(
      `padcode:guest:${SHARE_ID}`,
      JSON.stringify({ guestId: GUEST_ID, name: storedName }),
    );
  }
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
    expect(JSON.parse(String(init.body))).toEqual({
      name: "Ada",
      guestId: expect.stringMatching(/^[A-Za-z0-9_-]{22}$/),
    });
    expect(sessionStorage.getItem(`padcode:guest:${SHARE_ID}`)).toBeNull();
  });

  it("goes back in with the name this tab joined with, and ends when the share has ended", async () => {
    using _page = guestPageAt(`#${SHARE_ID}`, "Ada");
    const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => ended());
    using _fetch = stubGlobal("fetch", fetchMock);
    await using screen = await render(<GuestPage />);
    await expect.element(screen.getByText("Ask the owner for a new link.")).toBeVisible();
    expect(screen.getByLabelText("Your name").query()).toBeNull();
    expect(JSON.parse(String(fetchMock.mock.calls[0]![1].body))).toEqual({
      name: "Ada",
      guestId: GUEST_ID,
    });
  });

  it("saves an image the page holds under a typed name and never opens it in a tab", async () => {
    using open = vi.spyOn(window, "open").mockReturnValue(null);
    using click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    using createUrl = vi.spyOn(URL, "createObjectURL");
    const held = URL.createObjectURL(new Blob(["<svg/>"], { type: "image/svg+xml" }));
    await using screen = await render(<GuestImage src={held} name="Company logo" />);
    await userEvent.click(screen.getByRole("button", { name: "Open image" }));
    await vi.waitFor(() => expect(click).toHaveBeenCalledOnce());
    expect(open).not.toHaveBeenCalled();
    expect((click.mock.contexts[0] as HTMLAnchorElement).download).toBe("Company logo.svg");
    const saved = createUrl.mock.calls.at(-1)![0] as Blob;
    expect(saved.type).toBe("application/octet-stream");
    expect(await saved.text()).toBe("<svg/>");
  });

  it("opens a web image in a new tab", async () => {
    using open = vi.spyOn(window, "open").mockReturnValue(null);
    await using screen = await render(
      <GuestImage src="https://example.com/shot.png" name="shot.png" />,
    );
    await userEvent.click(screen.getByRole("button", { name: "Open image" }));
    expect(open).toHaveBeenCalledWith(
      "https://example.com/shot.png",
      "_blank",
      "noopener,noreferrer",
    );
  });

  it("says so when an image the page held can no longer be read", async () => {
    using open = vi.spyOn(window, "open").mockReturnValue(null);
    using toast = vi.spyOn(toastManager, "add");
    const gone = URL.createObjectURL(new Blob(["<svg/>"], { type: "image/svg+xml" }));
    URL.revokeObjectURL(gone);
    await using screen = await render(<GuestImage src={gone} name="logo.svg" />);
    await userEvent.click(screen.getByRole("button", { name: "Open image" }));
    await vi.waitFor(() =>
      expect(toast).toHaveBeenCalledWith(
        expect.objectContaining({ type: "error", title: "Could not download logo.svg" }),
      ),
    );
    expect(open).not.toHaveBeenCalled();
  });
});

function GuestImage(props: { readonly src: string; readonly name: string }) {
  const expand = useGuestImageExpand();
  const preview: ExpandedImagePreview = {
    images: [{ src: props.src, name: props.name }],
    index: 0,
  };
  return (
    <button type="button" onClick={() => expand(preview)}>
      Open image
    </button>
  );
}
