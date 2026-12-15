import type { SourceControlSignInPrompt } from "@t3tools/contracts";
import type { SourceControlAppSignIn } from "@t3tools/client-runtime/source-control-clients";
import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { msg, T, useGT, Var } from "gt-react";
import { CheckIcon, ExternalLinkIcon, CopyIcon } from "lucide-react";
import { useState, type ReactNode } from "react";

import { T3AppIcon } from "~/components/T3AppIcon";
import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { useClientSettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { disconnectGitHub, gitHubConnectUrl, toPadcodeApiError } from "../../padcodeApi";
import { gitHubStatusAtom } from "../../state/github";
import { formatShortTimestamp } from "../../timestampFormat";
import { Button, InlineButton } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { RedactedSensitiveText } from "./RedactedSensitiveText";

type SignInState =
  | { readonly status: "idle" }
  | { readonly status: "starting" }
  | { readonly status: "waiting"; readonly prompt: SourceControlSignInPrompt }
  | { readonly status: "failed"; readonly message: string };

let connectOutcome: string | null | undefined;

function takeConnectOutcome(): string | null {
  if (connectOutcome !== undefined) return connectOutcome;
  const url = new URL(window.location.href);
  connectOutcome = url.searchParams.get("github");
  if (connectOutcome !== null) {
    url.searchParams.delete("github");
    window.history.replaceState(window.history.state, "", url);
  }
  return connectOutcome;
}

function ExternalLink(props: { readonly href: string; readonly children: ReactNode }) {
  return (
    <InlineButton render={<a href={props.href} target="_blank" rel="noreferrer noopener" />}>
      {props.children}
      <ExternalLinkIcon aria-hidden className="size-3" />
    </InlineButton>
  );
}

function AppMark(props: { readonly signedIn: boolean }) {
  return (
    <div className="relative size-10 shrink-0">
      <T3AppIcon className="size-full" />
      {props.signedIn ? (
        <span className="absolute -right-1 -bottom-1 grid size-4 place-items-center rounded-full bg-success text-white ring-2 ring-card">
          <CheckIcon aria-hidden className="size-2.5" strokeWidth={3} />
        </span>
      ) : null}
    </div>
  );
}

/** The device code, one cell per character, as GitHub prints it. */
function DeviceCode(props: { readonly code: string }) {
  return (
    <div className="flex items-center gap-1 font-mono text-lg font-medium">
      <span className="sr-only">{props.code}</span>
      {Array.from(props.code, (char, index) =>
        char === "-" ? (
          <span key={index} aria-hidden className="px-0.5 text-muted-foreground">
            –
          </span>
        ) : (
          <span
            key={index}
            aria-hidden
            className="grid h-10 w-8 place-items-center rounded-md border border-border bg-background shadow-xs"
          >
            {char}
          </span>
        ),
      )}
    </div>
  );
}

export function SourceControlAppSignInSettings({
  appSignIn,
}: {
  readonly appSignIn: SourceControlAppSignIn;
}) {
  const gt = useGT();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const expiryTime = (expiresAt: number) =>
    formatShortTimestamp(new Date(expiresAt).toISOString(), timestampFormat);
  const statusResult = useAtomValue(gitHubStatusAtom);
  const refreshStatus = useAtomRefresh(gitHubStatusAtom);
  const status = AsyncResult.getOrElse(statusResult, () => null);
  const signedIn = status?.connected === true && !status.needsReconnect;
  const account = status?.login ?? null;
  const canSignIn = status?.enabled === true;
  const { copyToClipboard, isCopied } = useCopyToClipboard({
    timeout: 1500,
    target: {
      target: "sign-in code",
      unavailableMessage: msg("Clipboard API is unavailable while copying sign-in code."),
      failureMessage: msg("Failed to copy sign-in code to the clipboard."),
    },
  });
  const [state, setState] = useState<SignInState>(() => {
    switch (takeConnectOutcome()) {
      case "failed":
        return { status: "failed", message: gt`GitHub could not be connected. Try again.` };
      case "cancelled":
        return { status: "failed", message: gt`Connecting GitHub was cancelled.` };
      default:
        return { status: "idle" };
    }
  });
  const statusError = AsyncResult.isFailure(statusResult)
    ? toPadcodeApiError(Cause.squash(statusResult.cause)).message
    : null;

  const signIn = () => {
    setState({ status: "starting" });
    window.location.assign(
      gitHubConnectUrl(`${window.location.pathname}${window.location.search}`),
    );
  };

  const signOut = async () => {
    setState({ status: "idle" });
    try {
      await disconnectGitHub();
    } catch (cause) {
      setState({ status: "failed", message: toPadcodeApiError(cause).message });
    }
    refreshStatus();
  };

  const waiting = !signedIn && state.status === "waiting" ? state.prompt : null;

  let subtitle: ReactNode;
  let action: ReactNode;
  if (signedIn) {
    subtitle =
      account !== null ? (
        <span className="flex min-w-0 items-center gap-1">
          <T>
            Signed in as
            <RedactedSensitiveText
              value={account}
              ariaLabel={gt`Signed-in GitHub account`}
              revealTooltip={gt`Show account`}
              hideTooltip={gt`Hide account`}
            />
          </T>
        </span>
      ) : (
        gt`Signed in`
      );
    action = (
      <Button size="xs" variant="outline" disabled={!canSignIn} onClick={() => void signOut()}>
        <T>Sign out</T>
      </Button>
    );
  } else if (waiting !== null) {
    subtitle = gt`Approve the app on GitHub to finish signing in.`;
    action = (
      <Button size="xs" variant="ghost" onClick={() => setState({ status: "idle" })}>
        <T>Cancel</T>
      </Button>
    );
  } else {
    subtitle =
      status?.needsReconnect === true
        ? gt`GitHub refused the saved access. Sign in again to keep using it in your agents.`
        : gt`Lets your agents use git and gh on GitHub as you.`;
    action = (
      <Button size="xs" disabled={!canSignIn || state.status === "starting"} onClick={signIn}>
        {state.status === "starting" ? <Spinner /> : null}
        {state.status === "failed" ? gt`Try again` : gt`Sign in with GitHub`}
      </Button>
    );
  }

  return (
    <div
      className={cn(
        "overflow-hidden rounded-xl border bg-card",
        state.status === "failed" || statusError !== null
          ? "border-destructive/40"
          : "border-border",
      )}
    >
      <div className="flex items-center gap-3 p-3">
        <AppMark signedIn={signedIn} />
        <div className="min-w-0 flex-1 space-y-0.5">
          <p className="text-sm font-medium text-foreground">{appSignIn.appName}</p>
          <div className="text-xs text-muted-foreground">{subtitle}</div>
        </div>
        <div className="shrink-0">{action}</div>
      </div>

      {waiting !== null ? (
        <div className="grid gap-4 border-t border-border bg-muted/40 px-3 py-4 sm:grid-cols-[auto_1fr] sm:items-center sm:gap-6">
          <div className="flex items-center gap-2">
            <DeviceCode code={waiting.userCode} />
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label={gt`Copy code`}
              onClick={() => copyToClipboard(waiting.userCode, undefined)}
            >
              {isCopied ? <CheckIcon className="size-3.5" /> : <CopyIcon className="size-3.5" />}
            </Button>
          </div>
          <div className="grid gap-2 sm:justify-items-end">
            <Button
              size="sm"
              render={
                <a href={waiting.verificationUri} target="_blank" rel="noreferrer noopener" />
              }
              onClick={() => copyToClipboard(waiting.userCode, undefined)}
            >
              <T>Copy code & open GitHub</T>
              <ExternalLinkIcon aria-hidden className="size-3.5" />
            </Button>
            <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
              <span aria-hidden className="size-1.5 rounded-full bg-warning" />
              <T>
                Waiting for approval · code expires at <Var>{expiryTime(waiting.expiresAt)}</Var>
              </T>
            </p>
          </div>
        </div>
      ) : null}

      {signedIn ? (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
          <span className="min-w-0 flex-1">
            <T>
              Reaches the repositories your GitHub account can access. An organization that
              restricts OAuth apps must grant <Var>{appSignIn.appName}</Var> access first.
            </T>
          </span>
          <ExternalLink href={appSignIn.installUrl}>
            <T>Grant organization access</T>
          </ExternalLink>
          <ExternalLink href={appSignIn.revokeUrl}>
            <T>Manage on GitHub</T>
          </ExternalLink>
        </div>
      ) : null}

      {state.status === "failed" || statusError !== null ? (
        <p
          role="alert"
          className="border-t border-destructive/20 bg-destructive/5 px-3 py-2 text-xs text-destructive"
        >
          {state.status === "failed" ? state.message : statusError}
        </p>
      ) : null}
    </div>
  );
}
