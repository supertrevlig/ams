import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { env, pipeline } from '@huggingface/transformers';

// BGE-M3 on the CUDA provider measures 51-62 ms/ad at 3,000 characters
// (about 45 minutes for the corpus). CPU is 1.66 s/ad, kept as an escape hatch
// through AMS_EMBED_DEVICE=cpu. The model name is stored per vector, so a
// later switch re-embeds.
export const EMBEDDING_MODEL = 'Xenova/bge-m3';
export const EMBEDDING_DIMENSIONS = 1024;
export const AD_TEXT_CHARS = 3_000;
const DEFAULT_BATCH_SIZE = 8;

export type EmbeddingDtype = 'fp32' | 'fp16' | 'q8' | 'int8' | 'uint8' | 'q4' | 'q4f16';
export type Pooling = 'mean' | 'cls';
export type EmbeddingDevice = 'cuda' | 'cpu';

export interface EmbedderOptions {
  model?: string;
  batchSize?: number;
  cacheDir?: string;
  dtype?: EmbeddingDtype;
  pooling?: Pooling;
  device?: EmbeddingDevice;
  dimensions?: number;
  threads?: number;
}

export interface Embedder {
  model: string;
  dimensions: number;
  embed(texts: readonly string[]): Promise<number[][]>;
}

interface Extractor {
  (
    texts: string[],
    options: { pooling: Pooling; normalize: boolean },
  ): Promise<{ dims: number[]; data: Float32Array }>;
}

export function createEmbedder(options: EmbedderOptions = {}): Embedder {
  const model = options.model ?? EMBEDDING_MODEL;
  const dimensions = options.dimensions ?? EMBEDDING_DIMENSIONS;
  const batchSize = options.batchSize ?? DEFAULT_BATCH_SIZE;
  const cacheDir = options.cacheDir ?? path.join(process.cwd(), 'data', 'models');
  const device: EmbeddingDevice =
    options.device ?? (process.env.AMS_EMBED_DEVICE === 'cpu' ? 'cpu' : 'cuda');
  const dtype = options.dtype ?? (device === 'cuda' ? 'fp16' : 'q8');
  const pooling = options.pooling ?? 'cls';
  const threads = options.threads ?? Math.max(1, os.cpus().length);
  let extractorPromise: Promise<Extractor> | null = null;

  async function load(): Promise<Extractor> {
    env.cacheDir = cacheDir;
    const loaded = await pipeline('feature-extraction', model, {
      dtype,
      device,
      ...(device === 'cpu'
        ? { session_options: { intraOpNumThreads: threads, interOpNumThreads: 1 } }
        : {}),
    });
    return loaded as unknown as Extractor;
  }

  async function embed(texts: readonly string[]): Promise<number[][]> {
    if (texts.length === 0) {
      return [];
    }
    extractorPromise ??= load();
    const extractor = await extractorPromise;
    const vectors: number[][] = [];

    for (let offset = 0; offset < texts.length; offset += batchSize) {
      const batch = texts.slice(offset, offset + batchSize);
      const output = await extractor(batch, { pooling, normalize: true });
      if (output.dims.length !== 2 || output.dims[1] !== dimensions) {
        throw new Error(
          `unexpected embedding shape: ${output.dims.join('x')} (expected ${batch.length}x${dimensions})`,
        );
      }
      for (let row = 0; row < batch.length; row++) {
        const start = row * dimensions;
        vectors.push(Array.from(output.data.subarray(start, start + dimensions)));
      }
    }
    return vectors;
  }

  return { model, dimensions, embed };
}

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
