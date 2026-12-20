import { useLocation, useRouter, useSearch } from "@tanstack/react-router";

declare module "@tanstack/react-router" {
  interface HistoryState {
    fromServerList?: boolean;
  }
}

export function validateServerSettingsSearch(raw: Record<string, unknown>): {
  server?: string | undefined;
} {
  if (!Object.hasOwn(raw, "server")) return {};
  return {
    server: typeof raw.server === "string" && raw.server.trim() !== "" ? raw.server : undefined,
  };
}

export function useServerSettingsNavigation() {
  const router = useRouter();
  const server = useSearch({
    strict: false,
    select: (search) => validateServerSettingsSearch(search).server,
  });
  const key = useLocation({ select: (location) => location.state.__TSR_key });
  const open = (target: string) => {
    if (router.state.location.state.__TSR_key !== key) return;
    const replace = server !== undefined;
    void router.navigate({
      to: "/settings/connections",
      search: { server: target },
      replace,
      state: replace ? true : { fromServerList: true },
      resetScroll: false,
    });
  };
  const back = () => {
    const { state } = router.state.location;
    if (state.__TSR_key !== key) return;
    if (state.fromServerList && router.history.canGoBack()) {
      router.history.back();
    } else {
      void router.navigate({ to: "/settings/connections", replace: true, resetScroll: false });
    }
  };
  return { server, open, back };
}
