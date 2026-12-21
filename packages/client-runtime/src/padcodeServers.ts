import { EnvironmentId } from "@t3tools/contracts";
import { SandboxProviderOption } from "@t3tools/padcode-api/contract/agents";
import {
  ServerInviteRequest,
  type ServerInvite,
  type ServerInvitePreview,
  type ServerMembers,
} from "@t3tools/padcode-api/contract/servers";
import * as Schema from "effect/Schema";
import { mFallback, msg, type M } from "gt-i18n";
import { useEffect, useEffectEvent, useState, useSyncExternalStore } from "react";

import type { PadcodeApiRequest } from "./padcodeShares.ts";

const isToken = Schema.is(ServerInviteRequest.fields.token);
const decodeSandboxProviders = Schema.decodeUnknownSync(
  Schema.Struct({ data: Schema.Array(SandboxProviderOption) }),
);

export function readServerInvite(link: string, webUrl: string | null): string | null {
  if (!webUrl || !/^https?:\/\//.test(webUrl)) return null;
  const prefix = `${webUrl.replace(/\/$/, "")}/join#`;
  const value = link.trim();
  if (!value.startsWith(prefix)) return null;
  const token = value.slice(prefix.length);
  return isToken(token) ? token : null;
}

/** A single transient hand-off. Routes, history, storage and analytics only see /join. */
export function createInviteInbox() {
  let current = { id: 0, token: null as string | null, invalid: false };
  const listeners = new Set<() => void>();
  const read = () => current;
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };
  function set(token: string | null, invalid: boolean) {
    current = { id: current.id + 1, token, invalid };
    for (const listener of listeners) listener();
  }
  return {
    receive: (link: string, webUrl: string | null) => {
      const token = readServerInvite(link, webUrl);
      set(token, token === null);
    },
    clear: () => set(null, false),
    useInvitation: () => useSyncExternalStore(subscribe, read),
  };
}

export function createPadcodeServers(request: PadcodeApiRequest) {
  const path = (id: string) => `/paddock/agents/${encodeURIComponent(id)}`;
  const open = (action: "preview" | "accept", token: string) =>
    request<ServerInvitePreview>(`/paddock/invites/${action}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token } satisfies ServerInviteRequest),
      redirect: "error",
    });
  return {
    list: (id: string) => request<ServerMembers>(`${path(id)}/members`),
    replace: (id: string) => request<ServerInvite>(`${path(id)}/invite`, { method: "POST" }),
    revoke: (id: string) => request<void>(`${path(id)}/invite`, { method: "DELETE" }),
    remove: (id: string, userId: string) =>
      request<void>(`${path(id)}/members/${encodeURIComponent(userId)}`, { method: "DELETE" }),
    preview: (token: string) => open("preview", token),
    accept: (token: string) => open("accept", token),
    sandboxProviders: async () =>
      decodeSandboxProviders(await request<unknown>("/paddock/sandbox-providers")),
  };
}

type Servers = ReturnType<typeof createPadcodeServers>;

export const serverAccessNotice = msg(
  "Members can read all past and future sessions, edit or delete work, and use shared sandbox files, the terminal and connected services.",
);
export const serverInviteNotice = msg(
  "Anyone with this link can sign in and join, even if forwarded. It works repeatedly for 24 hours. Replacing or revoking it invalidates the link, not membership.",
);
export const serverRemovalNotice = msg(
  "This also revokes the invitation link. Sessions stay, and existing connections may keep working briefly.",
);
export const invalidServerInvite = msg(
  "This invitation is invalid or has expired. Ask the server owner for a new link.",
);

export function useServerMembers(servers: Servers, id: string) {
  const [listing, setListing] = useState<ServerMembers | null>(null);
  const [created, setCreated] = useState<ServerInvite | null>(null);
  const [request, setRequest] = useState<"loading" | "updating" | null>("loading");
  const busy = request !== null;
  const [failed, setFailed] = useState(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetch the current membership on opening and explicit refresh
  useEffect(() => {
    if (request !== "loading") return;
    let current = true;
    void servers.list(id).then(
      (result) => {
        if (!current) return;
        setListing(result);
        setCreated((link) => (link?.expiresAt === result.inviteExpiresAt ? link : null));
        setRequest(null);
      },
      () => {
        if (!current) return;
        setListing(null);
        setCreated(null);
        setFailed(true);
        setRequest(null);
      },
    );
    return () => {
      current = false;
    };
  }, [servers, id, request]);

  const refresh = () => {
    setRequest("loading");
    setFailed(false);
  };
  const update = async (action: "replace" | "revoke" | { remove: string }) => {
    if (busy || !listing) return;
    setRequest("updating");
    setFailed(false);
    setCreated(null);
    try {
      if (action === "replace") {
        const link = await servers.replace(id);
        setCreated(link);
        setListing({ ...listing, inviteExpiresAt: link.expiresAt });
      } else {
        if (action === "revoke") await servers.revoke(id);
        else await servers.remove(id, action.remove);
        setListing({
          inviteExpiresAt: null,
          members:
            action === "revoke"
              ? listing.members
              : listing.members.filter(({ userId }) => userId !== action.remove),
        });
      }
    } catch {
      setFailed(true);
    }
    setRequest(null);
  };
  return { listing, created, busy, failed, refresh, update };
}

type Invitation =
  | { status: "pending" | "failed" | "invalid" | "unauthorized" }
  | { status: "preview" | "accepting" | "opening"; server: ServerInvitePreview };

function invitationFailure(error: unknown): Invitation {
  if (typeof error === "object" && error !== null && "status" in error) {
    if (error.status === 404) return { status: "invalid" };
    if (error.status === 401) return { status: "unauthorized" };
  }
  return { status: "failed" };
}

/** Mount for one invitation and one signed-in account. Only confirm may accept an invitation. */
export function useServerInvite(input: {
  servers: Servers;
  token: string;
  available: ReadonlySet<EnvironmentId>;
  refresh: () => void;
  enter: (id: EnvironmentId) => void;
}) {
  const { servers, token, available } = input;
  const [state, setState] = useState<Invitation>({ status: "pending" });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- preview the invitation with the signed-in account, without joining
  useEffect(() => {
    if (state.status !== "pending") return;
    let current = true;
    void servers.preview(token).then(
      (server) => {
        if (current) setState({ status: "preview", server });
      },
      (error: unknown) => {
        if (current) setState(invitationFailure(error));
      },
    );
    return () => {
      current = false;
    };
  }, [servers, token, state.status]);

  const enter = useEffectEvent(input.enter);
  const requested = state.status === "opening" ? EnvironmentId.make(state.server.agentId) : null;
  const target = requested && available.has(requested) ? requested : undefined;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- navigate only when the refreshed directory can serve this exact server
  useEffect(() => {
    if (target !== undefined) enter(target);
  }, [target]);

  const confirm = async () => {
    if (state.status !== "preview") return;
    let server = state.server;
    if (server.role === null) {
      setState({ status: "accepting", server });
      try {
        server = await servers.accept(token);
      } catch (error) {
        setState(invitationFailure(error));
        return;
      }
      if (server.role === null || server.agentId !== state.server.agentId) {
        setState({ status: "invalid" });
        return;
      }
    }
    input.refresh();
    setState({ status: "opening", server });
  };
  const retry = () => {
    if (state.status === "opening") {
      if (target) input.enter(target);
      else input.refresh();
      return;
    }
    setState({ status: "pending" });
  };
  return { state, confirm, retry };
}

/** The sandbox provider field of a new server, worded the same in every app. */
export const sandboxProviderCopy = {
  label: msg("Sandbox provider"),
  placeholder: msg("Select a sandbox provider"),
  empty: msg("No sandbox providers available"),
  loadFailed: msg("Could not load sandbox providers"),
  default: msg("Default"),
  notAvailable: msg("Not available"),
  inUse: msg({ context: "sandbox provider occupied by another server" })`In use`,
  retry: msg("Retry"),
};

/** Why Padcode refused a new server's sandbox provider, or null for a failure with another cause. */
export function sandboxProviderRefusal(code: string, resolve: M = mFallback): string | null {
  if (code === "sandbox_provider_in_use")
    return resolve(msg("This sandbox provider is already in use."));
  if (code === "sandbox_provider_unavailable")
    return resolve(msg("This sandbox provider is unavailable."));
  return null;
}

/**
 * The instance a newly read list leaves chosen. `undefined` is a form that has read no list yet:
 * only then is the default chosen for the user. A later list keeps a choice while it is listed and
 * not in use, and never falls back to another instance.
 */
export function sandboxProviderChoice(
  chosen: string | null | undefined,
  providers: ReadonlyArray<SandboxProviderOption>,
): string | null {
  const choice =
    chosen === undefined
      ? providers.find((provider) => provider.default)
      : providers.find(({ id }) => id === chosen);
  return choice === undefined || choice.inUse ? null : choice.id;
}

export interface SandboxProviders {
  /** The instances of the last read a new server can use, in listed order, while it is ready. */
  readonly providers: ReadonlyArray<SandboxProviderOption>;
  /** The instances of the last read already in use, in listed order, while it is ready. */
  readonly inUse: ReadonlyArray<SandboxProviderOption>;
  /** The instance of `providers` to create the server on; `select` ignores any other id. */
  readonly selected: SandboxProviderOption | null;
  readonly select: (id: string) => void;
  readonly status: "loading" | "ready" | "error";
  readonly reload: () => void;
}

/**
 * The sandbox provider of a new server's create form. Mount it with the form and key the form by
 * the signed-in account: each mount reads the list again, and unmounting drops a late answer.
 */
export function useSandboxProviders(servers: Pick<Servers, "sandboxProviders">): SandboxProviders {
  const [listing, setListing] = useState<
    | {
        readonly providers: ReadonlyArray<SandboxProviderOption>;
        readonly inUse: ReadonlyArray<SandboxProviderOption>;
      }
    | "loading"
    | "error"
  >("loading");
  const [chosen, setChosen] = useState<string | null | undefined>(undefined);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads the instances from the Padcode API while the form is mounted, and again on reload
  useEffect(() => {
    if (listing !== "loading") return;
    let current = true;
    void servers.sandboxProviders().then(
      ({ data }) => {
        if (!current) return;
        setListing({
          providers: data.filter((provider) => !provider.inUse),
          inUse: data.filter((provider) => provider.inUse),
        });
        setChosen((choice) => sandboxProviderChoice(choice, data));
      },
      () => {
        if (current) setListing("error");
      },
    );
    return () => {
      current = false;
    };
  }, [servers, listing]);

  const providers = typeof listing === "object" ? listing.providers : [];
  return {
    providers,
    inUse: typeof listing === "object" ? listing.inUse : [],
    selected: providers.find(({ id }) => id === chosen) ?? null,
    select: (id) => {
      if (providers.some((provider) => provider.id === id)) setChosen(id);
    },
    status: typeof listing === "object" ? "ready" : listing,
    reload: () => setListing("loading"),
  };
}
