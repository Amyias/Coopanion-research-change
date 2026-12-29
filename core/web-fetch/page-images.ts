/**
 * Picture addresses in a page's HTML: og:image and twitter:image, <img> sources (lazy-loading
 * attributes included), and <source srcset>, resolved against the page. Only addresses are returned;
 * nothing is downloaded here, and web_fetch_image reads the one the bot picks.
 */
import { walkMarkup } from './html.ts';
import { OpenError, openUrl } from './http.ts';

export interface PageImage {
  url: string;
  alt: string;
}

export interface ReadPageImagesOptions {
  timeoutMs: number;
  maxBytes: number;
  maxImages: number;
  /** Tests run against a server on this machine; the tool never sets it. */
  allowLocal?: boolean;
}

/** Attributes that carry the picture, in the order a reader should prefer them. */
const IMG_ATTRS = ['src', 'data-src', 'data-original', 'data-lazy-src', 'data-actualsrc', 'data-url'];
/** Extensions web_fetch_image cannot read; keeping them out keeps the list usable. */
const UNREADABLE = /\.(?:svg|ico|bmp|avif|tiff?|heic)(?:$|[?#])/i;

/** The first usable address in a srcset value ("a.jpg 1x, b.jpg 2x" → "a.jpg"). */
function firstCandidate(srcset: string): string {
  const first = srcset.split(',')[0]?.trim() ?? '';
  return first.split(/\s+/)[0] ?? '';
}

/** The absolute picture address a raw attribute value names, or null for anything not a public http(s) picture. */
function pictureUrl(raw: string, base: string): string | null {
  if (!raw || /^(?:data|blob|javascript|about):/i.test(raw)) return null;
  let url: URL;
  try {
    url = new URL(raw, base);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (UNREADABLE.test(url.pathname + url.search)) return null;
  return url.href;
}

/** Picture addresses from one page, the ones its <meta> tags name first, without duplicates, at most `max`. */
export function extractPageImages(html: string, baseUrl: string, max: number): PageImage[] {
  const named: PageImage[] = [];
  const shown: PageImage[] = [];
  const sources: PageImage[] = [];
  const add = (to: PageImage[], raw: string | undefined, alt = ''): void => {
    const url = to.length < max ? pictureUrl((raw ?? '').trim(), baseUrl) : null;
    if (url && !to.some((image) => image.url === url)) to.push({ url, alt: alt.trim().slice(0, 120) });
  };
  walkMarkup(html, {
    open(tag, attributes) {
      if (tag === 'meta') {
        const name = (attributes.property || attributes.name || '').toLowerCase();
        if (/^(?:og:image(?::url)?|twitter:image(?::src)?)$/.test(name)) add(named, attributes.content);
      } else if (tag === 'img') {
        add(shown, firstCandidate(attributes.srcset ?? ''), attributes.alt);
        for (const name of IMG_ATTRS) add(shown, attributes[name], attributes.alt);
        add(shown, firstCandidate(attributes['data-srcset'] ?? ''), attributes.alt);
      } else if (tag === 'source') add(sources, firstCandidate(attributes.srcset || attributes['data-srcset'] || ''));
    },
    close() {},
    text() {},
  });
  const found = new Map<string, PageImage>();
  for (const image of [...named, ...shown, ...sources]) if (!found.has(image.url)) found.set(image.url, image);
  return [...found.values()].slice(0, max);
}

/** The charset the answer declares, or utf-8 when it names none this runtime knows. */
function decoderFor(contentType: string): (bytes: Uint8Array) => string {
  const charset = /charset\s*=\s*"?([\w-]+)"?/i.exec(contentType)?.[1] ?? '';
  let decoder: { decode(bytes?: Uint8Array): string };
  try {
    decoder = new TextDecoder(charset || 'utf-8');
  } catch {
    decoder = new TextDecoder('utf-8');
  }
  return (bytes) => decoder.decode(bytes);
}

/** Picture addresses from one page; a non-HTML answer, an unreachable page or no pictures all answer with none. */
export async function readPageImages(pageUrl: string, opts: ReadPageImagesOptions): Promise<PageImage[]> {
  let opened: { url: string; bytes: Uint8Array; type: string; contentType: string };
  try {
    opened = await openUrl(pageUrl, {
      timeoutMs: opts.timeoutMs,
      maxBytes: opts.maxBytes,
      ...(opts.allowLocal ? { allowLocal: true } : {}),
    });
  } catch (error) {
    if (error instanceof OpenError) return [];
    throw error;
  }
  if (opened.type && opened.type !== 'text/html' && opened.type !== 'application/xhtml+xml') return [];
  return extractPageImages(decoderFor(opened.contentType)(opened.bytes), opened.url, opts.maxImages);
}
