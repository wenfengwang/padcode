const LABEL = String.raw`(?:\\.|[^[\]\\\n])`;

const TOKEN = new RegExp(
  [
    String.raw`\[Assistant quote\]\((?<citation>t3-citation:\/\/v1\/[^\s)]+)\)`,
    String.raw`!?\[(?<chipLabel>${LABEL}{0,512})\]\(t3-context:\/\/v1\/(?<chipKind>[a-z][a-z0-9-]{0,39})\/[^\s)]{1,200}\)`,
    String.raw`\[(?<linkLabel>${LABEL}*)\]\((?<href><[^<>\n]*>|[^()\s]*)\)`,
    String.raw`(?<![^\s,(["'])model:[a-zA-Z][a-zA-Z0-9_-]*\/(?<model>[^\s,"']*[^\s,"'.;:!?)\]])`,
  ].join("|"),
  "gu",
);

const IMAGE_CHIP = new RegExp(
  String.raw`!?\[${LABEL}{0,512}\]\(t3-context:\/\/v1\/image\/(?<id>[^\s)]{1,200})\)`,
  "gu",
);

const FILE_CHIP = new RegExp(
  String.raw`!?\[(?<label>${LABEL}{0,512})\]\(t3-context:\/\/v1\/file\/[^\s)]{1,200}\)`,
  "gu",
);

const CITATIONS_OPEN = "<assistant_citations>\n";
const CITATIONS_CLOSE = "</assistant_citations>";

type Groups = Record<string, string | undefined>;

const unescapeLabel = (label: string) =>
  label.replace(
    /\\(.)|&#9(1|3);/g,
    (_match, escaped?: string, code?: string) => escaped ?? (code === "1" ? "[" : "]"),
  );

const quoteText = (text: string, comment: string | null | undefined) =>
  comment === null || comment === undefined ? text : `${text}\nComment: ${comment}`;

const citationText = (source: string, href: string) => {
  try {
    const query = new URL(href).searchParams;
    const text = query.get("text");
    return text ? quoteText(text, query.get("comment")) : source;
  } catch {
    return source;
  }
};

const fileLinkText = (source: string, label: string, href: string) => {
  let path = href.startsWith("<") ? href.slice(1, -1) : href;
  try {
    path = decodeURIComponent(path);
  } catch {}
  if (path === "" || (/^[a-z][a-z0-9+.-]*:/i.test(path) && !/^[a-z]:[\\/]/i.test(path))) {
    return source;
  }
  const name = unescapeLabel(label);
  return path.slice(Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1) === name
    ? name
    : source;
};

const replaceTokens = (
  text: string,
  replace: (source: string, groups: Groups, followedBySpace: boolean) => string,
) =>
  text.replace(TOKEN, (source: string, ...rest: Array<unknown>) => {
    const groups = rest.at(-1) as Groups;
    const offset = rest.at(-3) as number;
    const next = text[offset + source.length];
    return replace(source, groups, next === undefined || /\s/u.test(next));
  });

export const writtenText = (message: {
  readonly metadata?: Readonly<Record<string, unknown>> | null;
}): string | undefined => {
  const written = message.metadata?.text;
  return typeof written === "string" ? written : undefined;
};

export const readableText = (text: string): string =>
  replaceTokens(text, (source, groups, followedBySpace) => {
    if (groups.citation !== undefined) return citationText(source, groups.citation);
    if (groups.chipKind !== undefined) {
      return groups.chipKind === "image" || groups.chipKind === "file"
        ? ""
        : unescapeLabel(groups.chipLabel ?? "");
    }
    if (groups.href !== undefined) {
      return followedBySpace ? fileLinkText(source, groups.linkLabel ?? "", groups.href) : source;
    }
    return groups.model ?? source;
  });

export const searchableText = (text: string): string =>
  replaceTokens(text, (source, groups) => {
    if (groups.citation !== undefined) return citationText(source, groups.citation);
    const label = groups.chipLabel ?? groups.linkLabel;
    if (label === undefined) return source;
    const unescaped = unescapeLabel(label);
    return unescaped === label ? source : unescaped;
  });

export const imageChips = (text: string): number =>
  new Set(Array.from(text.matchAll(IMAGE_CHIP), (match) => match.groups?.id)).size;

export const fileChips = (text: string): ReadonlyArray<string> =>
  Array.from(text.matchAll(FILE_CHIP), (match) => unescapeLabel(match.groups?.label ?? ""));

export const providerText = (text: string): string => {
  const open = text.indexOf(CITATIONS_OPEN);
  if (open === -1) return text;
  const close = text.indexOf(CITATIONS_CLOSE, open);
  const data = text.indexOf("\n[", open + CITATIONS_OPEN.length - 1);
  if (close === -1 || data === -1 || data > close) return text;
  let entries: unknown;
  try {
    entries = JSON.parse(text.slice(data + 1, close));
  } catch {
    return text;
  }
  if (!Array.isArray(entries)) return text;
  const quotes = new Map<string, string>();
  for (const entry of entries as ReadonlyArray<{
    readonly id?: unknown;
    readonly citation?: { readonly text?: unknown; readonly comment?: unknown };
  }>) {
    const quoted = entry?.citation?.text;
    const comment = entry?.citation?.comment;
    if (typeof entry?.id !== "string" || typeof quoted !== "string") return text;
    quotes.set(entry.id, quoteText(quoted, typeof comment === "string" ? comment : null));
  }
  const body = text
    .slice(0, open)
    .replace(
      /\[(assistant-quote-\d+)\]/g,
      (marker: string, id: string) => quotes.get(id) ?? marker,
    );
  return body + text.slice(close + CITATIONS_CLOSE.length);
};

const CONTEXT_ENVELOPE = /\n*<t3_context version="1">\n[\s\S]*?\n<\/t3_context>/gu;
const ATTACHED_FILE = /^Attached file: (.*)$/gmu;
const ATTACHMENT_ONLY_PROMPT =
  "[User attached one or more files without additional text. Respond using the conversation context and the attached files.]";

export const legacyMessage = (
  text: string,
): { readonly text: string; readonly files: ReadonlyArray<string> } => {
  const files = Array.from(text.matchAll(ATTACHED_FILE), (match) => match[1] ?? "");
  const body = providerText(text)
    .replace(CONTEXT_ENVELOPE, "")
    .replace(ATTACHED_FILE, "")
    .replace(/^Ultrathink:\s*/u, "")
    .trim();
  return {
    text: body === "(empty message)" || body === ATTACHMENT_ONLY_PROMPT ? "" : body,
    files,
  };
};
