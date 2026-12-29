/**
 * The picture search: what a hit carries, and how an empty or refusing DeepSeek ends with the Bing
 * fallback off. DeepSeek is a real local server here.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { ImageSearchError, searchImages, type ImageSearchOptions } from '../core/web-fetch/image-search.ts';

const closing: Array<() => void> = [];
afterEach(() => {
  for (const close of closing.splice(0)) close();
});

/** Serves what the handler writes to a GET, recording the paths asked for. */
async function serve(handler: (path: string, res: ServerResponse) => void): Promise<{ origin: string; hits: string[] }> {
  const hits: string[] = [];
  const server: Server = createServer((req, res) => {
    hits.push(req.url ?? '');
    handler(req.url ?? '', res);
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  closing.push(() => { server.closeAllConnections(); server.close(); });
  const { port } = server.address() as AddressInfo;
  return { origin: `http://127.0.0.1:${port}`, hits };
}

const json = (res: ServerResponse, body: unknown, status = 200): void => {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
};

function options(baseUrl = '', overrides: Partial<ImageSearchOptions> = {}): ImageSearchOptions {
  return {
    maxResults: 8,
    timeoutMs: 5000,
    bingFallback: false,
    ...(baseUrl ? { deepseek: { baseUrl, key: 'k', timeoutMs: 5000 } } : {}),
    ...overrides,
  };
}

const found = (url: string) => ({ title: 'corgi puppy', url: 'https://example.com/page', image: { url } });

describe('searchImages', () => {
  it('maps a DeepSeek answer to a hit with its page and provider', async () => {
    const api = await serve((_path, res) => json(res, { results: [found('https://img.example.com/a.jpg')] }));
    expect(await searchImages('corgi', options(api.origin))).toEqual([
      { title: 'corgi puppy', url: 'https://img.example.com/a.jpg', credit: '', page: 'https://example.com/page', provider: 'DeepSeek' },
    ]);
  });

  it('caps the list at the configured count', async () => {
    const api = await serve((_path, res) => json(res, { results: [1, 2, 3, 4].map((n) => found(`https://img.example.com/${n}.jpg`)) }));
    expect(await searchImages('corgi', options(api.origin, { maxResults: 2 }))).toHaveLength(2);
  });

  it('skips entries without a direct picture address', async () => {
    const api = await serve((_path, res) => json(res, { results: [found('ftp://nope'), found('https://img.example.com/a.jpg')] }));
    expect((await searchImages('corgi', options(api.origin))).map((hit) => hit.url)).toEqual(['https://img.example.com/a.jpg']);
  });

  it('says nothing was found when DeepSeek answers with nothing', async () => {
    const api = await serve((_path, res) => json(res, { results: [] }));
    await expect(searchImages('unicorn', options(api.origin)))
      .rejects.toMatchObject({ kind: 'no-results', message: 'nothing found for "unicorn"' });
  });

  it('reports a refusal, and asks Bing nothing while the fallback is off', async () => {
    const api = await serve((_path, res) => json(res, {}, 401));
    const bing = await serve((_path, res) => res.end('{"murl":"https://cdn.example.com/corgi.jpg"}'));
    await expect(searchImages('corgi', options(api.origin, { bingBase: bing.origin })))
      .rejects.toThrow('DeepSeek Search API 401');
    expect(bing.hits).toEqual([]);
  });

  it('says it needs a key when none is set', async () => {
    const error = await searchImages('corgi', options()).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ImageSearchError);
    expect(error).toMatchObject({ kind: 'no-provider', message: 'image search needs a key' });
  });
});
