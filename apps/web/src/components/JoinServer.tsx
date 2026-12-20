import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { Link, useRouter } from "@tanstack/react-router";
import {
  invalidServerInvite,
  serverAccessNotice,
  useServerInvite,
} from "@t3tools/client-runtime/padcode-servers";
import { useGT, useMessages } from "gt-react";
import { useContext, useState } from "react";

import { useScratchProject } from "../hooks/useScratchProject";
import { type Me, padcodeApiUrl, padcodeServers, signInToDesktop } from "../padcodeApi";
import { receiveServerInvitation, serverInvitation } from "../serverInvitation";
import { agentEnvironmentIdsAtom, refreshAgentDirectory } from "../state/agents";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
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

function InviteSignIn({ token }: { readonly token: string }) {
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
  return (
    <>
      <StandalonePageHeader
        title={gt`Join server`}
        description={gt`Sign in with your account to preview the invitation. You decide whether to join.`}
      />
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

function InvitePreview({ token, me }: { readonly token: string; readonly me: Me }) {
  const gt = useGT();
  const m = useMessages();
  const registry = useContext(RegistryContext);
  const { startScratchThread } = useScratchProject();
  const { state, confirm, retry } = useServerInvite({
    token,
    servers: padcodeServers,
    available: useAtomValue(agentEnvironmentIdsAtom),
    refresh: () => refreshAgentDirectory(registry),
    enter: (environmentId) => void startScratchThread(environmentId),
  });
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
        {state.status === "opening" ? (
          <div className="flex items-center gap-2">
            <Spinner size="sm" />
            <Button variant="outline" onClick={retry}>{gt`Retry`}</Button>
          </div>
        ) : (
          <Button disabled={state.status === "accepting"} onClick={() => void confirm()}>
            {state.status === "accepting" ? <Spinner size="sm" /> : null}
            {joined ? gt`Open server` : gt`Join server`}
          </Button>
        )}
      </div>
    </>
  );
}
