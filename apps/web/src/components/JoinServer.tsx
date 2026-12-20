import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { Link, useRouter } from "@tanstack/react-router";
import {
  invalidServerInvite,
  readServerInvite,
  serverAccessNotice,
  useServerInvite,
} from "@t3tools/client-runtime/padcode-servers";
import type { EnvironmentId } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";
import { useContext, useRef, useState } from "react";

import { useDeadlinePassed } from "../hooks/useDeadline";
import { useStartServerSession } from "../hooks/useScratchProject";
import { type Me, padcodeApiUrl, padcodeServers, signInToDesktop } from "../padcodeApi";
import { receiveServerInvitation, serverInvitation } from "../serverInvitation";
import { agentEnvironmentIdsAtom, refreshAgentDirectory } from "../state/agents";
import { ServerMark } from "./settings/ServerMark";
import { Button, type ButtonSize } from "./ui/button";
import { Input } from "./ui/input";
import { Label } from "./ui/label";
import { Spinner } from "./ui/spinner";
import { StandalonePage, StandalonePageHeader } from "./ui/standalone-page";

export function JoinServer({ me }: { readonly me: Me | null }) {
  const gt = useGT();
  const m = useMessages();
  const { id, token, invalid } = serverInvitation.useInvitation();
  return (
    <StandalonePage>
      {token === null ? (
        <>
          <StandalonePageHeader
            title={gt`Join server`}
            description={
              invalid
                ? m(invalidServerInvite)
                : gt`Paste the invitation link to preview the server.`
            }
          />
          <form
            className="mt-5 flex flex-wrap gap-2"
            autoComplete="off"
            onSubmit={(event) => {
              event.preventDefault();
              const form = event.currentTarget;
              receiveServerInvitation(String(new FormData(form).get("invitation")));
              form.reset();
            }}
          >
            <div className="min-w-0 flex-auto">
              <Input
                type="url"
                required
                name="invitation"
                autoComplete="off"
                spellCheck={false}
                aria-label={gt`Invitation link`}
                placeholder={gt`Invitation link`}
              />
            </div>
            <Button type="submit">{gt`Preview`}</Button>
          </form>
        </>
      ) : me === null ? (
        <InviteSignIn token={token} />
      ) : (
        <InvitePreview key={`${id}:${me.userId}`} token={token} me={me} />
      )}
      <div className="mt-3">
        <Button
          size="sm"
          variant="ghost"
          render={<Link to="/" replace />}
          onClick={() => serverInvitation.clear()}
        >{gt`Cancel`}</Button>
      </div>
    </StandalonePage>
  );
}

function InviteSignIn({
  token,
  inline = false,
}: {
  readonly token: string;
  readonly inline?: boolean;
}) {
  const gt = useGT();
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const signIn = async () => {
    setBusy(true);
    const ok = await signInToDesktop().catch(() => false);
    if (ok) await router.invalidate();
    setFailed(!ok);
    setBusy(false);
  };
  const description = gt`Sign in with your account to preview the invitation. You decide whether to join.`;
  return (
    <>
      {inline ? (
        <p>{description}</p>
      ) : (
        <StandalonePageHeader title={gt`Join server`} description={description} />
      )}
      <div className="mt-5">
        {window.desktopBridge ? (
          <Button disabled={busy} onClick={() => void signIn()}>{gt`Sign in with Paddock`}</Button>
        ) : (
          <form method="post" autoComplete="off" action={padcodeApiUrl("/auth/paddock/start")}>
            <input type="hidden" name="token" value={token} />
            <Button type="submit">{gt`Sign in with Paddock`}</Button>
          </form>
        )}
        {failed ? (
          <p
            role="alert"
            className="mt-2 text-sm text-muted-foreground"
          >{gt`Sign-in was cancelled or failed. Try again.`}</p>
        ) : null}
      </div>
    </>
  );
}

function useInvitePreview(token: string, enter: (id: EnvironmentId) => void) {
  const registry = useContext(RegistryContext);
  return useServerInvite({
    token,
    servers: padcodeServers,
    available: useAtomValue(agentEnvironmentIdsAtom),
    refresh: () => refreshAgentDirectory(registry),
    enter,
  });
}

function InvitePreview({ token, me }: { readonly token: string; readonly me: Me }) {
  const gt = useGT();
  const m = useMessages();
  const invite = useInvitePreview(token, useStartServerSession());
  const { state, retry } = invite;
  if (state.status === "unauthorized") return <InviteSignIn token={token} />;
  if (state.status === "pending") return <Spinner />;
  if (!("server" in state))
    return (
      <>
        <StandalonePageHeader
          title={gt`Join server`}
          description={
            state.status === "invalid"
              ? m(invalidServerInvite)
              : gt`Could not open this invitation.`
          }
        />
        {state.status === "failed" ? (
          <Button variant="outline" onClick={retry}>{gt`Retry`}</Button>
        ) : null}
      </>
    );
  const { server } = state;
  const joined = server.role !== null;
  return (
    <>
      <StandalonePageHeader
        title={<span className="wrap-anywhere">{server.name}</span>}
        description={gt`Signed in as ${{ account: me.email || me.userId }}`}
      />
      <p className="mt-4 text-sm">{m(serverAccessNotice)}</p>
      <p className="mt-2 text-sm text-muted-foreground">
        {joined
          ? gt`You already have access to this server.`
          : gt`Expires ${{ time: new Date(server.expiresAt).toLocaleString() }}`}
      </p>
      <div className="mt-5">
        <InviteAction invite={invite} />
      </div>
    </>
  );
}

function InviteAction({
  invite,
  size = "default",
}: {
  readonly invite: ReturnType<typeof useServerInvite>;
  readonly size?: ButtonSize;
}) {
  const gt = useGT();
  const { state, retry, confirm } = invite;
  if (state.status === "opening") {
    return (
      <div className="flex items-center gap-2">
        <Spinner size="sm" />
        <Button size={size} variant="outline" onClick={retry}>{gt`Retry`}</Button>
      </div>
    );
  }
  if (!("server" in state)) return null;
  return (
    <Button size={size} disabled={state.status === "accepting"} onClick={() => void confirm()}>
      {state.status === "accepting" ? <Spinner size="sm" /> : null}
      {state.server.role === null ? gt`Join server` : gt`Open server`}
    </Button>
  );
}

interface JoinActions {
  readonly onCancel: () => void;
  readonly onJoined: (agentId: string) => void;
}

export function JoinServerPanel({
  webOrigin,
  onCancel,
  onJoined,
}: JoinActions & {
  readonly webOrigin: string | null;
}) {
  const gt = useGT();
  const m = useMessages();
  const field = useRef<HTMLInputElement>(null);
  const [filled, setFilled] = useState(false);
  const [invalid, setInvalid] = useState(false);
  const [token, setToken] = useState<string | null>(null);
  const cancel = () => {
    setToken(null);
    onCancel();
  };
  return (
    <section
      className="w-full max-w-[530px] pt-px"
      onKeyDown={(event) => {
        if (event.key !== "Escape" || event.nativeEvent.isComposing) return;
        event.preventDefault();
        event.stopPropagation();
        cancel();
      }}
    >
      <h2 className="text-lg leading-6.5 font-semibold tracking-tight">{gt`Join server`}</h2>
      {token === null ? (
        <form
          className="mt-7"
          autoComplete="off"
          onSubmit={(event) => {
            event.preventDefault();
            const parsed = readServerInvite(field.current?.value ?? "", webOrigin);
            event.currentTarget.reset();
            setFilled(false);
            setInvalid(parsed === null);
            setToken(parsed);
          }}
        >
          <div className="grid gap-2">
            <Label htmlFor="settings-invite-link">{gt`Invite link`}</Label>
            <Input
              ref={field}
              id="settings-invite-link"
              type="password"
              size="lg"
              autoComplete="off"
              spellCheck={false}
              autoFocus
              required
              aria-invalid={invalid}
              placeholder={gt`Paste an invite link`}
              onChange={(event) => {
                setFilled(event.currentTarget.value.trim() !== "");
                setInvalid(false);
              }}
            />
            {invalid ? (
              <p role="alert" className="text-sm text-destructive">
                {m(invalidServerInvite)}
              </p>
            ) : null}
          </div>
          <div className="mt-6 flex justify-end gap-2">
            <Button size="sm" variant="ghost" onClick={cancel}>{gt`Cancel`}</Button>
            <Button size="sm" type="submit" disabled={!filled}>{gt`Preview`}</Button>
          </div>
        </form>
      ) : (
        <SettingsPreview
          token={token}
          onJoined={onJoined}
          onCancel={cancel}
          onReset={() => setToken(null)}
        />
      )}
    </section>
  );
}

function SettingsPreview({
  token,
  onJoined,
  onCancel,
  onReset,
}: JoinActions & {
  readonly token: string;
  readonly onReset: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const invite = useInvitePreview(token, onJoined);
  const { state, retry } = invite;
  const server = "server" in state ? state.server : null;
  const expired = useDeadlinePassed(
    state.status === "preview" && server?.role === null ? Date.parse(server.expiresAt) : null,
  );
  const invalid = expired || state.status === "invalid";
  return (
    <div className="mt-6 text-xs leading-5 text-muted-foreground">
      {invalid ? (
        <p role="alert">{m(invalidServerInvite)}</p>
      ) : state.status === "unauthorized" ? (
        <InviteSignIn token={token} inline />
      ) : state.status === "failed" ? (
        <p role="alert">{gt`Could not open this invitation.`}</p>
      ) : server ? (
        <>
          <div className="mb-4.5 flex items-center gap-3">
            <ServerMark name={server.name} />
            <div className="min-w-0">
              <h3 className="text-sm leading-5.25 font-semibold wrap-anywhere text-foreground">
                <bdi>{server.name}</bdi>
              </h3>
              {server.role === null ? (
                <p>{gt`Expires ${{ time: new Date(server.expiresAt).toLocaleString() }}`}</p>
              ) : null}
            </div>
          </div>
          {server.role !== null ? (
            <p>{gt`You already have access to this server.`}</p>
          ) : (
            <>
              <p>{gt`You’ll see the full session history and all new sessions. You can start a session, continue anyone’s work or delete any session.`}</p>
              <p className="mt-1.5">{gt`You can edit files, run commands and use credentials in the shared sandbox. Only the owner can manage the server.`}</p>
            </>
          )}
        </>
      ) : (
        <Spinner size="sm" />
      )}
      <div className="mt-6 flex items-center justify-end gap-2">
        <Button
          size="sm"
          variant="ghost"
          disabled={state.status === "accepting"}
          onClick={onCancel}
        >{gt`Cancel`}</Button>
        {invalid ? (
          <Button size="sm" variant="outline" onClick={onReset}>{gt`Try another link`}</Button>
        ) : state.status === "failed" ? (
          <Button size="sm" variant="outline" onClick={retry}>{gt`Retry`}</Button>
        ) : (
          <InviteAction invite={invite} size="sm" />
        )}
      </div>
    </div>
  );
}
