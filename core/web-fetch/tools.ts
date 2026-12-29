/** The tools of the `web-fetch` World: `web_fetch` reads one page as Markdown through DeepSeek's Fetch API. */
import type { ToolDef } from 'cortico/core/types.ts';
import { WEB_FETCH_DEFAULTS, WEB_FETCH_PIXABAY_SECRET, WEB_FETCH_SECRET, type WebFetchConfigSection } from './config.ts';
import { callDeepSeek } from './deepseek.ts';
import { ImageError, readImage, type ImageFailure, type ImageResult } from './image.ts';
import { ImageSearchError, searchImages, type ImageHit, type PictureQuery } from './image-search.ts';
import { OpenError } from './http.ts';
import { readLocalPage } from './local.ts';
import { readPageImages } from './page-images.ts';
import type { PageText } from './page-text.ts';

/** The API refuses a longer URL, and one with credentials in it. */
const URL_MAX = 8192;

export interface WebFetchOptions {
  /** The live `worlds.web-fetch` section: a change in the panel takes effect on the next call. */
  cfg: WebFetchConfigSection;
  secret(name: string): string;
  storeSecret(name: string, value: string): void;
  /** The key of a DeepSeek chat endpoint while it may be shared; empty otherwise. */
  chatKey?(): string;
  /** The bytes behind an attachment handle, once the World runs. */
  attachment?(handle: string): { bytes: Uint8Array; mime: string } | null;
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
    'Read one web page as Markdown or readable text, then list the picture addresses it carries when the page allows a direct read; hand one to web_fetch_image to look at it. Use it when the person hands over a link or a search result needs its full text; web_search results usually carry enough summary on their own. A long page is cut at the receipt limit and states the offset for the next call; call again with that offset to continue. The page is read through DeepSeek\'s Fetch API or directly from this machine. Read directly, its main content comes first and the receipt states the offset where the rest of the page, such as navigation and sidebars, starts. One page per call.',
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
    'Find pictures on the web and return their direct URLs, one per line, with the page each is on when it is known. Give query to find pictures of something, or image to find where a picture appears and pictures like it: the handle that starts a [blob …] line in your context, or a direct picture URL. A picture given as image is sent to DeepSeek. Hand one of the URLs to web_fetch_image to look at the picture.',
  tags: ['read'],
  parameters: {
    type: 'object',
    additionalProperties: false,
    properties: {
      query: { type: 'string', minLength: 1, maxLength: 200, description: 'What the picture should show, in a few words. With image, optional words that narrow the search.' },
      image: { type: 'string', minLength: 1, maxLength: URL_MAX, description: 'An attachment handle or a direct picture URL to search by.' },
    },
  },
};

export const WEB_FETCH_TOOL_DECLS: ReadonlyArray<Omit<ToolDef, 'handler'>> = [WEB_FETCH_TOOL_DECL, WEB_FETCH_IMAGE_TOOL_DECL, WEB_FETCH_SEARCH_IMAGES_TOOL_DECL];

/** The bracket each refusal opens with, so a receipt says at once which way the call failed. */
const IMAGE_FAILURE: Record<ImageFailure, string> = {
  blocked: 'not allowed',
  fetch: 'fetch failed',
  'not-image': 'not an image',
  'too-large': 'too large',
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
  const page = await callDeepSeek({ baseUrl: opts.cfg.baseUrl, key, timeoutMs: opts.cfg.timeoutMs }, 'fetch', 'Fetch', { url });
  const content = typeof page.content === 'string' ? page.content : '';
  return { title: typeof page.title === 'string' ? page.title : '', content, mainEnd: content.length };
}

/** This World's own DeepSeek key, else the shared chat key while the address is DeepSeek's. */
function deepseekKey(opts: WebFetchOptions): { key: string; shared: boolean } {
  const own = opts.secret(WEB_FETCH_SECRET).trim();
  return own ? { key: own, shared: false } : { key: opts.chatKey?.() ?? '', shared: true };
}

/**
 * With this World's own key, the Fetch API and then this machine. On the shared chat key this machine comes
 * first, and the paid API reads what it could not.
 */
async function readPage(opts: WebFetchOptions, { key, shared }: { key: string; shared: boolean }, url: string): Promise<PageText> {
  const onMachine = () => readLocalPage(url, {
    timeoutMs: opts.cfg.timeoutMs,
    maxBytes: opts.cfg.pageMaxBytes,
    ...(opts.allowLocal ? { allowLocal: true } : {}),
  });
  const throughApi = () => fetchPage(opts, key, url);
  if (!key) return onMachine();
  if (opts.cfg.localFallback === false) return throughApi();
  const [first, second] = shared ? [onMachine, throughApi] : [throughApi, onMachine];
  const detail = (error: unknown): string => (error instanceof Error ? error.message : String(error));
  let page: PageText;
  try {
    page = await first();
  } catch (firstError) {
    // an address in the local network is not handed to the API either
    if (shared && firstError instanceof OpenError && firstError.kind === 'blocked') throw firstError;
    try {
      return await second();
    } catch (secondError) {
      const [api, local] = shared ? [secondError, firstError] : [firstError, secondError];
      throw new Error(`${detail(api)}; local read also failed: ${detail(local)}`);
    }
  }
  if (page.content) return page;
  const other = await second().catch(() => null);
  return other?.content ? other : page;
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
      const key = deepseekKey(opts);
      if (!key.key && opts.cfg.localFallback === false) return `[tool failed] web fetch is not configured (missing ${WEB_FETCH_SECRET})`;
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
      const by = typeof args.image === 'string' ? args.image.trim() : '';
      if (query.length > 200 || (!query && !by)) return '[bad input] query must be 1 to 200 characters';
      const { key } = deepseekKey(opts);
      let image: PictureQuery | undefined;
      if (by) {
        if (!key) return '[tool failed] searching by picture needs a DeepSeek key';
        const url = /^https?:/i.test(by) ? fetchableUrl(by) : null;
        const held = url ? null : opts.attachment?.(by);
        if (url) image = { url };
        else if (!held) return `[bad input] no attachment ${by}`;
        else if (!held.mime.startsWith('image/')) return `[bad input] ${by} is ${held.mime}, not a picture`;
        else image = { base64: Buffer.from(held.bytes).toString('base64') };
      }
      let hits: ImageHit[];
      try {
        hits = await searchImages(query, {
          maxResults: opts.cfg.maxImageResults,
          timeoutMs: opts.cfg.timeoutMs,
          pixabayKey: opts.secret(WEB_FETCH_PIXABAY_SECRET).trim(),
          ...(key ? { deepseek: { baseUrl: opts.cfg.baseUrl, key, timeoutMs: opts.cfg.timeoutMs } } : {}),
          ...(image ? { image } : {}),
          bingFallback: opts.cfg.bingFallback,
          ...(opts.pixabayBase ? { pixabayBase: opts.pixabayBase } : {}),
          ...(opts.bingBase ? { bingBase: opts.bingBase } : {}),
          ...(opts.allowLocal ? { allowLocal: true } : {}),
        });
      } catch (error) {
        if (error instanceof ImageSearchError) {
          if (error.kind === 'no-provider') return `[tool failed] image search needs a DeepSeek key or ${WEB_FETCH_PIXABAY_SECRET}`;
          if (error.kind === 'no-results') return `[no results] ${error.message}`;
        }
        return `[fetch failed] ${error instanceof Error ? error.message : String(error)}`;
      }
      return [
        `web images: ${query || 'like the given picture'}`,
        ...hits.map((hit, index) => {
          const from = [hit.credit && `by ${hit.credit}`, hit.page && `on ${hit.page}`, hit.provider].filter(Boolean).join(' · ');
          return `${index + 1}. ${hit.title} — ${hit.url} (${from})`;
        }),
      ].join('\n');
    },
  };
}
