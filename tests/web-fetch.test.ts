/**
 * The web-fetch World: what its tool sends and returns, how it reports a refusal from the API, and
 * the contract its definition offers. The server is a real local one; only the API's answers are
 * scripted.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { WEB_FETCH_DEFAULTS, WEB_FETCH_PIXABAY_SECRET, WEB_FETCH_SECRET } from '../core/web-fetch/config.ts';
import { LANGUAGES } from 'cortico/core/language.ts';
import { WEB_FETCH } from '../core/web-fetch/definition.ts';
import { webFetchText } from '../core/web-fetch/strings.ts';
import { imageFetchTool, searchImagesTool, webFetchTool } from '../core/web-fetch/tools.ts';
import { WebFetchWorld } from '../core/web-fetch/world.ts';

const closing: Array<() => void> = [];
afterEach(() => { for (const close of closing.splice(0)) close(); });

/** Serves one `POST /v1/tools/fetch`, recording the URLs asked for. */
async function api(handler: (url: string) => { status?: number; body: unknown }): Promise<{ baseUrl: string; calls: string[] }> {
  const calls: string[] = [];
  const server: Server = createServer((req, res) => {
    let text = '';
    req.on('data', (chunk) => { text += chunk; });
    req.on('end', () => {
      const url = (JSON.parse(text) as { url?: string }).url ?? '';
      calls.push(url);
      const { status = 200, body } = handler(url);
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  closing.push(() => server.close());
  return { baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}`, calls };
}

/** Serves what the handler writes to a GET, recording the paths asked for. */
async function serveGet(handler: (path: string, res: ServerResponse) => void): Promise<{ origin: string; hits: string[] }> {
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

const options = (overrides: {
  baseUrl?: string;
  maxChars?: number;
  imageMaxBytes?: number;
  maxImageResults?: number;
  secret?: string;
  allowLocal?: boolean;
  pixabayKey?: string;
  pixabayBase?: string;
  bingFallback?: boolean;
  bingBase?: string;
  localFallback?: boolean;
  maxImageLinks?: number;
} = {}) => ({
  cfg: {
    ...WEB_FETCH_DEFAULTS,
    baseUrl: overrides.baseUrl ?? '',
    timeoutMs: 5000,
    ...(overrides.maxChars !== undefined ? { maxChars: overrides.maxChars } : {}),
    ...(overrides.imageMaxBytes !== undefined ? { imageMaxBytes: overrides.imageMaxBytes } : {}),
    ...(overrides.maxImageResults !== undefined ? { maxImageResults: overrides.maxImageResults } : {}),
    ...(overrides.maxImageLinks !== undefined ? { maxImageLinks: overrides.maxImageLinks } : {}),
    // the API tests never reach this machine; the local-read tests opt in
    localFallback: overrides.localFallback ?? false,
    bingFallback: overrides.bingFallback ?? false,
  },
  secret: (name: string) => {
    if (name === WEB_FETCH_SECRET) return overrides.secret ?? 'test-key';
    if (name === WEB_FETCH_PIXABAY_SECRET) return overrides.pixabayKey ?? '';
    return '';
  },
  storeSecret: () => {},
  allowLocal: overrides.allowLocal !== false,
  ...(overrides.pixabayBase ? { pixabayBase: overrides.pixabayBase } : {}),
  ...(overrides.bingBase ? { bingBase: overrides.bingBase } : {}),
});

function tool(baseUrl: string, overrides: { maxChars?: number; secret?: string; localFallback?: boolean } = {}) {
  return webFetchTool(options({ ...overrides, baseUrl }));
}

/** The image tools' options: they read from the same local server the page tests use. */
function imageTool(overrides: { imageMaxBytes?: number; allowLocal?: boolean } = {}) {
  return imageFetchTool(options(overrides));
}

/** The search tool's options: a provider base points at a local server, the keys are scripted. */
function searchTool(overrides: {
  pixabayKey?: string;
  pixabayBase?: string;
  maxImageResults?: number;
  bingFallback?: boolean;
  bingBase?: string;
  baseUrl?: string;
  secret?: string;
} = {}) {
  return searchImagesTool(options({ secret: '', ...overrides }));
}

/** Serves DeepSeek's `POST /v1/tools/<api>`, recording each request's API, key and body. */
async function deepseek(answer: (api: string, body: Record<string, unknown>) => { status?: number; body: unknown }) {
  const calls: Array<{ api: string; key: string; body: Record<string, unknown> }> = [];
  const server: Server = createServer((req, res) => {
    let text = '';
    req.on('data', (chunk) => { text += chunk; });
    req.on('end', () => {
      const call = { api: req.url!.replace('/v1/tools/', ''), key: req.headers.authorization ?? '', body: JSON.parse(text) as Record<string, unknown> };
      calls.push(call);
      const { status = 200, body } = answer(call.api, call.body);
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  closing.push(() => server.close());
  return { baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, calls };
}

describe('web_fetch', () => {
  it('sends the URL and returns the page title with its Markdown body', async () => {
    const { baseUrl, calls } = await api(() => ({ body: { title: '示例页', content: '# 标题\n\n正文' } }));
    const out = await tool(baseUrl).handler({ url: 'https://example.com/a?b=1' }, {} as never);
    expect(calls).toEqual(['https://example.com/a?b=1']);
    expect(out).toBe('web_fetch: https://example.com/a?b=1\n示例页\n\n# 标题\n\n正文');
  });

  it('cuts a long page and states the offset that continues it', async () => {
    const { baseUrl } = await api(() => ({ body: { title: 't', content: 'abcdefghijklmnopqrstuvwxyz' } }));
    const page = { url: 'https://example.com/' };
    expect(await tool(baseUrl, { maxChars: 10 }).handler(page, {} as never)).toBe(
      'web_fetch: https://example.com/\nt\n\nabcdefghij\n…(characters 1–10 of 26; call web_fetch with offset 10 to continue)',
    );
    expect(await tool(baseUrl, { maxChars: 10 }).handler({ ...page, offset: 10 }, {} as never)).toBe(
      'web_fetch: https://example.com/ (from character 11)\nt\n\nklmnopqrst\n…(characters 11–20 of 26; call web_fetch with offset 20 to continue)',
    );
    expect(await tool(baseUrl, { maxChars: 10 }).handler({ ...page, offset: 20 }, {} as never))
      .toBe('web_fetch: https://example.com/ (from character 21)\nt\n\nuvwxyz');
    for (const offset of [26, 100]) {
      expect(await tool(baseUrl, { maxChars: 10 }).handler({ ...page, offset }, {} as never))
        .toBe(`[bad input] offset ${offset} is past the end of the page (26 characters)`);
    }
    for (const offset of [-1, 1.5, '10']) {
      expect(await tool(baseUrl, { maxChars: 10 }).handler({ ...page, offset }, {} as never))
        .toBe('[bad input] offset must be a non-negative integer');
    }
  });

  it('reads a page directly on this machine when no key is set', async () => {
    const { origin, hits } = await serveGet((_path, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><html><head><title>示例 &amp; 更多</title><style>.x{color:red}</style><script>alert(1)</script></head>'
        + '<body><h1>标题</h1><p>Hello&nbsp;<b>world</b> &amp; <a href="/next">next</a>.</p><ul><li>one</li><li>two</li></ul></body></html>');
    });
    const out = await tool(origin, { secret: '', localFallback: true }).handler({ url: `${origin}/a` }, {} as never);
    expect(out).toBe([
      `web_fetch: ${origin}/a`,
      '示例 & 更多',
      '',
      '# 标题',
      '',
      `Hello world & [next](${origin}/next).`,
      '',
      '- one',
      '- two',
    ].join('\n'));
    expect(hits[0]).toBe('/a');
    expect(out).not.toContain('alert(1)');
    expect(out).not.toContain('color:red');
  });

  it('stops at the end of the main content and states where the rest of the page starts', async () => {
    const { origin } = await serveGet((_path, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<title>t</title><nav>menu words</nav><main>0123456789abcde</main>');
    });
    const read = (offset?: number) => tool(origin, { secret: '', localFallback: true, maxChars: 10 })
      .handler({ url: `${origin}/a`, ...(offset === undefined ? {} : { offset }) }, {} as never);
    expect(await read()).toBe(`web_fetch: ${origin}/a\nt\n\n0123456789\n…(characters 1–10 of 27, the first 17 of them the main content; call web_fetch with offset 10 to continue)`);
    expect(await read(10)).toBe(`web_fetch: ${origin}/a (from character 11)\nt\n\nabcde\n…(the main content ends here; the rest of the page, 10 characters such as navigation and sidebars, starts at offset 17)`);
    expect(await read(17)).toBe(`web_fetch: ${origin}/a (from character 18)\nt\n\nmenu words`);
  });

  it('reads directly when the Fetch API refuses, and refuses the local network', async () => {
    const { baseUrl } = await api(() => ({ status: 401, body: { error: { message: 'bad key' } } }));
    const { origin, hits } = await serveGet((_path, res) => {
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('plain words');
    });
    const out = await tool(baseUrl, { secret: 'bad-key', localFallback: true }).handler({ url: `${origin}/a` }, {} as never);
    expect(out).toContain('plain words');
    expect(hits).toContain('/a');

    const { origin: localOrigin, hits: localHits } = await serveGet((_path, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<p>local</p>');
    });
    const refused = webFetchTool(options({ baseUrl: '', secret: '', localFallback: true, allowLocal: false }));
    expect(await refused.handler({ url: `${localOrigin}/a` }, {} as never)).toContain('[fetch failed]');
    expect(localHits).toEqual([]);
  });

  it("reports the API's own reason when the page cannot be read", async () => {
    const { baseUrl } = await api(() => ({ status: 404, body: { error: { message: 'no usable content' } } }));
    expect(await tool(baseUrl).handler({ url: 'https://example.com/gone' }, {} as never))
      .toBe('[fetch failed] DeepSeek Fetch API 404: no usable content');
  });

  it('retries a 5xx and succeeds on the next try', async () => {
    let hits = 0;
    const { baseUrl } = await api(() => (++hits === 1 ? { status: 500, body: { error: { message: 'boom' } } } : { body: { title: 't', content: 'ok' } }));
    const out = await tool(baseUrl).handler({ url: 'https://example.com/' }, {} as never);
    expect(hits).toBe(2);
    expect(out).toContain('ok');
  });

  it('says it is not configured rather than calling without a key', async () => {
    const { baseUrl, calls } = await api(() => ({ body: { title: 't', content: 'c' } }));
    const out = await tool(baseUrl, { secret: '' }).handler({ url: 'https://example.com/' }, {} as never);
    expect(out).toContain('missing DEEPSEEK_SEARCH_API_KEY');
    expect(calls).toEqual([]);
  });

  it('refuses a URL it must not fetch', async () => {
    const { baseUrl, calls } = await api(() => ({ body: {} }));
    for (const url of ['ftp://example.com/x', 'file:///etc/passwd', 'https://user:pass@example.com/', 'example.com', '']) {
      expect(await tool(baseUrl).handler({ url }, {} as never)).toBe('[bad input] url must be an absolute http or https URL with a host and no credentials');
    }
    expect(calls).toEqual([]);
  });
});

const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0, 0, 0, 0, 0]);

describe('web_fetch_image', () => {
  it('returns the image as an attachment the bot can show', async () => {
    const { origin } = await serveGet((_path, res) => {
      res.writeHead(200, { 'Content-Type': 'image/png' });
      res.end(Buffer.from(png));
    });
    const out = await imageTool().handler({ url: `${origin}/cat.png` }, {} as never);
    expect(typeof out).toBe('object');
    const outcome = out as { text: string; blobs?: Array<{ bytes: Uint8Array; mime: string; name?: string; fallbackText: string }> };
    expect(outcome.text).toBe(`web image: ${origin}/cat.png · image/png · ${png.length} B`);
    expect(outcome.blobs).toHaveLength(1);
    expect(outcome.blobs?.[0]).toMatchObject({ mime: 'image/png', name: 'cat.png' });
    expect([...(outcome.blobs?.[0]?.bytes ?? [])]).toEqual([...png]);
    expect(outcome.blobs?.[0]?.fallbackText).toBe(`an image from 127.0.0.1:${new URL(origin).port}`);
  });

  it('keeps a file name that carries a literal percent sign', async () => {
    const { origin } = await serveGet((_path, res) => {
      res.writeHead(200, { 'Content-Type': 'image/png' });
      res.end(Buffer.from(png));
    });
    const out = await imageTool().handler({ url: `${origin}/100%.png` }, {} as never) as { blobs?: Array<{ name?: string }> };
    expect(out.blobs?.[0]?.name).toBe('100_.png');
  });

  it('refuses an answer that is not an image', async () => {
    const { origin } = await serveGet((_path, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<html></html>');
    });
    expect(await imageTool().handler({ url: `${origin}/x.html` }, {} as never)).toBe('[not an image] the answer is text/html');
  });

  it('refuses an image over the size limit', async () => {
    const { origin } = await serveGet((_path, res) => {
      res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': '2048' });
      res.flushHeaders();
      res.write(Buffer.from(png));
    });
    expect(await imageTool({ imageMaxBytes: 1024 }).handler({ url: `${origin}/big.png` }, {} as never)).toMatch(/^\[too large\]/);
  });

  it('will not read the local network unless a test says so', async () => {
    const { origin, hits } = await serveGet((_path, res) => {
      res.writeHead(200, { 'Content-Type': 'image/png' });
      res.end(Buffer.from(png));
    });
    expect(await imageTool({ allowLocal: false }).handler({ url: `${origin}/cat.png` }, {} as never)).toMatch(/^\[not allowed\]/);
    expect(hits).toEqual([]);
  });

  it('refuses a URL it must not fetch', async () => {
    for (const url of ['ftp://example.com/cat.png', 'https://user:pass@example.com/cat.png', 'example.com']) {
      expect(await imageTool().handler({ url }, {} as never)).toBe('[bad input] url must be an absolute http or https URL with a host and no credentials');
    }
  });
});

describe('web_search_images', () => {
  it('returns picture addresses and their credits from Pixabay', async () => {
    const { origin, hits } = await serveGet((_path, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        hits: [
          { tags: 'a corgi on grass', user: 'Ann', largeImageURL: 'https://images.example.com/corgi.jpg' },
          { tags: '', user: '', largeImageURL: 'https://images.example.com/two.jpg' },
        ],
      }));
    });
    const out = await searchTool({ pixabayKey: 'k', pixabayBase: origin }).handler({ query: 'corgi' }, {} as never);
    expect(out).toBe([
      'web images: corgi',
      '1. a corgi on grass — https://images.example.com/corgi.jpg (by Ann · Pixabay)',
      '2. a picture — https://images.example.com/two.jpg (Pixabay)',
    ].join('\n'));
    expect(hits[0]).toContain('key=k');
  });

  it('says which key it needs when none is set', async () => {
    expect(await searchTool().handler({ query: 'corgi' }, {} as never))
      .toBe('[tool failed] image search needs a DeepSeek key or PIXABAY_API_KEY');
  });

  it('reports an empty answer as nothing found', async () => {
    const { origin } = await serveGet((_path, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ hits: [] }));
    });
    expect(await searchTool({ pixabayKey: 'k', pixabayBase: origin }).handler({ query: 'nonexistent' }, {} as never))
      .toBe('[no results] nothing found for "nonexistent"');
  });

  it('names the provider status when it refuses the key', async () => {
    const { origin } = await serveGet((_path, res) => {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 401 }));
    });
    expect(await searchTool({ pixabayKey: 'bad', pixabayBase: origin }).handler({ query: 'corgi' }, {} as never))
      .toBe('[fetch failed] HTTP 401');
  });

  it('refuses an empty query', async () => {
    for (const query of ['', 'x'.repeat(201)]) {
      expect(await searchTool().handler({ query }, {} as never)).toBe('[bad input] query must be 1 to 200 characters');
    }
  });
});

describe('web_search_images through DeepSeek', () => {
  const found = { results: [{ title: 'A poster', url: 'https://example.com/page', image: { url: 'https://img.example.com/copy', originurl: 'https://example.com/original.png' } }] };

  it('asks DeepSeek before Pixabay and names the page each picture is on', async () => {
    const { baseUrl, calls } = await deepseek(() => ({ body: found }));
    const pixabay = await serveGet((_path, res) => res.end('{}'));
    const out = await searchTool({ baseUrl, secret: 'k', pixabayKey: 'p', pixabayBase: pixabay.origin }).handler({ query: 'poster' }, {} as never);
    expect(out).toBe('web images: poster\n1. A poster — https://img.example.com/copy (on https://example.com/page · DeepSeek)');
    expect(calls).toEqual([{ api: 'search', key: 'Bearer k', body: { type: 'text_to_image', query: 'poster', count: WEB_FETCH_DEFAULTS.maxImageResults } }]);
    expect(pixabay.hits).toEqual([]);
  });

  it('goes on to Pixabay when DeepSeek refuses', async () => {
    const { baseUrl } = await deepseek(() => ({ status: 402, body: { error: { message: 'Insufficient Balance' } } }));
    const { origin } = await serveGet((_path, res) => res.end(JSON.stringify({ hits: [{ tags: 'a poster', user: '', largeImageURL: 'https://images.example.com/p.jpg' }] })));
    expect(await searchTool({ baseUrl, secret: 'k', pixabayKey: 'p', pixabayBase: origin }).handler({ query: 'poster' }, {} as never))
      .toContain('https://images.example.com/p.jpg (Pixabay)');
  });

  it('searches by an attachment or a picture URL, on DeepSeek alone', async () => {
    const { baseUrl, calls } = await deepseek(() => ({ body: found }));
    const bytes = Uint8Array.from([1, 2, 3]);
    const by = searchImagesTool({
      ...options({ baseUrl, secret: 'k' }),
      attachment: (handle: string) => (handle === 'log:pic' ? { bytes, mime: 'image/png' } : handle === 'log:doc' ? { bytes, mime: 'application/pdf' } : null),
    });
    expect(await by.handler({ image: 'log:pic' }, {} as never)).toContain('on https://example.com/page');
    await by.handler({ image: 'https://example.com/a.png', query: 'poster' }, {} as never);
    expect(calls.map((call) => call.body)).toEqual([
      { type: 'image_to_image', image: { base64: Buffer.from(bytes).toString('base64') }, count: WEB_FETCH_DEFAULTS.maxImageResults },
      { type: 'image_to_image', image: { url: 'https://example.com/a.png' }, query: 'poster', count: WEB_FETCH_DEFAULTS.maxImageResults },
    ]);
    expect(await by.handler({ image: 'log:gone' }, {} as never)).toBe('[bad input] no attachment log:gone');
    expect(await by.handler({ image: 'log:doc' }, {} as never)).toBe('[bad input] log:doc is application/pdf, not a picture');
    expect(calls).toHaveLength(2);
  });

  it('does not search the picture\'s words elsewhere when DeepSeek refuses the picture', async () => {
    const { baseUrl } = await deepseek(() => ({ status: 400, body: { error: { message: 'Content Exists Risk' } } }));
    const pixabay = await serveGet((_path, res) => res.end('{}'));
    expect(await searchTool({ baseUrl, secret: 'k', pixabayKey: 'p', pixabayBase: pixabay.origin }).handler({ image: 'https://example.com/a.png', query: 'poster' }, {} as never))
      .toBe('[fetch failed] DeepSeek Search API 400: Content Exists Risk');
    expect(pixabay.hits).toEqual([]);
  });

  it('says a picture search needs a DeepSeek key', async () => {
    expect(await searchTool({ pixabayKey: 'p' }).handler({ image: 'https://example.com/a.png' }, {} as never))
      .toBe('[tool failed] searching by picture needs a DeepSeek key');
  });
});

describe('web_fetch on the shared chat key', () => {
  const shared = (baseUrl: string, allowLocal = true) => webFetchTool({ ...options({ baseUrl, secret: '', localFallback: true, maxImageLinks: 0, allowLocal }), chatKey: () => 'chat' });

  it('reads on this machine and leaves the paid API alone', async () => {
    const { baseUrl, calls } = await deepseek(() => ({ body: { title: '', content: 'through the API' } }));
    const { origin } = await serveGet((_path, res) => { res.setHeader('Content-Type', 'text/html'); res.end('<title>T</title><p>read here</p>'); });
    expect(await shared(baseUrl).handler({ url: `${origin}/` }, {} as never)).toContain('read here');
    expect(calls).toEqual([]);
  });

  it('asks the API for a page this machine cannot read, but never for one in the local network', async () => {
    const { baseUrl, calls } = await deepseek(() => ({ body: { title: 'T', content: 'through the API' } }));
    const { origin } = await serveGet((_path, res) => { res.writeHead(403); res.end(); });
    expect(await shared(baseUrl).handler({ url: `${origin}/` }, {} as never)).toContain('through the API');
    expect(calls).toMatchObject([{ api: 'fetch', key: 'Bearer chat' }]);
    expect(await shared(baseUrl, false).handler({ url: `${origin}/` }, {} as never)).toContain('resolves into the local network');
    expect(calls).toHaveLength(1);
  });
});

/** A World whose secrets can change, as the settings page's setKey does. */
function settingsWorld(keys: Record<string, string> = {}) {
  const secrets: Record<string, string> = { ...keys };
  const stored: Array<[string, string]> = [];
  const world = WEB_FETCH.create({
    cfg: { ...WEB_FETCH_DEFAULTS },
    secret: (name: string) => secrets[name] ?? '',
    storeSecret: (name: string, value: string) => { secrets[name] = value; stored.push([name, value]); },
  } as unknown as Parameters<typeof WEB_FETCH.create>[0]);
  return { world, secrets, stored };
}

describe('the settings page', () => {
  it('shows a lamp per capability and a badge per key', () => {
    const { world } = settingsWorld({ [WEB_FETCH_PIXABAY_SECRET]: 'abcdefghijklmnop' });
    const ui = world.webUi!('en');
    expect(ui.label).toBe('WebFetch');
    expect(ui.lamps?.map((lamp) => [lamp.label, lamp.state])).toEqual([['Pages', 'online'], ['Pictures', 'online']]);
    expect(ui.lamps?.[0]?.hint).toBe('Local read');
    expect(ui.badges?.map((badge) => [badge.label, badge.value])).toEqual([
      ['DeepSeek key', 'none'],
      ['Pixabay key', 'Set'],
    ]);
  });

  it('shows the page lamp offline only when local reading is off and no key is set', () => {
    const world = new WebFetchWorld({
      cfg: { ...WEB_FETCH_DEFAULTS, localFallback: false },
      secret: () => '',
      storeSecret: () => {},
    });
    expect(world.webUi('en').lamps?.[0]).toMatchObject({ label: 'Pages', state: 'offline', hint: 'Not set' });
  });

  it('never returns a whole key, only its masked form', async () => {
    const { world } = settingsWorld({ [WEB_FETCH_PIXABAY_SECRET]: 'abcdefghijklmnop' });
    const state = await world.webUi!().invoke!('setup', 'state', []) as Record<string, string | null>;
    expect(state).toEqual({ fetch: null, pixabay: 'abcdef…mnop' });
  });

  it('saves and clears a key through the World, so the next search reads it', async () => {
    const { world, secrets, stored } = settingsWorld();
    const ui = world.webUi!('en');
    await ui.invoke!('setup', 'setKey', ['pixabay', '  fresh-key-123456  ']);
    expect(stored).toEqual([[WEB_FETCH_PIXABAY_SECRET, 'fresh-key-123456']]);
    expect(secrets[WEB_FETCH_PIXABAY_SECRET]).toBe('fresh-key-123456');
    expect(await ui.invoke!('setup', 'state', [])).toMatchObject({ pixabay: 'fresh-…3456' });
    await ui.invoke!('setup', 'clearKey', ['pixabay']);
    expect(secrets[WEB_FETCH_PIXABAY_SECRET]).toBe('');
    expect(await ui.invoke!('setup', 'state', [])).toMatchObject({ pixabay: null });
  });

  it('refuses an empty key, an unknown key name, panel or method', async () => {
    const { world } = settingsWorld();
    const ui = world.webUi!('en');
    await expect(ui.invoke!('setup', 'setKey', ['pixabay', '   '])).rejects.toThrow('Paste a key first');
    await expect(ui.invoke!('setup', 'setKey', ['nope', 'abc'])).rejects.toThrow('Unknown key: nope');
    await expect(ui.invoke!('other', 'state', [])).rejects.toThrow('Unknown panel: other');
    await expect(ui.invoke!('setup', 'delete', [])).rejects.toThrow('Unknown method: delete');
  });

  it('offers the state method by GET and says what a test needs', async () => {
    const { world } = settingsWorld();
    const ui = world.webUi!('en');
    expect(ui.panels?.[0]).toMatchObject({ id: 'setup', getMethods: ['state'] });
    await expect(ui.invoke!('setup', 'test', [])).rejects.toThrow('Set a Pixabay key before testing');
  });

  it('reports a refused Pixabay key as a failure even when Bing could answer', async () => {
    const pixabay = await serveGet((_path, res) => {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end('{"status":401}');
    });
    const bing = await serveGet((_path, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"data":[{"title":"a corgi","image":"https://cdn.example.com/corgi.jpg","source":"example"}]}');
    });
    const world = new WebFetchWorld({
      cfg: { ...WEB_FETCH_DEFAULTS, bingFallback: true },
      secret: (name: string) => (name === WEB_FETCH_PIXABAY_SECRET ? 'bad-key' : ''),
      storeSecret: () => {},
      pixabayBase: pixabay.origin,
      bingBase: bing.origin,
    });
    await expect(world.webUi('en').invoke!('setup', 'test', [])).rejects.toThrow('HTTP 401');
    expect(bing.hits).toEqual([]);
  });

  it('renders its own settings group', () => {
    const { world } = settingsWorld();
    const group = world.webUi!('en').config?.[0];
    expect(group?.id).toBe('world:web-fetch');
    expect(Object.keys(group?.schema.properties ?? {})).toEqual([
      'worlds.web-fetch.baseUrl',
      'worlds.web-fetch.maxChars',
      'worlds.web-fetch.imageMaxBytes',
      'worlds.web-fetch.maxImageResults',
      'worlds.web-fetch.maxImageLinks',
      'worlds.web-fetch.pageMaxBytes',
      'worlds.web-fetch.localFallback',
      'worlds.web-fetch.bingFallback',
      'worlds.web-fetch.timeoutMs',
    ]);
    expect(group?.schema.properties['worlds.web-fetch.maxChars']).toMatchObject({ type: 'integer', 'x-hot': true });
  });
});

describe('the web-fetch settings text', () => {
  it('is written in all eleven app languages', () => {
    const keysOf = (language: (typeof LANGUAGES)[number]) => Object.keys(webFetchText(language)).sort();
    for (const language of LANGUAGES) {
      expect(keysOf(language)).toEqual(keysOf('en'));
      expect(webFetchText(language).panelTitle.length).toBeGreaterThan(0);
    }
    expect(webFetchText('zh-Hant').panelTitle).toBe('快速設定');
    expect(webFetchText('ja').panelTitle).toBe('クイック設定');
    expect(webFetchText('ko').panelTitle).toBe('빠른 설정');
    expect(webFetchText('fr').panelTitle).toBe('Configuration rapide');
    expect(webFetchText('de').panelTitle).toBe('Schnelle Einrichtung');
    expect(webFetchText('es-419').panelTitle).toBe('Configuración rápida');
    expect(webFetchText('pt-BR').panelTitle).toBe('Configuração rápida');
    expect(webFetchText('it').panelTitle).toBe('Configurazione rapida');
    expect(webFetchText('ru').panelTitle).toBe('Быстрая настройка');
  });
});

describe('the web-fetch World', () => {
  it('mounts both tools and describes them for the WebUI', () => {
    const world = WEB_FETCH.create({ cfg: { ...WEB_FETCH_DEFAULTS }, secret: () => 'test-key', storeSecret: () => {} } as unknown as Parameters<typeof WEB_FETCH.create>[0]);
    expect(world.id).toBe(WEB_FETCH.id);
    expect(world.tools().map((tool) => tool.name)).toEqual(['web_fetch', 'web_fetch_image', 'web_search_images']);
    expect(WEB_FETCH.describe?.tools.map((tool) => tool.name)).toEqual(['web_fetch', 'web_fetch_image', 'web_search_images']);
    expect(WEB_FETCH.defaults()).toEqual(WEB_FETCH_DEFAULTS);
  });
});
