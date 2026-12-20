import { createInviteInbox } from "@t3tools/client-runtime/padcode-servers";
import * as Linking from "expo-linking";

import { padcodeWebUrl } from "../../padcodeApi";

export const serverInvitation = createInviteInbox();

export function receiveAppLink(url: string): string {
  if (
    !/^https?:\/\/[^/]+\/join(?:[?#]|$)/i.test(url) &&
    !/^padcode(?:-dev|-preview)?:\/*join(?:[?#]|$)/i.test(url)
  )
    return url;
  serverInvitation.receive(url, padcodeWebUrl());
  return Linking.createURL("/join");
}
