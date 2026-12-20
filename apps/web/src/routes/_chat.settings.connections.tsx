import { createFileRoute } from "@tanstack/react-router";
import { ConnectionsSettings } from "../components/settings/ConnectionsSettings";
import { validateServerSettingsSearch } from "../components/settings/serverSettingsNavigation";

function SettingsConnectionsRoute() {
  return <ConnectionsSettings view="environments" />;
}

export const Route = createFileRoute("/_chat/settings/connections")({
  validateSearch: validateServerSettingsSearch,
  component: SettingsConnectionsRoute,
});
