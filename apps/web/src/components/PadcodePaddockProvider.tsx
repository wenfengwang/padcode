import { useAtomMount } from "@effect/atom-react";
import { PaddockClient } from "@paddockai/client";
import { PaddockProvider } from "@paddockai/react";
import { type ReactNode, useState } from "react";

import { fetchPaddockToken, type Me } from "../padcodeApi";
import { agentEnvironmentsAtom } from "../state/agents";

export function PadcodePaddockProvider({
  me,
  children,
}: {
  readonly me: Me;
  readonly children: ReactNode;
}) {
  const [client] = useState(
    () => new PaddockClient({ baseUrl: me.paddockBaseUrl, token: fetchPaddockToken }),
  );
  useAtomMount(agentEnvironmentsAtom);
  return <PaddockProvider client={client}>{children}</PaddockProvider>;
}
