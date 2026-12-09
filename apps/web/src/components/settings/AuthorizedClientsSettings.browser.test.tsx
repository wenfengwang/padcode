import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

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
  it("signs out through the Padcode router when the router signed this browser in", async () => {
    using _signedIn = padcodeSignedIn();
    await using screen = await renderHeader();

    const signOut = screen.getByRole("button", { name: "Sign out" });
    await expect.element(signOut).toBeVisible();
    const form = signOut.element().closest("form")!;
    expect(form.getAttribute("method")).toBe("post");
    expect(form.getAttribute("action")).toBe("/auth/logout");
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
