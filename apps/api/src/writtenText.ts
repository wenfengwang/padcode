const TOKEN = new RegExp(
  [
    String.raw`\[Assistant quote\]\((?<citation>t3-citation:\/\/v1\/[^\s)]+)\)`,
    String.raw`!?\[(?<chipLabel>[^[\]\n]{0,512})\]\(t3-context:\/\/v1\/(?<chipKind>[a-z][a-z0-9-]{0,39})\/[^\s)]{1,200}\)`,
    String.raw`\[(?<linkLabel>(?:\\.|[^[\]\\\n])*)\]\((?<href><[^<>\n]*>|[^()\s]*)\)`,
    String.raw`(?<![^\s,(["'])model:[a-zA-Z][a-zA-Z0-9_-]*\/(?<model>[^\s,"']*[^\s,"'.;:!?)\]])`,
  ].join("|"),
  "gu",
);

const unescapeLabel = (label: string) =>
  label.replace(
    /\\(.)|&#9(1|3);/g,
    (_match, escaped?: string, code?: string) => escaped ?? (code === "1" ? "[" : "]"),
  );

const citationText = (source: string, href: string) => {
  try {
    const query = new URL(href).searchParams;
    const text = query.get("text");
    if (!text) return source;
    const comment = query.get("comment");
    return comment === null ? text : `${text}\nComment: ${comment}`;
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

/** The user's written text of a message, when the app wrote it into `metadata.text`. */
export const writtenText = (message: {
  readonly metadata?: Readonly<Record<string, unknown>> | null;
}): string | undefined => {
  const written = message.metadata?.text;
  return typeof written === "string" ? written : undefined;
};

/**
 * Written text as it reads: a quote link becomes its words and comment, a chip its label (an image
 * nothing), a file mention its name and a model mention its model.
 */
export const readableText = (text: string): string =>
  text.replace(TOKEN, (source: string, ...rest: Array<unknown>) => {
    const groups = rest.at(-1) as Record<string, string | undefined>;
    if (groups.citation !== undefined) return citationText(source, groups.citation);
    if (groups.chipKind !== undefined) {
      return groups.chipKind === "image" ? "" : unescapeLabel(groups.chipLabel ?? "");
    }
    if (groups.href !== undefined) return fileLinkText(source, groups.linkLabel ?? "", groups.href);
    return groups.model ?? source;
  });
