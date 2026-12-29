/**
 * Reading one page directly from this machine: the fallback when no Fetch API key is set or the API
 * call fails. It shares the SSRF, redirect, timeout and size guards in http.ts, then turns HTML into
 * readable text and ignores scripts, styles and embedded documents.
 */
import { openUrl } from './http.ts';

export interface LocalPageOptions {
  timeoutMs: number;
  maxBytes: number;
  /** Tests read from a server on this machine; the tools never set it. */
  allowLocal?: boolean;
}

export interface LocalPage {
  title: string;
  content: string;
}

const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ensp: ' ', emsp: ' ', thinsp: ' ',
  mdash: '—', ndash: '–', hellip: '…', middot: '·', bull: '•', laquo: '«', raquo: '»',
  lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', sbquo: '‚', bdquo: '„', copy: '©', reg: '®', trade: '™',
  times: '×', divide: '÷', plusmn: '±', deg: '°', micro: 'µ', para: '¶', sect: '§', euro: '€', pound: '£', yen: '¥',
  cent: '¢', frac12: '½', frac14: '¼', frac34: '¾', sup2: '²', sup3: '³', shy: '',
  aacute: 'á', agrave: 'à', acirc: 'â', auml: 'ä', atilde: 'ã', aring: 'å', aelig: 'æ', ccedil: 'ç',
  eacute: 'é', egrave: 'è', ecirc: 'ê', euml: 'ë', iacute: 'í', igrave: 'ì', icirc: 'î', iuml: 'ï',
  ntilde: 'ñ', oacute: 'ó', ograve: 'ò', ocirc: 'ô', ouml: 'ö', otilde: 'õ', oslash: 'ø', uacute: 'ú',
  ugrave: 'ù', ucirc: 'û', uuml: 'ü', yacute: 'ý', yuml: 'ÿ', szlig: 'ß', Aacute: 'Á', Eacute: 'É', Oacute: 'Ó', Uacute: 'Ú',
  Auml: 'Ä', Ouml: 'Ö', Uuml: 'Ü', Ccedil: 'Ç', Ntilde: 'Ñ',
};

/** Decodes numeric and the common named HTML entities; anything else is left as written. */
export function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]+);/gi, (whole, body: string) => {
    if (body[0] === '#') {
      const code = body[1] === 'x' || body[1] === 'X' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return whole;
      try { return String.fromCodePoint(code); } catch { return whole; }
    }
    return NAMED_ENTITIES[body] ?? NAMED_ENTITIES[body.toLowerCase()] ?? whole;
  });
}

const attr = (tag: string, name: string): string => {
  const found = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i').exec(tag);
  return found ? decodeEntities(found[1] ?? found[2] ?? found[3] ?? '') : '';
};

const stripTags = (html: string): string => html.replace(/<[^>]*>/g, '');

const tidy = (text: string): string => text.replace(/\r\n?/g, '\n').replace(/\u00a0/g, ' ')
  .split('\n').map((line) => line.replace(/[ \t\f\v]+/g, ' ').trim()).join('\n')
  .replace(/\n{3,}/g, '\n\n').trim();

/** Removes elements whose text is not content: scripts, styles and embedded documents. */
function dropNonContent(html: string): string {
  return html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<head\b[^>]*>[\s\S]*?<\/head\s*>/gi, '')
    .replace(/<(script|style|noscript|template|svg|canvas|iframe|object)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '')
    .replace(/<(script|style|noscript|template|svg|canvas|iframe|object)\b[^>]*\/>/gi, '');
}

function convertHtml(html: string, baseUrl: string): string {
  let text = dropNonContent(html);
  // anchors keep their address; relative addresses resolve against the page that answered
  text = text.replace(/<a\b([^>]*)>([\s\S]*?)<\/a\s*>/gi, (whole, attributes: string, inner: string) => {
    const label = tidy(stripTags(inner));
    const href = attr(attributes, 'href').trim();
    if (!label) return '';
    if (!href) return label;
    try {
      const target = new URL(href, baseUrl);
      if (target.protocol === 'http:' || target.protocol === 'https:' || target.protocol === 'mailto:') return `[${label}](${target.href})`;
    } catch { /* a malformed address is not worth keeping */ }
    return label;
  });
  text = text.replace(/<img\b[^>]*>/gi, (tag) => {
    const alt = attr(tag, 'alt').trim();
    return alt ? ` [${alt}] ` : ' ';
  });
  text = text.replace(/<br\b[^>]*>/gi, '\n');
  text = text.replace(/<li\b[^>]*>/gi, '\n- ');
  text = text.replace(/<(?:hr)\b[^>]*>/gi, '\n\n');
  text = text.replace(/<\/?(?:td|th)\b[^>]*>/gi, ' | ');
  text = text.replace(/<\/?(?:tr|table|thead|tbody|tfoot)\b[^>]*>/gi, '\n');
  text = text.replace(/<\/?(?:p|div|section|article|main|header|footer|aside|nav|figure|figcaption|blockquote|pre|ul|ol|dl|dt|dd|address|details|summary|form|fieldset)\b[^>]*>/gi, '\n\n');
  for (let level = 6; level >= 1; level -= 1) {
    const pattern = new RegExp(`<h${level}\\b[^>]*>([\\s\\S]*?)<\\/h${level}\\s*>`, 'gi');
    text = text.replace(pattern, (_whole, inner: string) => `\n\n${'#'.repeat(level)} ${inner.trim()}\n\n`);
  }
  text = stripTags(text);
  return tidy(decodeEntities(text));
}

function charsetOf(contentType: string, bytes: Uint8Array): string {
  const fromHeader = /charset\s*=\s*"?([^";\s]+)/i.exec(contentType)?.[1];
  if (fromHeader) return fromHeader;
  const head = Buffer.from(bytes.subarray(0, 4096)).toString('latin1');
  return /<meta[^>]+charset\s*=\s*["']?([^"'\s/>]+)/i.exec(head)?.[1] ?? 'utf-8';
}

function decodeBody(bytes: Uint8Array, contentType: string): string {
  const charset = charsetOf(contentType, bytes);
  try {
    return new TextDecoder(charset).decode(bytes);
  } catch {
    return new TextDecoder('utf-8').decode(bytes);
  }
}

function titleOf(html: string): string {
  const raw = /<title\b[^>]*>([\s\S]*?)<\/title\s*>/i.exec(html)?.[1] ?? '';
  return tidy(decodeEntities(stripTags(dropNonContent(raw))));
}

const READABLE = /^(?:text\/[^;]+|application\/(?:xhtml\+xml|xml|json|ld\+json|rss\+xml|atom\+xml|javascript|ecmascript)|[^/]+\/(?:[^;]+\+)?(?:xml|json))$/i;

/** One GET on this machine; markup becomes readable text, plain text is kept, other types are refused. */
export async function readLocalPage(rawUrl: string, opts: LocalPageOptions): Promise<LocalPage> {
  const result = await openUrl(rawUrl, {
    timeoutMs: opts.timeoutMs,
    maxBytes: opts.maxBytes,
    ...(opts.allowLocal ? { allowLocal: true } : {}),
    headers: {
      'User-Agent': 'Mozilla/5.0 (compatible; CoopanionWebFetch/1.0)',
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,text/plain;q=0.8,application/json;q=0.7,*/*;q=0.5',
    },
  });
  if (result.type && !READABLE.test(result.type)) {
    throw new Error(`the answer is ${result.type}, which is not readable text`);
  }
  const raw = decodeBody(result.bytes, result.contentType);
  const markup = result.type === 'text/html' || result.type === 'application/xhtml+xml' || result.type.endsWith('+xml')
    || result.type === 'application/xml' || (!result.type && /^\s*(?:<!doctype html|<html)/i.test(raw.slice(0, 512)));
  if (markup) return { title: titleOf(raw), content: convertHtml(raw, result.url) };
  return { title: '', content: tidy(raw) };
}
