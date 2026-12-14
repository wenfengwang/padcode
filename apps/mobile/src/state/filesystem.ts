import { createFilesystemEnvironmentAtoms } from "@t3tools/client-runtime/state/filesystem";

import { connectionAtomRuntime } from "../connection/runtime";
import { browseAgentFolders } from "./agentFiles";

export const filesystemEnvironment = {
  ...createFilesystemEnvironmentAtoms(connectionAtomRuntime),
  browse: browseAgentFolders,
};
