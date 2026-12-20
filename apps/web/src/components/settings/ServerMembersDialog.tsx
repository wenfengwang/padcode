import { useAtomValue } from "@effect/atom-react";
import { rootRouteId, useRouteContext } from "@tanstack/react-router";
import {
  readServerInvite,
  serverRemovalNotice,
  useServerMembers,
} from "@t3tools/client-runtime/padcode-servers";
import { EnvironmentId } from "@t3tools/contracts";
import { T, useGT, useMessages, Var } from "gt-react";
import { CheckIcon, CopyIcon, EllipsisIcon, Link2Icon, RefreshCwIcon } from "lucide-react";
import { type ReactNode, useState } from "react";

import { writeTextToClipboard } from "../../hooks/useCopyToClipboard";
import { useDeadlinePassed } from "../../hooks/useDeadline";
import { cn } from "../../lib/utils";
import { padcodeServers } from "../../padcodeApi";
import { projectIconColorClassName } from "../../projectIconColors";
import { deriveProjectIdentity } from "../../projectIdentity";
import { agentScopeAtom } from "../../state/agents";
import { padcodeUserIdAtom } from "../../state/padcodeAuth";
import { JoinServerPanel } from "../JoinServer";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Spinner } from "../ui/spinner";
import { SettingsGroup } from "./SettingsGroup";

function configuredWebOrigin() {
  const api = import.meta.env.VITE_PADCODE_API_URL?.trim();
  if (!api || !URL.canParse(api)) return null;
  const origin = new URL(api).origin;
  return origin.startsWith("https://api.") ? origin.replace("https://api.", "https://") : null;
}

export function JoinServerSettings(props: {
  readonly onCancel: () => void;
  readonly onJoined: (agentId: string) => void;
}) {
  const userId = useAtomValue(padcodeUserIdAtom);
  if (userId === null) return null;
  return (
    <JoinServerPanel
      key={userId}
      {...props}
      webOrigin={window.desktopBridge ? configuredWebOrigin() : window.location.origin}
    />
  );
}

export function ServerMembersSection({
  agentId,
  label,
}: {
  readonly agentId: string;
  readonly label: string;
}) {
  const scope = useAtomValue(agentScopeAtom(EnvironmentId.make(agentId)));
  const me = useRouteContext({
    from: rootRouteId,
    select: ({ authGateState }) =>
      authGateState?.status === "authenticated" ? authGateState.me : null,
  });
  if (scope?.role !== "owner") return null;
  return (
    <Members
      key={`${scope.userId}:${agentId}`}
      agentId={agentId}
      label={label}
      ownerId={scope.userId}
      ownerName={me?.userId === scope.userId ? me.email.trim() || scope.userId : scope.userId}
    />
  );
}

type Expansion = "invite" | "replace" | "revoke" | "revoked" | { readonly remove: string } | null;

function Members({
  agentId,
  label,
  ownerId,
  ownerName,
}: {
  readonly agentId: string;
  readonly label: string;
  readonly ownerId: string;
  readonly ownerName: string;
}) {
  const gt = useGT();
  const m = useMessages();
  const { listing, created, busy, failed, refresh, update } = useServerMembers(
    padcodeServers,
    agentId,
  );
  const [expanded, setExpanded] = useState<Expansion>(null);
  const inviting = typeof expanded === "string";
  const expiresAt = listing?.inviteExpiresAt;
  const expired = useDeadlinePassed(expiresAt ? Date.parse(expiresAt) : null);
  const active = !!expiresAt && !expired;
  const disabled = busy || failed;
  const members = [
    { userId: ownerId, name: ownerName },
    ...(listing?.members.filter(({ userId }) => userId !== ownerId) ?? []),
  ];

  return (
    <section
      aria-label={gt`Members of ${{ name: label }}`}
      className="group/members @container space-y-2.5"
      onKeyDown={(event) => {
        if (event.key !== "Escape" || event.nativeEvent.isComposing || expanded === null) return;
        event.preventDefault();
        event.stopPropagation();
        setExpanded(null);
      }}
    >
      <div className="flex min-h-7.5 flex-wrap items-center justify-between gap-2 px-2.25 @min-[35rem]:px-3.75">
        <div className="flex items-center gap-1">
          <h3 className="text-base font-semibold tracking-tight">{gt`Members`}</h3>
          <div
            className={cn(
              !busy &&
                !failed &&
                "pointer-fine:opacity-0 group-hover/members:opacity-100 focus-within:opacity-100",
            )}
          >
            <Button
              size="icon-xs"
              variant="ghost-muted"
              aria-label={gt`Refresh`}
              title={gt`Refresh`}
              disabled={busy}
              onClick={() => {
                setExpanded(inviting ? "invite" : null);
                refresh();
              }}
            >
              {busy ? <Spinner size="sm" /> : <RefreshCwIcon aria-hidden />}
            </Button>
          </div>
        </div>
        <Button
          size="sm"
          variant="outline"
          disabled={!listing || disabled}
          aria-expanded={inviting}
          data-pressed={inviting ? "" : undefined}
          onClick={() => setExpanded(inviting ? null : "invite")}
        >
          <Link2Icon className="size-3.75" aria-hidden />
          {active ? gt`Manage link` : gt`Invite by link`}
        </Button>
      </div>
      <SettingsGroup>
        {failed ? (
          <p role="alert" className="px-3.75 py-3 text-sm text-destructive">
            {gt`Could not update members. Refresh and try again.`}
          </p>
        ) : null}
        {inviting && listing ? (
          <div className="px-3.75 py-3.5 text-xs leading-5 wrap-anywhere">
            <p>
              <T>
                <strong className="font-medium">Anyone with the link</strong> can sign in and join{" "}
                <Var>{label}</Var>, even if forwarded. Multiple people can use it for 24 hours.
              </T>
            </p>
            <p className="mt-1.5 text-muted-foreground">
              {gt`Members can read, continue or delete all past and future sessions. They can edit files, run commands and use credentials in the shared sandbox.`}
            </p>
            {active ? (
              <>
                <p className="mt-1.5 text-xs text-muted-foreground">
                  {gt`Expires ${{ time: new Date(expiresAt).toLocaleString() }}`}
                </p>
                {created ? <CopyLink url={created.url} disabled={disabled} /> : null}
                {expanded === "replace" || expanded === "revoke" ? (
                  <div className="mt-2.5">
                    <Confirmation
                      action={expanded === "replace" ? gt`Replace link` : gt`Revoke link`}
                      destructive={expanded === "revoke"}
                      onCancel={() => setExpanded("invite")}
                      onConfirm={() => {
                        setExpanded(expanded === "replace" ? "invite" : "revoked");
                        void update(expanded);
                      }}
                    >
                      {expanded === "replace"
                        ? gt`Replace this link? The old link will stop working. Existing members keep access.`
                        : gt`Revoke this link? Existing members keep access.`}
                    </Confirmation>
                  </div>
                ) : (
                  <div className="mt-1.5 -mr-2 -mb-1 flex flex-wrap justify-end gap-1">
                    <Button
                      size="xs"
                      variant="ghost-muted"
                      disabled={disabled}
                      onClick={() => setExpanded("replace")}
                    >
                      {gt`Replace link`}
                    </Button>
                    <Button
                      size="xs"
                      variant="ghost-destructive"
                      disabled={disabled}
                      onClick={() => setExpanded("revoke")}
                    >
                      {gt`Revoke link`}
                    </Button>
                  </div>
                )}
              </>
            ) : (
              <div className="mt-3 flex flex-wrap items-center justify-end gap-1">
                {expanded === "revoked" && !disabled ? (
                  <span
                    role="status"
                    className="mr-auto text-xs text-muted-foreground"
                  >{gt`Link revoked. Existing members keep access.`}</span>
                ) : null}
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => setExpanded(null)}
                >{gt`Cancel`}</Button>
                <Button
                  size="sm"
                  disabled={disabled}
                  onClick={() => {
                    setExpanded("invite");
                    void update("replace");
                  }}
                >{gt`Create link`}</Button>
              </div>
            )}
          </div>
        ) : null}
        <ul className="divide-y divide-border/50">
          {members.map(({ name, userId }) => {
            const display = name?.trim() || userId;
            const owner = userId === ownerId;
            const removing = typeof expanded === "object" && expanded?.remove === userId;
            const { monogram, color } = deriveProjectIdentity(display.split("@")[0] || userId);
            return (
              <li key={userId} className="px-3.75">
                <div className="flex min-h-13 items-center gap-2.75 py-2">
                  <span
                    aria-hidden
                    className={cn(
                      "inline-grid size-7 shrink-0 place-items-center overflow-hidden rounded-full bg-current/15 text-2xs leading-none font-semibold tracking-tight select-none",
                      projectIconColorClassName(color),
                    )}
                  >
                    {monogram}
                  </span>
                  <span className="min-w-0 flex-1 text-sm font-medium wrap-anywhere">
                    <bdi>{display}</bdi>
                    {owner ? (
                      <span className="ml-1.5 text-xs font-normal text-muted-foreground">{gt`(you)`}</span>
                    ) : null}
                  </span>
                  {owner ? (
                    <span className="text-xs text-muted-foreground">{gt`Owner`}</span>
                  ) : (
                    <div className="-mr-1">
                      <Button
                        size="icon-sm"
                        variant="ghost-muted"
                        disabled={disabled}
                        aria-label={gt`Manage ${{ name: display }}`}
                        aria-expanded={removing}
                        data-pressed={removing ? "" : undefined}
                        onClick={() => setExpanded(removing ? null : { remove: userId })}
                      >
                        <EllipsisIcon className="size-4.25" aria-hidden />
                      </Button>
                    </div>
                  )}
                </div>
                {removing ? (
                  <div className="pb-3.5 @min-[27.5rem]:pl-9.75">
                    <Confirmation
                      action={gt`Remove`}
                      destructive
                      onCancel={() => setExpanded(null)}
                      onConfirm={() => {
                        setExpanded(null);
                        void update({ remove: userId });
                      }}
                    >
                      {gt`Remove ${{ name: display }}?`} {m(serverRemovalNotice)}
                    </Confirmation>
                  </div>
                ) : null}
              </li>
            );
          })}
        </ul>
      </SettingsGroup>
    </section>
  );
}

function Confirmation({
  children,
  action,
  destructive,
  onCancel,
  onConfirm,
}: {
  readonly children: ReactNode;
  readonly action: string;
  readonly destructive: boolean;
  readonly onCancel: () => void;
  readonly onConfirm: () => void;
}) {
  const gt = useGT();
  return (
    <div className="flex flex-col gap-2 text-xs leading-5 text-muted-foreground @min-[35rem]:flex-row @min-[35rem]:items-center @min-[35rem]:justify-between @min-[35rem]:gap-3.5">
      <span className="min-w-0 wrap-anywhere">{children}</span>
      <div className="flex shrink-0 gap-1 self-end @min-[35rem]:self-center">
        <Button size="sm" variant="ghost" onClick={onCancel}>{gt`Cancel`}</Button>
        <Button
          size="sm"
          variant={destructive ? "destructive-outline" : "default"}
          onClick={onConfirm}
        >
          {action}
        </Button>
      </div>
    </div>
  );
}

function CopyLink({ url, disabled }: { readonly url: string; readonly disabled: boolean }) {
  const gt = useGT();
  const [copy, setCopy] = useState<number | "failed" | null>(null);
  const reset = useDeadlinePassed(typeof copy === "number" ? copy : null);
  const copied = typeof copy === "number" && !reset;
  if (
    !readServerInvite(url, window.desktopBridge ? null : window.location.origin) &&
    !readServerInvite(url, configuredWebOrigin())
  ) {
    return <p role="alert" className="mt-2 text-destructive">{gt`Could not copy`}</p>;
  }
  return (
    <>
      <div className="mt-3 flex items-center gap-2">
        <div className="min-w-0 flex-1">
          <Input
            readOnly
            size="compact"
            font="mono"
            aria-label={gt`Invite link`}
            value={`${url.slice(0, url.indexOf("#"))}#…`}
          />
        </div>
        <Button
          size="sm"
          variant="outline"
          disabled={disabled || copied}
          aria-live="polite"
          onClick={async () => {
            const ok = await writeTextToClipboard(url).catch(() => false);
            setCopy(ok ? Date.now() + 2000 : "failed");
          }}
        >
          {copied ? <CheckIcon aria-hidden /> : <CopyIcon aria-hidden />}
          {copied ? gt`Copied` : gt`Copy link`}
        </Button>
      </div>
      {copy === "failed" ? (
        <p role="alert" className="mt-2 text-destructive">{gt`Could not copy`}</p>
      ) : null}
    </>
  );
}
