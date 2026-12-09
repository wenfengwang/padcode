const UNIVERSAL_FILLER_WORDS = [
  "uh",
  "uhm",
  "umm",
  "uhh",
  "uhhh",
  "ehh",
  "ehm",
  "ahm",
  "hmm",
  "hm",
  "mmm",
  "хм",
  "ммм",
] as const;

const LANGUAGE_FILLER_WORDS: Readonly<Record<string, readonly string[]>> = {
  en: ["um", "ah", "eh"],
  de: ["äh", "ähm"],
  fr: ["euh"],
};

const UNSPACED_SCRIPTS = "\\p{scx=Han}\\p{scx=Hiragana}\\p{scx=Katakana}";
const WORD_CHARACTER = `[[\\p{L}\\p{M}\\p{N}\\p{Pc}]--[${UNSPACED_SCRIPTS}]]`;

const escapeRegex = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export interface CustomWord {
  readonly term: string;
  readonly aliases: ReadonlyArray<string>;
}

export function removeFillerWords(text: string, language?: string, correctionCue?: string) {
  const baseLanguage = language?.split(/[-_]/, 1)[0]?.toLowerCase();
  const words = [
    ...UNIVERSAL_FILLER_WORDS,
    ...(baseLanguage ? (LANGUAGE_FILLER_WORDS[baseLanguage] ?? []) : []),
  ];
  const cuePattern = correctionCue?.trim().split(/\s+/).map(escapeRegex).join("\\s+");
  const pattern = new RegExp(
    `(?<![\\p{L}\\p{N}_])(?:(${cuePattern || "(?!)"})(?![\\p{L}\\p{N}_])|(?:${words.map(escapeRegex).join("|")})(?![\\p{L}\\p{N}_])[,.]?)`,
    "giu",
  );
  const filtered = text.replace(pattern, (_match, cue: string | undefined) => cue ?? "");
  return filtered
    .replace(/[^\S\r\n]{2,}/g, " ")
    .replace(/[^\S\r\n]*([\r\n])[^\S\r\n]*/g, "$1")
    .trim();
}

/** Rewrites each custom word and its aliases, matched as whole words, to the preferred term. */
export function applyCustomWords(text: string, words: ReadonlyArray<CustomWord>) {
  const spellings = words
    .flatMap(({ term, aliases }) => [term, ...aliases].map((spelling) => ({ spelling, term })))
    .sort((left, right) => right.spelling.length - left.spelling.length);
  if (spellings.length === 0) return text;
  const lookup = new Map(
    spellings.map(({ spelling, term }) => [spelling.toLocaleLowerCase(), term]),
  );
  const pattern = new RegExp(
    `(?<!${WORD_CHARACTER})(?:${spellings.map(({ spelling }) => escapeRegex(spelling)).join("|")})(?!${WORD_CHARACTER})`,
    "giv",
  );
  return text.replace(pattern, (match) => lookup.get(match.toLocaleLowerCase()) ?? match);
}

export const recognitionWords = (
  hints: ReadonlyArray<string>,
  words: ReadonlyArray<CustomWord>,
): Array<string> => [...hints, ...words.map(({ term }) => term)].slice(0, 100);
