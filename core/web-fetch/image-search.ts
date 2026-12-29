/**
 * Finding pictures on the web: a provider answers with a picture's direct address, which is what
 * `web_fetch_image` takes. DeepSeek's Search API comes first when there is a key for it, and is the only one
 * that searches by picture; Bing's image search needs no key, so it answers when DeepSeek has none, refuses or
 * finds nothing.
 */
import { searchBingImages } from './bing-images.ts';
import { callDeepSeek, type DeepSeekCall } from './deepseek.ts';

export type ImageProvider = 'DeepSeek' | 'Bing';

export interface ImageHit {
  /** What the picture shows, in the provider's words. */
  title: string;
  /** The picture itself, on the provider's CDN. */
  url: string;
  /** The photographer or uploader, for a credit line. */
  credit: string;
  /** The page the picture is on, when the provider says. */
  page?: string;
  /** Which provider answered, for the receipt. */
  provider: ImageProvider;
}

export type ImageSearchFailure = 'no-provider' | 'fetch' | 'no-results';

export class ImageSearchError extends Error {
  readonly kind: ImageSearchFailure;
  constructor(kind: ImageSearchFailure, message: string) {
    super(message);
    this.kind = kind;
  }
}

/** A picture to search by: its address, or its bytes as plain Base64. */
export type PictureQuery = { url: string } | { base64: string };

export interface ImageSearchOptions {
  /** DeepSeek's Search API, when there is a key for it. */
  deepseek?: DeepSeekCall;
  /** Search by this picture; only DeepSeek does. */
  image?: PictureQuery;
  maxResults: number;
  timeoutMs: number;
  /** The keyless fallback; on unless the config turns it off. */
  bingFallback?: boolean;
  /** Tests point Bing at a local server; nothing else sets this. */
  bingBase?: string;
  allowLocal?: boolean;
}

/** One line per picture: what it shows, its address, who made it and where it came from. */
const toHit = (title: unknown, url: unknown, credit: unknown, provider: ImageProvider): ImageHit | null => {
  if (typeof url !== 'string' || !/^https?:\/\//.test(url)) return null;
  return {
    title: typeof title === 'string' ? title.trim().slice(0, 80) || 'a picture' : 'a picture',
    url,
    credit: typeof credit === 'string' ? credit.trim() : '',
    provider,
  };
};

/** `image.url` is DeepSeek's own copy of the picture, good for seven days; the original address may refuse a reader. */
async function fromDeepSeek(query: string, opts: ImageSearchOptions, call: DeepSeekCall): Promise<ImageHit[]> {
  const body = await callDeepSeek(call, 'search', 'Search', {
    type: opts.image ? 'image_to_image' : 'text_to_image',
    ...(query ? { query } : {}),
    ...(opts.image ? { image: opts.image } : {}),
    count: opts.maxResults,
  });
  const results = Array.isArray(body.results) ? (body.results as Array<Record<string, unknown>>) : [];
  return results.flatMap((item) => {
    const image = (item.image ?? {}) as Record<string, unknown>;
    const hit = toHit(item.title || image.image_alt, image.url ?? image.originurl, '', 'DeepSeek');
    return hit ? [{ ...hit, ...(typeof item.url === 'string' && item.url ? { page: item.url } : {}) }] : [];
  });
}

/** Picture addresses for a query, from the first provider that has one; a refusal is the last one's reason. */
export async function searchImages(query: string, opts: ImageSearchOptions): Promise<ImageHit[]> {
  const providers: Array<() => Promise<ImageHit[]>> = [];
  const { deepseek } = opts;
  if (deepseek) providers.push(() => fromDeepSeek(query, opts, deepseek));
  if (opts.bingFallback !== false && !opts.image) {
    providers.push(() => searchBingImages(query, {
      maxResults: opts.maxResults,
      timeoutMs: opts.timeoutMs,
      ...(opts.bingBase ? { base: opts.bingBase } : {}),
      ...(opts.allowLocal ? { allowLocal: true } : {}),
    }));
  }
  if (providers.length === 0) {
    throw new ImageSearchError('no-provider', 'image search needs a key');
  }

  let lastError: unknown;
  for (const provider of providers) {
    try {
      const hits = await provider();
      if (hits.length > 0) return hits.slice(0, opts.maxResults);
    } catch (error) {
      lastError = error;
    }
  }
  if (lastError) throw lastError;
  throw new ImageSearchError('no-results', query ? `nothing found for "${query}"` : 'nothing like the picture was found');
}
