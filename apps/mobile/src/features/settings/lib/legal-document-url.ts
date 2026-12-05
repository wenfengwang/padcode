/**
 * The site that hosts the legal pages (`/legal`, `/privacy-policy`, `/terms-of-service`,
 * `/security-policy`), from `EXPO_PUBLIC_MARKETING_SITE_URL` at build time. A build without one
 * has no Legal page.
 */
function resolveMarketingSiteUrl(override: string | undefined): URL | null {
  try {
    const value = override?.trim();
    if (!value) return null;
    const url = new URL(value);
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;

    url.search = "";
    url.hash = "";
    url.pathname = `${url.pathname.replace(/\/+$/, "")}/`;
    return url;
  } catch {
    return null;
  }
}

const MARKETING_SITE_URL = resolveMarketingSiteUrl(process.env.EXPO_PUBLIC_MARKETING_SITE_URL);

function marketingSiteDocumentUrl(site: URL, path: string): string {
  return new URL(path, site).toString();
}

/** The Legal page, or null when this build names no site for it. */
export const LEGAL_URL = MARKETING_SITE_URL
  ? marketingSiteDocumentUrl(MARKETING_SITE_URL, "legal")
  : null;

const ALLOWED_LEGAL_DOCUMENT_URLS = MARKETING_SITE_URL
  ? ["legal", "privacy-policy", "terms-of-service", "security-policy"].map((path) =>
      marketingSiteDocumentUrl(MARKETING_SITE_URL, path),
    )
  : [];

function webDocumentIdentity(value: string): string | null {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;

    const pathname = url.pathname.replace(/\/+$/, "") || "/";
    return `${url.origin}${pathname}`;
  } catch {
    return null;
  }
}

const ALLOWED_LEGAL_DOCUMENT_IDENTITIES = new Set(
  ALLOWED_LEGAL_DOCUMENT_URLS.map(webDocumentIdentity).filter(
    (value): value is string => value !== null,
  ),
);

export function isLegalDocumentUrl(value: string): boolean {
  const identity = webDocumentIdentity(value);
  return identity !== null && ALLOWED_LEGAL_DOCUMENT_IDENTITIES.has(identity);
}
