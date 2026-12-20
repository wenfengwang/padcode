import { createFileRoute } from "@tanstack/react-router";

import { JoinServer } from "../components/JoinServer";
import { serverInvitation } from "../serverInvitation";

export const Route = createFileRoute("/join")({
  component: JoinPage,
  onLeave: () => serverInvitation.clear(),
});

function JoinPage() {
  const { authGateState } = Route.useRouteContext();
  return <JoinServer me={authGateState.status === "authenticated" ? authGateState.me : null} />;
}
