/**
 * Reading one page directly from this machine: the fallback when no Fetch API key is set or the API
 * call fails. It shares the SSRF, redirect, timeout and size guards in http.ts; page-text.ts turns the
 * markup into text.
 */
import { openUrl } from './http.ts';
import { htmlToText, xmlToText, type PageText } from './page-text.ts';

export interface LocalPageOptions {
  timeoutMs: number;
  maxBytes: number;
  /** Tests read from a server on this machine; the tools never set it. */
  allowLocal?: boolean;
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

const READABLE = /^(?:text\/[^;]+|application\/(?:xhtml\+xml|xml|json|ld\+json|rss\+xml|atom\+xml|javascript|ecmascript)|[^/]+\/(?:[^;]+\+)?(?:xml|json))$/i;

/** One GET on this machine; markup becomes readable text, plain text is kept, other types are refused. */
export async function readLocalPage(rawUrl: string, opts: LocalPageOptions): Promise<PageText> {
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
  const html = ['text/html', 'application/xhtml+xml'].includes(result.type) || ((!result.type || result.type === 'application/xml') && /^\s*(?:<!doctype html|<html)/i.test(raw.slice(0, 512)));
  if (html) return htmlToText(raw, result.url);
  if (/[/+]xml$/.test(result.type)) return xmlToText(raw, result.url);
  const content = raw.replace(/\r\n?/g, '\n').trim();
  return { title: '', content, mainEnd: content.length };
}
