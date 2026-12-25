const languageNames = new Map<string, Intl.DisplayNames>();

export function languageLabel(code: string, locale: string) {
  if (typeof Intl.DisplayNames !== "function") return code.toUpperCase();
  let names = languageNames.get(locale);
  if (!names)
    languageNames.set(locale, (names = new Intl.DisplayNames([locale], { type: "language" })));
  return names.of(code) ?? code.toUpperCase();
}
