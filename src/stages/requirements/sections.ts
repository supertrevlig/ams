import { classifyHeading, type SectionKind } from './patterns.ts';

export interface TextSegment {
  text: string;
  section: SectionKind | 'neutral';
  heading: string | null;
}

export function stripBullet(line: string): string {
  return line
    .replace(/^\s*(?:#{1,6}\s*|[-*•>]\s*|\d+[.)]\s*)/, '')
    .trim();
}

export function splitSentences(value: string): string[] {
  return value
    .split(/(?<!\d)[.!?;]\s+/)
    .map((sentence) => sentence.trim().replace(/[.!?]+$/, ''))
    .filter((sentence) => sentence.length > 0);
}

export function segmentText(text: string): TextSegment[] {
  const segments: TextSegment[] = [];
  let section: SectionKind | 'neutral' = 'neutral';
  let heading: string | null = null;

  for (const rawLine of text.split(/\r?\n/)) {
    const line = stripBullet(rawLine);
    if (line === '') {
      continue;
    }

    const headingMatch = classifyHeading(line);
    if (headingMatch !== null) {
      section = headingMatch.kind;
      heading = headingMatch.heading;
      if (headingMatch.rest !== '') {
        for (const sentence of splitSentences(headingMatch.rest)) {
          segments.push({ text: sentence, section, heading });
        }
      }
      continue;
    }

    for (const sentence of splitSentences(line)) {
      segments.push({ text: sentence, section, heading });
    }
  }

  return segments;
}
