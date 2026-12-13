const CITATION_LINK = /\[Assistant quote\]\((t3-citation:\/\/v1\/[^\s)]+)\)/g;
const CONTEXT_LINK = /(!?)\[([^[\]\n]{0,512})\]\(t3-context:\/\/v1\/[^\s)]{1,200}\)/g;
const LINK = /\[((?:\\.|[^[\]\\\n])*)\]\((?:<[^<>\n]*>|[^()\s]*)\)/g;
const MODEL_MENTION = /(?<![^\s,(["'])model:[a-zA-Z][a-zA-Z0-9_-]*\/([^\s,"']*[^\s,"'.;:!?)\]])/gu;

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

const unescapeLabel = (label: string) =>
  label.replace(
    /\\(.)|&#9(1|3);/g,
    (_match, escaped?: string, code?: string) => escaped ?? (code === "1" ? "[" : "]"),
  );

/** The user's written text of a message, when the app wrote it into `metadata.text`. */
export const writtenText = (message: {
  readonly metadata?: Readonly<Record<string, unknown>> | null;
}): string | undefined => {
  const written = message.metadata?.text;
  return typeof written === "string" ? written : undefined;
};

/**
 * Written text as it reads: a quote link becomes its words and comment, a chip its label (an image
 * nothing), any other link its label and a model mention its model.
 */
export const readableText = (text: string): string =>
  text
    .replace(CITATION_LINK, citationText)
    .replace(CONTEXT_LINK, (_source, image: string, label: string) => (image ? "" : label))
    .replace(LINK, (_source, label: string) => unescapeLabel(label))
    .replace(MODEL_MENTION, (_source, model: string) => model);
