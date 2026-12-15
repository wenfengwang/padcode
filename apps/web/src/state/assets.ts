import { createAssetEnvironmentAtoms } from "@t3tools/client-runtime/state/assets";
import { createPaddockProjectFavicons } from "@t3tools/client-runtime/state/paddock-project-favicons";
import { Atom } from "effect/reactivity";

import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { projectFaviconCache } from "../assets/projectFaviconCache";
import { isElectron } from "../env";
import { paddockResourceUrls } from "./paddockResourceUrls";
import { primaryEnvironmentIdAtom } from "./primaryEnvironment";
import { sandboxActivity } from "./sandboxActivity";
import { environmentSession } from "./session";
import { agentGitExec } from "./vcs";

const localMediaEnvironment = Atom.make((get) => {
  if (!isElectron) return null;
  const environmentId = get(primaryEnvironmentIdAtom);
  if (environmentId === null) return null;
  const connection = get(environmentSession.preparedConnectionValueAtom(environmentId));
  const config = get(environmentSession.initialConfigValueAtom(environmentId));
  return connection._tag === "None" || config === null
    ? null
    : { environmentId, httpBaseUrl: connection.value.httpBaseUrl };
});

export const assetEnvironment = createAssetEnvironmentAtoms(
  connectionAtomRuntime,
  localMediaEnvironment,
);

const projectFavicons = createPaddockProjectFavicons({
  exec: agentGitExec,
  sandbox: sandboxActivity,
  resourceUrls: paddockResourceUrls,
  imageCache: projectFaviconCache,
  registry: appAtomRegistry,
});

export const projectFaviconUrlAtom = projectFavicons.urlAtom;

export const refreshProjectFaviconUrl = projectFavicons.refresh;
