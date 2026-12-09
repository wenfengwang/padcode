import { useAtomMount } from "@effect/atom-react";
import { PaddockProvider } from "@paddockai/react";
import { type ReactNode, useState } from "react";

import type { Me } from "../padcodeApi";
import { agentEnvironmentsAtom } from "../state/agents";
import { paddockClientFor } from "../state/paddockClient";
import { PaddockSessionsFeed } from "../state/paddockSessions";

export function PadcodePaddockProvider({
  me,
  children,
}: {
  readonly me: Me;
  readonly children: ReactNode;
}) {
  const [client] = useState(() => paddockClientFor(me.paddockBaseUrl));
  useAtomMount(agentEnvironmentsAtom);
  return (
    <PaddockProvider client={client}>
      <PaddockSessionsFeed />
      {children}
    </PaddockProvider>
  );
}
