/**
 * Finding pictures on the web: a provider answers with a picture's direct address, which is what
 * `web_fetch_image` takes. DeepSeek's Search API comes first when there is a key for it, and is the only one
 * that searches by picture; then Pixabay, with a free key of its own; Bing's image search needs none, so it
 * answers when the others have no key or find nothing.
 */
import { searchBingImages } from './bing-images.ts';
import { callDeepSeek, type DeepSeekCall } from './deepseek.ts';
import { reasonOf } from './image.ts';

export type ImageProvider = 'DeepSeek' | 'Pixabay' | 'Bing';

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
  pixabayKey: string;
  /** Tests point the provider at a local server; nothing else sets this. */
  pixabayBase?: string;
  /** The keyless fallback; on unless the config turns it off. */
  bingFallback?: boolean;
  bingBase?: string;
  allowLocal?: boolean;
}

const PIXABAY_BASE = 'https://pixabay.com/api';

/** A query in Chinese finds more when the provider searches Chinese tags. */
const searchLanguage = (query: string): string => (/[\u3400-\u9fff]/.test(query) ? 'zh' : '');

async function getJson(url: string, headers: Record<string, string>, timeoutMs: number): Promise<Record<string, unknown>> {
  let res: Response;
  try {
    res = await fetch(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
  } catch (error) {
    throw new ImageSearchError('fetch', reasonOf(error));
  }
  if (!res.ok) throw new ImageSearchError('fetch', `HTTP ${res.status}`);
  try {
    return (await res.json()) as Record<string, unknown>;
  } catch {
    throw new ImageSearchError('fetch', 'the answer is not JSON');
  }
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

async function fromPixabay(query: string, opts: ImageSearchOptions, key: string): Promise<ImageHit[]> {
  const base = (opts.pixabayBase ?? PIXABAY_BASE).replace(/\/+$/, '');
  const language = searchLanguage(query);
  // Pixabay refuses per_page below 3; the caller still gets only the number it asked for.
  const perPage = Math.min(200, Math.max(3, opts.maxResults));
  const url = `${base}/?key=${encodeURIComponent(key)}&q=${encodeURIComponent(query)}&image_type=photo`
    + `&per_page=${perPage}&safesearch=true${language ? `&lang=${language}` : ''}`;
  const body = await getJson(url, {}, opts.timeoutMs);
  const hits = Array.isArray(body.hits) ? (body.hits as Array<Record<string, unknown>>) : [];
  return hits.flatMap((item) => {
    const hit = toHit(item.tags, item.largeImageURL ?? item.webformatURL, item.user, 'Pixabay');
    return hit ? [hit] : [];
  });
}

/** Picture addresses for a query, from the first provider that has one; a refusal is the last one's reason. */
export async function searchImages(query: string, opts: ImageSearchOptions): Promise<ImageHit[]> {
  const providers: Array<() => Promise<ImageHit[]>> = [];
  const { deepseek } = opts;
  if (deepseek) providers.push(() => fromDeepSeek(query, opts, deepseek));
  if (opts.pixabayKey && !opts.image) providers.push(() => fromPixabay(query, opts, opts.pixabayKey));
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
