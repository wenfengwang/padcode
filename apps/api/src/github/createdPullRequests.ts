import { parsePullRequestUrl } from "../contract/github.ts";

const COMMAND_START =
  "(?:^|[;&|({`\\n]|\\b(?:do|then|else)\\s)\\s*(?:(?:\\w+=\\S*|env|time|nohup|timeout\\s+\\S+)\\s+)*";
const CREATE_COMMAND = /\bgh\s+pr\s+(?:create|new)\b/u;
const CREATE_RUN = new RegExp(`${COMMAND_START}${CREATE_COMMAND.source}(?=$|[\\s;&|)])`, "gu");
const createCommandCount = (code: string) => [...code.matchAll(CREATE_RUN)].length;

const SHELL_WRAPPER = /^\s*(?:\S*\/)?(?:ba|z|da|k)?sh\s+-l?c\s+(?=["'])([\s\S]*)$/u;
const SHELL_WORD_PIECE = /"((?:\\[\s\S]|[^"\\])*)"|'([^']*)'|\\([\s\S])|(\S)/gu;
const HEREDOC_OPENER = /<<-?[ \t]*(['"]?)(\w+)\1/uy;
const COMMAND_SEPARATOR = /&&|\|\||[;|\n]/u;
const COMMAND_SEPARATORS = new RegExp(COMMAND_SEPARATOR, "gu");
const LISTS_CHANGE_REQUESTS = /\bgh\s+(?:pr\s+(?:list|status)|search\s+prs|api)\b/u;
const URL_LINE = /^[ \t]*(https?:\/\/\S+)[ \t]*$/gmu;

function shellScript(input: string): string {
  const [, wrapped] = SHELL_WRAPPER.exec(input) ?? [];
  return wrapped === undefined
    ? input
    : Array.from(
        wrapped.matchAll(SHELL_WORD_PIECE),
        ([, double, single, escaped, bare]) =>
          double?.replace(/\\(["\\$`])/gu, "$1") ?? single ?? escaped ?? bare,
      ).join("");
}

function heredocEnd(script: string, at: number): number | undefined {
  HEREDOC_OPENER.lastIndex = at;
  const [opener, , tag] = HEREDOC_OPENER.exec(script) ?? [];
  if (opener === undefined || tag === undefined) return undefined;
  let lineStart = script.indexOf("\n", at + opener.length);
  if (lineStart === -1) return undefined;
  while (lineStart !== -1) {
    const lineEnd = script.indexOf("\n", lineStart + 1);
    const end = lineEnd === -1 ? script.length : lineEnd;
    if (script.slice(lineStart + 1, end).trim() === tag) return end;
    lineStart = lineEnd;
  }
  return script.length;
}

function doubleQuoteEnd(script: string, at: number): number {
  let index = at + 1;
  while (index < script.length) {
    const char = script[index];
    if (char === '"') return index + 1;
    if (char === "\\") {
      index += 2;
      continue;
    }
    if (script.startsWith("$(", index)) {
      let opener = index + 2;
      while (opener < script.length && !'"()'.includes(script[opener] ?? "")) {
        if (script.startsWith("<<", opener)) break;
        opener++;
      }
      const end = heredocEnd(script, opener);
      index = end ?? index + 2;
      continue;
    }
    index++;
  }
  return script.length;
}

type CarriedText = {
  readonly start: number;
  readonly end: number;
  readonly kind: "escape" | "text" | "heredoc";
};

function carriedText(script: string): ReadonlyArray<CarriedText> {
  const pieces: Array<CarriedText> = [];
  let wordStart = true;
  let index = 0;
  const carry = (end: number, kind: CarriedText["kind"]) => {
    pieces.push({ start: index, end: Math.min(end, script.length), kind });
    index = end;
    wordStart = false;
  };
  while (index < script.length) {
    const char = script[index] ?? "";
    if (char === "\\") carry(index + 2, "escape");
    else if (script.startsWith("$'", index)) {
      let end = index + 2;
      while (end < script.length && script[end] !== "'") end += script[end] === "\\" ? 2 : 1;
      carry(end + 1, "text");
    } else if (char === "'") {
      const close = script.indexOf("'", index + 1);
      carry(close === -1 ? script.length : close + 1, "text");
    } else if (char === '"') carry(doubleQuoteEnd(script, index), "text");
    else if (char === "#" && wordStart) {
      const lineEnd = script.indexOf("\n", index);
      carry(lineEnd === -1 ? script.length : lineEnd, "text");
    } else {
      const end = char === "<" ? heredocEnd(script, index) : undefined;
      if (end !== undefined) carry(end, "heredoc");
      else {
        wordStart = /[\s;&|(]/u.test(char);
        index++;
      }
    }
  }
  return pieces;
}

function replaceCarriedText(script: string, replace: (piece: CarriedText) => string): string {
  let result = "";
  let index = 0;
  for (const piece of carriedText(script)) {
    result += script.slice(index, piece.start) + replace(piece);
    index = piece.end;
  }
  return result + script.slice(index);
}

const shellCode = (script: string) =>
  replaceCarriedText(script, ({ start, end, kind }) =>
    kind === "escape" ? script.slice(start, end) : kind === "heredoc" ? "<<" : "''",
  );

function shellSegments(script: string): ReadonlyArray<string> {
  const masked = replaceCarriedText(script, ({ start, end }) => "_".repeat(end - start));
  const segments: Array<string> = [];
  let start = 0;
  for (const separator of masked.matchAll(COMMAND_SEPARATORS)) {
    segments.push(script.slice(start, separator.index));
    start = separator.index + separator[0].length;
  }
  segments.push(script.slice(start));
  return segments;
}

/**
 * The pull requests a shell command opened: github.com pull request URLs on lines of their own in
 * the output of a command that runs `gh pr create`. One the command also names existed before it
 * ran; more URLs than create commands means something else printed some, so none are taken.
 */
export function pullRequestsCreatedBy(input: string, output: string): ReadonlyArray<string> {
  if (!CREATE_COMMAND.test(input)) return [];
  const script = shellScript(input);
  const code = shellCode(script);
  const creates = createCommandCount(code);
  if (creates === 0) return [];
  const otherCommands = code
    .split(COMMAND_SEPARATOR)
    .filter((part) => createCommandCount(part) === 0)
    .join("\n");
  if (LISTS_CHANGE_REQUESTS.test(otherCommands)) return [];
  const otherScript = shellSegments(script)
    .filter((segment) => createCommandCount(shellCode(segment)) === 0)
    .join("\n");
  const created = new Map<string, string>();
  for (const [, url = ""] of output.matchAll(URL_LINE)) {
    const ref = parsePullRequestUrl(url);
    if (ref === undefined) continue;
    const named = new RegExp(`(?:^|(?<=[\\s#/=("']))${ref.number}(?=$|[\\s);&|/"'])`, "u");
    if (named.test(otherScript)) continue;
    created.set(`${ref.owner}/${ref.name}#${ref.number}`.toLowerCase(), url.trim());
  }
  return created.size > creates ? [] : [...created.values()];
}
