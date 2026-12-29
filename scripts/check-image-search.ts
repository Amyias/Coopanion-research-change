/**
 * The hand-run check behind image search: ask each provider for one query and report how many picture
 * addresses came back. Run it before a release; zero pictures means a provider changed or refused the
 * key. Bing needs no key; DeepSeek is asked, as one paid search, only when DEEPSEEK_SEARCH_API_KEY is in
 * this shell. The deployment's key is not read.
 */
import { WEB_FETCH_DEFAULTS, WEB_FETCH_SECRET } from '../core/web-fetch/config.ts';
import { searchImages, type ImageSearchOptions } from '../core/web-fetch/image-search.ts';

const QUERY = 'corgi puppy';
const { baseUrl } = WEB_FETCH_DEFAULTS;
const timeoutMs = 20_000;
const key = (process.env[WEB_FETCH_SECRET] ?? '').trim();

async function check(name: string, provider: Partial<ImageSearchOptions>): Promise<void> {
  try {
    const found = await searchImages(QUERY, { maxResults: 5, timeoutMs, ...provider });
    for (const hit of found) console.log('•', `[${hit.provider}]`, hit.title.slice(0, 50), '|', hit.url.slice(0, 90));
    console.log(`ok: ${name} returned ${found.length} pictures for "${QUERY}"`);
  } catch (error) {
    console.log(`MISMATCH: ${name}:`, error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}

await check('Bing', {});
if (key) await check('DeepSeek', { deepseek: { baseUrl, key, timeoutMs }, bingFallback: false });
else console.log(`no ${WEB_FETCH_SECRET} in this shell; DeepSeek not checked`);
