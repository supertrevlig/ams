/**
 * Folding used for taxonomy terms and ad text matching: lowercase, remove
 * diacritics, collapse everything that is not a letter or digit to spaces.
 * Swedish å/ä/ö fold to a/a/o, which is what label matching wants.
 */
export function normalizeLabel(value: string): string {
  return value
    .normalize('NFD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}
