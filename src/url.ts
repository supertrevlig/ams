export interface DisplayLinks {
  apply: string | null;
  ad: string | null;
}

const DOMAIN_LIKE = /^[^/\s]+\.[^/\s]+/;
const AUTHORITY_SCHEME = /^[a-z][a-z0-9+.-]*:\/\//i;
const NON_AUTHORITY_SCHEME = /^[a-z][a-z0-9+.-]*:(?!\d)/i;

function parseHttp(value: string): string | null {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:'
      ? url.toString()
      : null;
  } catch {
    return null;
  }
}

/**
 * Accepts http(s) URLs and repairs scheme-less values the source sometimes
 * emits ("www.example.se/jobb"). Relative paths are resolved against `base`
 * when one is supplied. Everything else returns null.
 */
export function normalizeHttpUrl(value: string | null, base?: string): string | null {
  if (value === null) {
    return null;
  }
  let text = value.trim();
  if (text === '') {
    return null;
  }

  if (text.startsWith('//')) {
    return parseHttp(`https:${text}`);
  }

  if (text.startsWith('/') || text.startsWith('./') || text.startsWith('../')) {
    if (base === undefined) {
      return null;
    }
    try {
      const resolved = new URL(text, base);
      return resolved.protocol === 'http:' || resolved.protocol === 'https:'
        ? resolved.toString()
        : null;
    } catch {
      return null;
    }
  }

  if (AUTHORITY_SCHEME.test(text)) {
    return parseHttp(text);
  }

  // mailto:, javascript:, data: and similar. A host:port value is not a
  // scheme: the character after the colon is a digit.
  if (NON_AUTHORITY_SCHEME.test(text)) {
    return null;
  }

  if (DOMAIN_LIKE.test(text)) {
    return parseHttp(`https://${text}`);
  }

  if (base !== undefined) {
    try {
      const resolved = new URL(text, base);
      return resolved.protocol === 'http:' || resolved.protocol === 'https:'
        ? resolved.toString()
        : null;
    } catch {
      return null;
    }
  }

  return null;
}

/**
 * Apply first. The ad page is shown only when it differs, so an identical
 * link is not printed twice.
 */
export function displayLinks(
  adUrl: string | null,
  applicationUrl: string | null,
): DisplayLinks {
  const ad = normalizeHttpUrl(adUrl);
  const apply = normalizeHttpUrl(applicationUrl);
  if (apply === null) {
    return { apply: null, ad };
  }
  if (ad === null || apply === ad) {
    return { apply, ad: null };
  }
  return { apply, ad };
}
