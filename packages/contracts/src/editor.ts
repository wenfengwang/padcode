import * as Schema from "effect/Schema";

type EditorDefinition = {
  readonly id: string;
  readonly launchStyle: "direct-path" | "goto" | "line-column";
  readonly remoteScheme?: string;
  readonly jetbrainsProductCode?: string;
};

const EDITORS = [
  { id: "cursor", launchStyle: "goto", remoteScheme: "cursor" },
  { id: "trae", launchStyle: "goto" },
  { id: "kiro", launchStyle: "goto" },
  { id: "vscode", launchStyle: "goto", remoteScheme: "vscode" },
  { id: "vscode-insiders", launchStyle: "goto", remoteScheme: "vscode-insiders" },
  { id: "vscodium", launchStyle: "goto", remoteScheme: "vscodium" },
  { id: "zed", launchStyle: "direct-path", remoteScheme: "zed" },
  { id: "antigravity", launchStyle: "goto" },
  { id: "idea", launchStyle: "line-column", jetbrainsProductCode: "IU" },
  { id: "aqua", launchStyle: "line-column", jetbrainsProductCode: "QA" },
  { id: "clion", launchStyle: "line-column", jetbrainsProductCode: "CL" },
  { id: "datagrip", launchStyle: "line-column", jetbrainsProductCode: "DB" },
  { id: "dataspell", launchStyle: "line-column", jetbrainsProductCode: "DS" },
  { id: "goland", launchStyle: "line-column", jetbrainsProductCode: "GO" },
  { id: "phpstorm", launchStyle: "line-column", jetbrainsProductCode: "PS" },
  { id: "pycharm", launchStyle: "line-column", jetbrainsProductCode: "PY" },
  { id: "rider", launchStyle: "line-column", jetbrainsProductCode: "RD" },
  { id: "rubymine", launchStyle: "line-column", jetbrainsProductCode: "RM" },
  { id: "rustrover", launchStyle: "line-column", jetbrainsProductCode: "RR" },
  { id: "webstorm", launchStyle: "line-column", jetbrainsProductCode: "WS" },
  { id: "file-manager", launchStyle: "direct-path" },
  { id: "devin", launchStyle: "goto" },
] as const satisfies ReadonlyArray<EditorDefinition>;

export const EditorId = Schema.Literals(EDITORS.map((e) => e.id));
export type EditorId = typeof EditorId.Type;

const remoteSchemeOf = (editor: EditorDefinition): string | undefined =>
  editor.remoteScheme ?? (editor.jetbrainsProductCode === undefined ? undefined : "jetbrains");

export const REMOTE_CAPABLE_EDITOR_IDS: ReadonlyArray<EditorId> = EDITORS.flatMap((editor) =>
  remoteSchemeOf(editor) !== undefined ? [editor.id] : [],
);

export const remoteSchemeForEditor = (id: EditorId): string | undefined => {
  const editor = EDITORS.find((candidate) => candidate.id === id);
  return editor === undefined ? undefined : remoteSchemeOf(editor);
};

// `goto` editors share VS Code's `file:line:col` addressing, so their remote schemes also open
// a local file as `<scheme>://file/<absolute path>[:line[:col]]`. Zed and JetBrains differ.
export const LOCAL_FILE_LINK_SCHEMES: ReadonlyArray<string> = EDITORS.flatMap((editor) =>
  editor.launchStyle === "goto" && "remoteScheme" in editor ? [editor.remoteScheme] : [],
);

export const isLocalEditorFileUrl = (url: URL): boolean =>
  LOCAL_FILE_LINK_SCHEMES.includes(url.protocol.slice(0, -1)) &&
  url.host === "file" &&
  url.username.length === 0 &&
  url.password.length === 0 &&
  url.pathname.length > 1;
