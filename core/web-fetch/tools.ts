/** The tools of the `web-fetch` World: `web_fetch` reads one page as Markdown through DeepSeek's Fetch API. */
import type { ToolDef } from 'cortico/core/types.ts';
import { WEB_FETCH_DEFAULTS, WEB_FETCH_PIXABAY_SECRET, WEB_FETCH_SECRET, type WebFetchConfigSection } from './config.ts';
import { ImageError, readImage, type ImageFailure, type ImageResult } from './image.ts';
import { ImageSearchError, searchImages, type ImageHit } from './image-search.ts';
import { readLocalPage } from './local.ts';
import { readPageImages } from './page-images.ts';
import type { PageText } from './page-text.ts';

/** The API refuses a longer URL, and one with credentials in it. */
const URL_MAX = 8192;
const RETRY_DELAYS_MS = [1000, 3000];

export interface WebFetchOptions {
  /** The live `worlds.web-fetch` section: a change in the panel takes effect on the next call. */
  cfg: WebFetchConfigSection;
  secret(name: string): string;
  storeSecret(name: string, value: string): void;
  /** Tests read from a server on this machine; the definition never sets it. */
  allowLocal?: boolean;
  /** Tests point the providers at a local server; the definition never sets them. */
  pixabayBase?: string;
  bingBase?: string;
}

const URL_PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  properties: {
    url: { type: 'string', minLength: 1, maxLength: URL_MAX, description: 'An absolute http or https URL with a host.' },
  },
  required: ['url'],
} as const;

const PAGE_PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  properties: {
    url: { type: 'string', minLength: 1, maxLength: URL_MAX, description: 'An absolute http or https URL with a host.' },
    offset: { type: 'integer', minimum: 0, description: 'The character position to continue from, as stated by an earlier truncated receipt. Omit to start at the beginning.' },
  },
  required: ['url'],
} as const;

export const WEB_FETCH_TOOL_DECL: Omit<ToolDef, 'handler'> = {
  name: 'web_fetch',
  description:
    'Read one web page as Markdown or readable text, then list the picture addresses it carries when the page allows a direct read; hand one to web_fetch_image to look at it. Use it when the person hands over a link or a search result needs its full text; web_search results usually carry enough summary on their own. A long page is cut at the receipt limit and states the offset for the next call; call again with that offset to continue. When a key is set the page goes through DeepSeek Fetch API; without one, or when that request fails, it is read directly from this machine: its main content comes first, and the receipt states the offset where the rest of the page, such as navigation and sidebars, starts. One page per call.',
  tags: ['read'],
  parameters: PAGE_PARAMETERS,
};

export const WEB_FETCH_IMAGE_TOOL_DECL: Omit<ToolDef, 'handler'> = {
  name: 'web_fetch_image',
  description:
    'Download one image from a direct URL, so the person can see it and you can look at it. Get the URL from web_search_images or from the person. The image comes back as an attachment; show it with pet_say. One image per call.',
  tags: ['read'],
  parameters: URL_PARAMETERS,
};

export const WEB_FETCH_SEARCH_IMAGES_TOOL_DECL: Omit<ToolDef, 'handler'> = {
  name: 'web_search_images',
  description:
    'Find pictures on the web and return their direct URLs, one per line. Pixabay answers when its key is set; otherwise, or when it finds nothing, Bing\'s image search answers. Hand one of those URLs to web_fetch_image to look at the picture. Use it when the person asks for a picture of something.',
  tags: ['read'],
  parameters: {
    type: 'object',
    additionalProperties: false,
    properties: {
      query: { type: 'string', minLength: 1, maxLength: 200, description: 'What the picture should show, in a few words.' },
    },
    required: ['query'],
  },
};

export const WEB_FETCH_TOOL_DECLS: ReadonlyArray<Omit<ToolDef, 'handler'>> = [WEB_FETCH_TOOL_DECL, WEB_FETCH_IMAGE_TOOL_DECL, WEB_FETCH_SEARCH_IMAGES_TOOL_DECL];

class FetchError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

/** The bracket each refusal opens with, so a receipt says at once which way the call failed. */
const IMAGE_FAILURE: Record<ImageFailure, string> = {
  blocked: 'not allowed',
  fetch: 'fetch failed',
  'not-image': 'not an image',
  'too-large': 'too large',
};

const retryable = (status: number): boolean => status === 408 || status === 429 || status >= 500;
const statusOf = (body: string): string => {
  try {
    const value = (JSON.parse(body) as { error?: { message?: unknown } }).error?.message;
    return typeof value === 'string' ? value.slice(0, 200) : '';
  } catch {
    return '';
  }
};

/** The URL as the API wants it, or null when it is not an absolute http(s) URL with a host and no credentials. */
function fetchableUrl(raw: string): string | null {
  if (!raw || raw.length > URL_MAX) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (!url.host || url.username || url.password) return null;
  return url.href;
}

async function fetchPage(opts: WebFetchOptions, key: string, url: string): Promise<PageText> {
  let lastError: unknown;
  const base = (opts.cfg.baseUrl.trim() || WEB_FETCH_DEFAULTS.baseUrl).replace(/\/+$/, '');
  for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt++) {
    if (attempt > 0) await new Promise((done) => setTimeout(done, RETRY_DELAYS_MS[attempt - 1]));
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), opts.cfg.timeoutMs);
    try {
      const res = await fetch(`${base}/v1/tools/fetch`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ url }),
        signal: abort.signal,
      });
      const body = await res.text();
      if (!res.ok) {
        const detail = statusOf(body);
        const error = new FetchError(`DeepSeek Fetch API ${res.status}${detail ? `: ${detail}` : ''}`, res.status);
        if (retryable(res.status)) {
          lastError = error;
          continue;
        }
        throw error;
      }
      const page = JSON.parse(body) as { title?: unknown; content?: unknown };
      const content = typeof page.content === 'string' ? page.content : '';
      return { title: typeof page.title === 'string' ? page.title : '', content, mainEnd: content.length };
    } catch (error) {
      if (error instanceof FetchError && !retryable(error.status)) throw error;
      lastError = error;
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

/** The Fetch API when a key is set and it answers; otherwise, or on failure, this machine. */
async function readPage(opts: WebFetchOptions, key: string, url: string): Promise<PageText> {
  const local = opts.cfg.localFallback !== false;
  const localOptions = {
    timeoutMs: opts.cfg.timeoutMs,
    maxBytes: opts.cfg.pageMaxBytes,
    ...(opts.allowLocal ? { allowLocal: true } : {}),
  };
  const detail = (error: unknown): string => (error instanceof Error ? error.message : String(error));
  if (key) {
    try {
      const page = await fetchPage(opts, key, url);
      if (page.content || !local) return page;
      const fallback = await readLocalPage(url, localOptions).catch(() => null);
      return fallback?.content ? fallback : page;
    } catch (apiError) {
      if (!local) throw apiError;
      try {
        return await readLocalPage(url, localOptions);
      } catch (localError) {
        throw new Error(`${detail(apiError)}; local read also failed: ${detail(localError)}`);
      }
    }
  }
  return readLocalPage(url, localOptions);
}

/**
 * At most `maxChars` characters of the page from `offset`, and where to go on when there is more. A cut never
 * runs from the main content into the rest of the page.
 */
function pageSlice({ content, mainEnd }: PageText, offset: number, maxChars: number): string {
  const inMain = offset < mainEnd;
  const limit = inMain ? mainEnd : content.length;
  const end = Math.min(offset + maxChars, limit);
  const text = content.slice(offset, end);
  if (end < limit) {
    const main = inMain && mainEnd < content.length ? `, the first ${mainEnd} of them the main content` : '';
    return `${text}\n…(characters ${offset + 1}–${end} of ${content.length}${main}; call web_fetch with offset ${end} to continue)`;
  }
  if (end < content.length) {
    return `${text.trimEnd()}\n…(the main content ends here; the rest of the page, ${content.length - end} characters such as navigation and sidebars, starts at offset ${end})`;
  }
  return text;
}

/** The tool, with everything it needs handed in: the tests point it at a local server and a scripted secret. */
export function webFetchTool(opts: WebFetchOptions): ToolDef {
  return {
    ...WEB_FETCH_TOOL_DECL,
    handler: async (args) => {
      const url = fetchableUrl(typeof args.url === 'string' ? args.url.trim() : '');
      if (!url) return '[bad input] url must be an absolute http or https URL with a host and no credentials';
      const key = opts.secret(WEB_FETCH_SECRET).trim();
      if (!key && opts.cfg.localFallback === false) return `[tool failed] web fetch is not configured (missing ${WEB_FETCH_SECRET})`;
      const rawOffset = args.offset;
      if (rawOffset !== undefined && (typeof rawOffset !== 'number' || !Number.isInteger(rawOffset) || rawOffset < 0)) {
        return '[bad input] offset must be a non-negative integer';
      }
      const offset = (rawOffset as number | undefined) ?? 0;
      let page: PageText;
      try {
        page = await readPage(opts, key, url);
      } catch (error) {
        return `[fetch failed] ${error instanceof Error ? error.message : String(error)}`;
      }
      if (!page.content) return `[fetch failed] no content returned for ${url}`;
      if (offset >= page.content.length) {
        return `[bad input] offset ${offset} is past the end of the page (${page.content.length} characters)`;
      }
      const lines = [offset > 0 ? `web_fetch: ${url} (from character ${offset + 1})` : `web_fetch: ${url}`, page.title || '(untitled)', '', pageSlice(page, offset, opts.cfg.maxChars)];
      const images = offset === 0 && opts.cfg.maxImageLinks > 0
        ? await readPageImages(url, {
          timeoutMs: Math.min(opts.cfg.timeoutMs, 5000),
          maxBytes: opts.cfg.pageMaxBytes,
          maxImages: opts.cfg.maxImageLinks,
          ...(opts.allowLocal ? { allowLocal: true } : {}),
        }).catch(() => [])
        : [];
      if (images.length > 0) {
        lines.push('', `Pictures on this page (${images.length}):`);
        images.forEach((image, index) => lines.push(`${index + 1}. ${image.alt || 'a picture'} — ${image.url}`));
      }
      return lines.join('\n');
    },
  };
}

/** The size the receipt states, in the unit a person reads at a glance. */
function sizeOf(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  return bytes < 1024 * 1024 ? `${Math.round(bytes / 1024)} KB` : `${(bytes / 1048576).toFixed(1)} MB`;
}

/** One image in, one attachment out; a refusal states what the answer was instead. */
export function imageFetchTool(opts: WebFetchOptions): ToolDef {
  return {
    ...WEB_FETCH_IMAGE_TOOL_DECL,
    handler: async (args) => {
      const url = fetchableUrl(typeof args.url === 'string' ? args.url.trim() : '');
      if (!url) return '[bad input] url must be an absolute http or https URL with a host and no credentials';
      let image: ImageResult;
      try {
        image = await readImage(url, {
          timeoutMs: opts.cfg.timeoutMs,
          maxBytes: opts.cfg.imageMaxBytes,
          ...(opts.allowLocal ? { allowLocal: true } : {}),
        });
      } catch (error) {
        if (error instanceof ImageError) return `[${IMAGE_FAILURE[error.kind]}] ${error.message}`;
        return `[fetch failed] ${error instanceof Error ? error.message : String(error)}`;
      }
      const parsed = new URL(url);
      const rawName = parsed.pathname.split('/').filter(Boolean).pop() ?? '';
      let named: string;
      try {
        named = decodeURIComponent(rawName);
      } catch {
        named = rawName; // a stray '%' is literal in a file name
      }
      const name = (named.slice(0, 80) || `image.${image.mime.split('/')[1]}`).replace(/[^\w.-]/g, '_');
      return {
        text: `web image: ${url} · ${image.mime} · ${sizeOf(image.size)}`,
        blobs: [{ bytes: image.bytes, mime: image.mime, name, fallbackText: `an image from ${parsed.host}` }],
      };
    },
  };
}

/** Picture addresses for a query, one line each, ready to hand to `web_fetch_image`. */
export function searchImagesTool(opts: WebFetchOptions): ToolDef {
  return {
    ...WEB_FETCH_SEARCH_IMAGES_TOOL_DECL,
    handler: async (args) => {
      const query = typeof args.query === 'string' ? args.query.trim() : '';
      if (!query || query.length > 200) return '[bad input] query must be 1 to 200 characters';
      let hits: ImageHit[];
      try {
        hits = await searchImages(query, {
          maxResults: opts.cfg.maxImageResults,
          timeoutMs: opts.cfg.timeoutMs,
          pixabayKey: opts.secret(WEB_FETCH_PIXABAY_SECRET).trim(),
          bingFallback: opts.cfg.bingFallback,
          ...(opts.pixabayBase ? { pixabayBase: opts.pixabayBase } : {}),
          ...(opts.bingBase ? { bingBase: opts.bingBase } : {}),
          ...(opts.allowLocal ? { allowLocal: true } : {}),
        });
      } catch (error) {
        if (error instanceof ImageSearchError) {
          if (error.kind === 'no-provider') return `[tool failed] image search needs ${WEB_FETCH_PIXABAY_SECRET}`;
          if (error.kind === 'no-results') return `[no results] ${error.message}`;
        }
        return `[fetch failed] ${error instanceof Error ? error.message : String(error)}`;
      }
      return [
        `web images: ${query}`,
        ...hits.map((hit, index) => `${index + 1}. ${hit.title} — ${hit.url}${hit.credit ? ` (by ${hit.credit} · ${hit.provider})` : ` (${hit.provider})`}`),
      ].join('\n');
    },
  };
}
