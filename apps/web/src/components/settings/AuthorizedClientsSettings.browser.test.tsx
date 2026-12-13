import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { AuthorizedClientsHeaderAction } from "./AuthorizedClientsSettings";

const renderHeader = () =>
  render(
    <AuthorizedClientsHeaderAction
      environmentId={EnvironmentId.make("local")}
      clientSessions={null}
      isRevokingOtherClients={false}
      onRevokeOtherClients={() => {}}
    />,
  );

function padcodeSignedIn(): Disposable {
  document.cookie = "padcode_signed_in=1; path=/";
  return {
    [Symbol.dispose]: () => {
      document.cookie = "padcode_signed_in=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/";
    },
  };
}

describe("AuthorizedClientsHeaderAction", () => {
  it("signs out on the Padcode API when this browser signed in with Paddock", async () => {
    using _signedIn = padcodeSignedIn();
    vi.stubEnv("VITE_PADCODE_API_URL", "http://api.test");
    using _env = { [Symbol.dispose]: () => void vi.unstubAllEnvs() };
    const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
    using _network = vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      calls.push({ url: String(input), init });
      return new Promise<Response>(() => {});
    });
    await using screen = await renderHeader();

    const signOut = screen.getByRole("button", { name: "Sign out" });
    await expect.element(signOut).toBeVisible();
    expect(signOut.element().closest("form")).toBeNull();
    await userEvent.click(signOut);
    await expect.poll(() => calls.length).toBe(1);
    expect(calls[0]?.url).toBe("http://api.test/auth/logout");
    expect(calls[0]?.init?.method).toBe("POST");
    expect(calls[0]?.init?.credentials).toBe("include");
    expect(screen.getByRole("button", { name: "Create link" }).query()).toBeNull();
  });

  it("offers no sign-out without a Padcode router sign-in", async () => {
    await using screen = await renderHeader();

    await expect
      .element(screen.getByRole("button", { name: "Use in another app (MCP)" }))
      .toBeVisible();
    expect(screen.getByRole("button", { name: "Sign out" }).query()).toBeNull();
  });
});
