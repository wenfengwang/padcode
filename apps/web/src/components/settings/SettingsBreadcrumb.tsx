import { useAtomValue } from "@effect/atom-react";
import { EnvironmentId } from "@t3tools/contracts";
import { msg, useGT, useMessages } from "gt-react";

import { agentEntryAtom } from "../../state/agents";
import { InlineButton } from "../ui/button";
import { useServerSettingsNavigation } from "./serverSettingsNavigation";

import {
  WorkspaceBreadcrumb,
  WorkspaceBreadcrumbItem,
  WorkspaceBreadcrumbSeparator,
} from "../WorkspaceBreadcrumb";
import { SETTINGS_SECTION_LABELS } from "./settingsSearch";

const SETTINGS_LABEL = msg("Settings");

const SETTINGS_BREADCRUMB_LABELS: Readonly<Record<string, string>> = {
  ...SETTINGS_SECTION_LABELS,
  "/settings/open-source-licenses": msg("Open source licenses"),
};

function settingsBreadcrumbLabel(pathname: string): string | null {
  const normalizedPathname = pathname.replace(/\/+$/, "") || "/";
  return SETTINGS_BREADCRUMB_LABELS[normalizedPathname] ?? null;
}

function ServerName({ id }: { id: string }) {
  const gt = useGT();
  const entry = useAtomValue(agentEntryAtom(EnvironmentId.make(id)));
  return entry?.displayName ?? gt`Server`;
}

export function SettingsBreadcrumb({ pathname }: { pathname: string }) {
  const gt = useGT();
  const m = useMessages();
  const sectionLabel = settingsBreadcrumbLabel(pathname);
  const { server, back } = useServerSettingsNavigation();
  const target = pathname === "/settings/connections" ? server : undefined;

  return (
    <WorkspaceBreadcrumb ariaLabel={gt`Settings breadcrumb`}>
      {sectionLabel ? (
        <>
          <WorkspaceBreadcrumbItem>{m(SETTINGS_LABEL)}</WorkspaceBreadcrumbItem>
          <WorkspaceBreadcrumbSeparator />
        </>
      ) : null}
      {target ? (
        <>
          <WorkspaceBreadcrumbItem>
            <InlineButton tone="muted" onClick={back}>
              {m(SETTINGS_SECTION_LABELS["/settings/connections"])}
            </InlineButton>
          </WorkspaceBreadcrumbItem>
          <WorkspaceBreadcrumbSeparator />
        </>
      ) : null}
      <WorkspaceBreadcrumbItem current>
        <span className="truncate">
          {!target ? (
            m(sectionLabel ?? SETTINGS_LABEL)
          ) : target === "new" ? (
            gt`New server`
          ) : target === "join" ? (
            gt`Join server`
          ) : (
            <ServerName id={target} />
          )}
        </span>
      </WorkspaceBreadcrumbItem>
    </WorkspaceBreadcrumb>
  );
}
