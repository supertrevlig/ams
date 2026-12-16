import { createHash } from 'node:crypto';

// BGE-M3 embeds the headline plus up to this many characters of the full text.
export const AD_TEXT_CHARS = 3_000;

/**
 * Must stay identical to the SQL hash expression:
 *   coalesce(headline, '') || chr(10) ||
 *   coalesce(left(text, 3000), brief_description, '')
 */
export function adEmbeddingText(
  headline: string | null,
  briefDescription: string | null,
  documentText: string | null,
): string {
  let body = briefDescription ?? '';
  if (documentText !== null) {
    // DuckDB left() counts characters, JS slice counts UTF-16 units. Only
    // astral characters (emoji) can make the two diverge at the boundary.
    body =
      documentText.length <= AD_TEXT_CHARS
        ? documentText
        : Array.from(documentText).slice(0, AD_TEXT_CHARS).join('');
  }
  return `${headline ?? ''}\n${body}`;
}

export function conceptEmbeddingText(input: {
  preferredLabel: string;
  definition: string | null;
  alternatives: readonly string[];
  jobTitles: readonly string[];
}): string {
  const parts = [
    input.preferredLabel,
    ...input.alternatives.slice(0, 10),
    ...input.jobTitles.slice(0, 5),
  ];
  const definition = (input.definition ?? '').slice(0, 400).trim();
  if (definition !== '') {
    parts.push(definition);
  }
  return parts.filter((part) => part.length > 0).join('\n');
}

export function textHash(value: string): string {
  return createHash('md5').update(value).digest('hex');
}
