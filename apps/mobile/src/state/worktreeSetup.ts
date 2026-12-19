import { createWorktreeSetup, setupCopy } from "@t3tools/client-runtime/paddock-worktree-setup";
import { CryptoDigestAlgorithm, digestStringAsync } from "expo-crypto";
import * as SecureStore from "expo-secure-store";

import * as Dialog from "../components/ui/Dialog";
import { m } from "../i18n/messages";
import { readAgentAccess, readAgentFile } from "./agentFiles";
import { readPaddockAccount } from "./paddockClient";
import { agentGitExec } from "./vcs";

export const prepareWorktreeSetup = createWorktreeSetup({
  account: readPaddockAccount,
  access: readAgentAccess,
  exec: agentGitExec,
  readFile: readAgentFile,
  digest: (value) => digestStringAsync(CryptoDigestAlgorithm.SHA256, value),
  load: SecureStore.getItemAsync,
  save: SecureStore.setItemAsync,
  confirm: ({ path, command, remote }) =>
    new Promise((resolve) => {
      const copy = setupCopy(m, remote);
      const skip = () => resolve("skip");
      Dialog.alert(
        copy.title,
        [copy.description, copy.scope, path, command].join("\n\n"),
        [
          { text: copy.skip, style: "cancel", onPress: skip },
          ...(remote ? [] : [{ text: copy.remember, onPress: () => resolve("remember") }]),
          { text: copy.once, onPress: () => resolve("once") },
        ],
        { onDismiss: skip },
      );
    }),
  report: (title) => Dialog.alert(title),
  resolve: m,
});
