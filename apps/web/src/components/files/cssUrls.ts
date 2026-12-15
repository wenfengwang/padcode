type Token =
  | { readonly type: "string"; readonly text: string; readonly value: string }
  | { readonly type: "url"; readonly text: string; readonly value: string }
  | { readonly type: "function" | "at-keyword"; readonly text: string; readonly name: string }
  | {
      readonly type:
        | "whitespace"
        | "comment"
        | "bad-string"
        | "bad-url"
        | "ident"
        | "hash"
        | "number"
        | "delim"
        | "cdo"
        | "cdc"
        | ","
        | ":"
        | ";"
        | "("
        | ")"
        | "["
        | "]"
        | "{"
        | "}";
      readonly text: string;
    };

const asciiLower = (value: string) =>
  value.replace(/[A-Z]/g, (char) => String.fromCharCode(char.charCodeAt(0) + 32));

const isDigit = (code: number) => code >= 48 && code <= 57;
const isHexDigit = (code: number) =>
  isDigit(code) || (code >= 65 && code <= 70) || (code >= 97 && code <= 102);
const isWhitespace = (code: number) => code === 32 || code === 9 || code === 10;
const isIdentStart = (code: number) =>
  (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95 || code >= 0x80;
const isIdent = (code: number) => isIdentStart(code) || isDigit(code) || code === 45;
const isNonPrintable = (code: number) =>
  code <= 8 || code === 11 || (code >= 14 && code <= 31) || code === 127;

const singleCharTokens: Record<string, Token["type"]> = {
  ",": ",",
  ":": ":",
  ";": ";",
  "(": "(",
  ")": ")",
  "[": "[",
  "]": "]",
  "{": "{",
  "}": "}",
};

function tokenize(source: string): Token[] {
  const css = source.replace(/\r\n?|\f/g, "\n").replaceAll("\0", "\uFFFD");
  const at = (index: number) => css.charCodeAt(index);
  const validEscape = (index: number) => at(index) === 92 && at(index + 1) !== 10;
  const startsIdent = (index: number) =>
    at(index) === 45
      ? isIdentStart(at(index + 1)) || at(index + 1) === 45 || validEscape(index + 1)
      : isIdentStart(at(index)) || validEscape(index);
  const startsNumber = (index: number) => {
    const code = at(index);
    if (code === 43 || code === 45)
      return isDigit(at(index + 1)) || (at(index + 1) === 46 && isDigit(at(index + 2)));
    return code === 46 ? isDigit(at(index + 1)) : isDigit(code);
  };
  const tokens: Token[] = [];
  let i = 0;

  function escape() {
    if (i >= css.length) return "\uFFFD";
    if (!isHexDigit(at(i))) return css[i++]!;
    const start = i;
    while (i - start < 6 && isHexDigit(at(i))) i++;
    const code = Number.parseInt(css.slice(start, i), 16);
    if (isWhitespace(at(i))) i++;
    return code === 0 || (code >= 0xd800 && code <= 0xdfff) || code > 0x10ffff
      ? "\uFFFD"
      : String.fromCodePoint(code);
  }
  function identSequence() {
    let value = "";
    for (;;) {
      if (isIdent(at(i))) value += css[i++];
      else if (validEscape(i)) {
        i++;
        value += escape();
      } else return value;
    }
  }
  function numeric() {
    if (at(i) === 43 || at(i) === 45) i++;
    while (isDigit(at(i))) i++;
    if (at(i) === 46 && isDigit(at(i + 1))) for (i += 2; isDigit(at(i));) i++;
    if (
      (at(i) === 69 || at(i) === 101) &&
      (isDigit(at(i + 1)) || ((at(i + 1) === 43 || at(i + 1) === 45) && isDigit(at(i + 2))))
    )
      for (i += isDigit(at(i + 1)) ? 2 : 3; isDigit(at(i));) i++;
    if (startsIdent(i)) identSequence();
    else if (at(i) === 37) i++;
  }
  function badUrlRemnants() {
    while (i < css.length) {
      if (at(i) === 41) {
        i++;
        return;
      }
      if (validEscape(i)) {
        i++;
        escape();
      } else i++;
    }
  }
  function url(start: number): Token {
    let value = "";
    while (isWhitespace(at(i))) i++;
    for (;;) {
      if (i >= css.length) return { type: "url", text: css.slice(start, i), value };
      const code = at(i);
      if (code === 41) {
        i++;
        return { type: "url", text: css.slice(start, i), value };
      }
      if (isWhitespace(code)) {
        while (isWhitespace(at(i))) i++;
        if (i >= css.length || at(i) === 41) {
          if (i < css.length) i++;
          return { type: "url", text: css.slice(start, i), value };
        }
        badUrlRemnants();
        return { type: "bad-url", text: css.slice(start, i) };
      }
      if (code === 34 || code === 39 || code === 40 || isNonPrintable(code)) {
        badUrlRemnants();
        return { type: "bad-url", text: css.slice(start, i) };
      }
      if (code === 92) {
        if (!validEscape(i)) {
          badUrlRemnants();
          return { type: "bad-url", text: css.slice(start, i) };
        }
        i++;
        value += escape();
      } else value += css[i++];
    }
  }
  function identLike(start: number): Token {
    const name = identSequence();
    if (at(i) !== 40) return { type: "ident", text: css.slice(start, i) };
    i++;
    if (asciiLower(name) === "url") {
      while (isWhitespace(at(i)) && isWhitespace(at(i + 1))) i++;
      const next = isWhitespace(at(i)) ? at(i + 1) : at(i);
      if (next !== 34 && next !== 39) return url(start);
    }
    return { type: "function", text: css.slice(start, i), name: asciiLower(name) };
  }
  function string(start: number): Token {
    const quote = at(i++);
    let value = "";
    for (;;) {
      if (i >= css.length) return { type: "string", text: css.slice(start, i), value };
      const code = at(i);
      if (code === quote) {
        i++;
        return { type: "string", text: css.slice(start, i), value };
      }
      if (code === 10) return { type: "bad-string", text: css.slice(start, i) };
      if (code === 92) {
        i++;
        if (i >= css.length) continue;
        if (at(i) === 10) i++;
        else value += escape();
      } else value += css[i++];
    }
  }

  while (i < css.length) {
    const start = i;
    const code = at(i);
    const char = css[i]!;
    if (code === 47 && at(i + 1) === 42) {
      const end = css.indexOf("*/", i + 2);
      i = end < 0 ? css.length : end + 2;
      tokens.push({ type: "comment", text: css.slice(start, i) });
    } else if (isWhitespace(code)) {
      while (isWhitespace(at(i))) i++;
      tokens.push({ type: "whitespace", text: css.slice(start, i) });
    } else if (code === 34 || code === 39) tokens.push(string(start));
    else if (Object.hasOwn(singleCharTokens, char)) {
      i++;
      tokens.push({ type: singleCharTokens[char]!, text: char } as Token);
    } else if (code === 35) {
      i++;
      if (isIdent(at(i)) || validEscape(i)) identSequence();
      tokens.push({ type: i - start > 1 ? "hash" : "delim", text: css.slice(start, i) });
    } else if (code === 45 && !startsNumber(i) && at(i + 1) === 45 && at(i + 2) === 62) {
      i += 3;
      tokens.push({ type: "cdc", text: "-->" });
    } else if (code === 60 && css.startsWith("<!--", i)) {
      i += 4;
      tokens.push({ type: "cdo", text: "<!--" });
    } else if (code === 64 && startsIdent(i + 1)) {
      i++;
      const name = asciiLower(identSequence());
      tokens.push({ type: "at-keyword", text: css.slice(start, i), name });
    } else if (startsNumber(i)) {
      numeric();
      tokens.push({ type: "number", text: css.slice(start, i) });
    } else if (startsIdent(i)) tokens.push(identLike(start));
    else {
      i++;
      tokens.push({ type: "delim", text: char });
    }
  }
  return tokens;
}

const urlFunctions = new Set(["url", "src"]);
const imageSetFunctions = new Set(["image-set", "-webkit-image-set"]);
const imageSetMembers = new Set([
  ...urlFunctions,
  ...imageSetFunctions,
  "type",
  "linear-gradient",
  "radial-gradient",
  "conic-gradient",
  "repeating-linear-gradient",
  "repeating-radial-gradient",
  "repeating-conic-gradient",
  "-webkit-linear-gradient",
  "-webkit-radial-gradient",
  "-webkit-repeating-linear-gradient",
  "-webkit-repeating-radial-gradient",
]);
const imageSetTokens = new Set<Token["type"]>(["whitespace", "comment", ",", "number"]);
const closerOf: Partial<Record<Token["type"], Token["type"]>> = {
  "(": ")",
  "[": "]",
  "{": "}",
  function: ")",
};
const MAX_NESTING = 32;

const quotedUrl = (url: string) => `url("${url.replace(/["\\]/g, "\\$&").replace(/\n/g, "\\a ")}")`;

/**
 * Rewrites every URL CSS can load — `url()` in any spelling, `src()`, and the strings of
 * `image-set()` and `-webkit-image-set()` — to what `resolve` returns, or `url(about:blank)` when
 * it returns "". A URL `resolve` returns unchanged keeps its written form. A declaration or rule holding anything it cannot resolve (a bad URL, an `@import`,
 * or a member of an image set other than a string, URL, gradient, type or resolution) is dropped.
 */
export async function rewriteCssUrls(
  css: string,
  resolve: (href: string) => Promise<string> | string,
): Promise<string> {
  const tokens = tokenize(css);
  let i = 0;
  const reference = async (href: string, written: string) => {
    const url = await resolve(href);
    return url === href ? written : url ? quotedUrl(url) : "url(about:blank)";
  };
  const dropped = { text: "", drop: true } as const;

  function skipBlock(closer: Token["type"]) {
    const open = [closer];
    while (i < tokens.length && open.length) {
      const token = tokens[i++]!;
      if (token.type === open.at(-1)) open.pop();
      else {
        const nested = closerOf[token.type];
        if (nested) open.push(nested);
      }
    }
  }
  function skipSpace() {
    while (tokens[i]?.type === "whitespace" || tokens[i]?.type === "comment") i++;
  }

  async function component(
    imageSet: boolean,
    depth: number,
  ): Promise<{ readonly text: string; readonly drop: boolean }> {
    const token = tokens[i++]!;
    if (token.type === "url")
      return { text: await reference(token.value, token.text), drop: false };
    if (token.type === "string")
      return {
        text: imageSet ? await reference(token.value, token.text) : token.text,
        drop: false,
      };
    const closer = closerOf[token.type];
    if (token.type === "function") {
      if (depth >= MAX_NESTING || (imageSet && !imageSetMembers.has(token.name))) {
        skipBlock(")");
        return dropped;
      }
      if (urlFunctions.has(token.name)) {
        const start = i - 1;
        skipSpace();
        const argument = tokens[i];
        if (argument?.type !== "string") {
          skipBlock(")");
          return dropped;
        }
        i++;
        skipSpace();
        if (tokens[i]?.type !== ")") {
          skipBlock(")");
          return dropped;
        }
        i++;
        const written = tokens
          .slice(start, i)
          .map((part) => part.text)
          .join("");
        return { text: await reference(argument.value, written), drop: false };
      }
      const inner = await sequence(")", imageSetFunctions.has(token.name), depth + 1);
      return { text: `${token.text}${inner.text})`, drop: inner.drop };
    }
    if (closer) {
      if (imageSet || depth >= MAX_NESTING) {
        skipBlock(closer);
        return dropped;
      }
      const inner = await sequence(closer, false, depth + 1);
      return { text: `${token.text}${inner.text}${closer}`, drop: inner.drop };
    }
    if (token.type === "bad-url" || (imageSet && !imageSetTokens.has(token.type))) return dropped;
    return { text: token.text, drop: false };
  }

  async function sequence(closer: Token["type"], imageSet: boolean, depth: number) {
    let text = "";
    let drop = false;
    while (i < tokens.length && tokens[i]!.type !== closer) {
      const part = await component(imageSet, depth);
      text += part.text;
      drop ||= part.drop;
    }
    i++;
    return { text, drop };
  }

  async function rules(closer: Token["type"] | null, depth: number): Promise<string> {
    let text = "";
    let start = 0;
    let drop = false;
    let verbatim = false;
    const finish = () => {
      if (drop) text = text.slice(0, start);
      drop = false;
      verbatim = false;
      start = text.length;
    };
    while (i < tokens.length && tokens[i]!.type !== closer) {
      const token = tokens[i]!;
      if (token.type === ";") {
        i++;
        if (!drop) text += ";";
        finish();
      } else if (token.type === "{") {
        i++;
        if (drop || depth >= MAX_NESTING) {
          skipBlock("}");
          drop = true;
        } else text += `{${await rules("}", depth + 1)}}`;
        finish();
      } else if (verbatim) {
        i++;
        text += token.text;
      } else if (token.type === "at-keyword" && token.name === "namespace") {
        i++;
        text += token.text;
        verbatim = true;
      } else {
        if (token.type === "at-keyword" && token.name === "import") drop = true;
        const part = await component(false, depth);
        text += part.text;
        drop ||= part.drop;
      }
    }
    i++;
    if (drop) text = text.slice(0, start);
    return text;
  }

  return rules(null, 0);
}

/**
 * The `@import` rules that open a stylesheet, in order, and the stylesheet after them. Each target
 * is the URL as written; `condition` is the media, supports or layer text that follows it.
 */
export function cssImports(css: string): {
  readonly imports: ReadonlyArray<{ readonly href: string; readonly condition: string }>;
  readonly rest: string;
} {
  const tokens = tokenize(css);
  const imports: Array<{ href: string; condition: string }> = [];
  let i = 0;
  let rest = 0;
  const skipSpace = () => {
    while (["whitespace", "comment", "cdo", "cdc"].includes(tokens[i]?.type ?? "")) i++;
  };
  for (;;) {
    skipSpace();
    const keyword = tokens[i];
    if (keyword?.type !== "at-keyword") break;
    if (keyword.name === "charset" || keyword.name === "layer") {
      while (i < tokens.length && tokens[i]!.type !== ";" && tokens[i]!.type !== "{") i++;
      if (tokens[i]?.type !== ";") break;
      i++;
      continue;
    }
    if (keyword.name !== "import") break;
    i++;
    skipSpace();
    const target = tokens[i];
    let href: string | undefined;
    if (target?.type === "string" || target?.type === "url") {
      href = target.value;
      i++;
    } else if (target?.type === "function" && target.name === "url") {
      i++;
      skipSpace();
      const argument = tokens[i];
      if (argument?.type === "string") href = argument.value;
      while (i < tokens.length && tokens[i]!.type !== ")") i++;
      i++;
    }
    let condition = "";
    while (i < tokens.length && tokens[i]!.type !== ";") condition += tokens[i++]!.text;
    if (tokens[i]?.type !== ";" || href === undefined) break;
    i++;
    imports.push({ href, condition: condition.trim() });
    rest = i;
  }
  return {
    imports,
    rest: tokens
      .slice(rest)
      .map((token) => token.text)
      .join(""),
  };
}
