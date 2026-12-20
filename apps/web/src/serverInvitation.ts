import { createInviteInbox } from "@t3tools/client-runtime/padcode-servers";

export const serverInvitation = createInviteInbox();

export function receiveServerInvitation(link: string) {
  // The desktop renderer is not a web origin. Each Padcode build talks to api.<web host>.
  const api = import.meta.env.VITE_PADCODE_API_URL?.trim();
  const desktopWeb = api?.startsWith("https://api.")
    ? new URL(api).origin.replace("https://api.", "https://")
    : null;
  serverInvitation.receive(link, window.desktopBridge ? desktopWeb : window.location.origin);
}

export function captureWebInvitation() {
  const { location, history } = window;
  if (location.pathname !== "/join" || (!location.hash && !location.search)) return;
  const href = location.href;
  history.replaceState(history.state, "", "/join");
  receiveServerInvitation(href);
}
