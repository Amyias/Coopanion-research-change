/** Which key the search tools get while the chat's DeepSeek key is shared, and what the search page shows meanwhile. */
import { describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { siteOf, VENDORS } from 'cortico-provider-coo';
import { WEBSEARCH } from 'cortico/worlds/websearch/definition.ts';
import { WEBSEARCH_DEFAULTS, WEBSEARCH_SECRETS, type WebSearchPanelState } from 'cortico/worlds/websearch/config.ts';
import { SHARE_KEY, atDeepSeek, deepseekChatKey, searchWithChatKey } from '../core/deepseek-key.ts';

const DEEPSEEK = siteOf(VENDORS.find((vendor) => vendor.id === 'deepseek')!, 'cn').baseUrl;

/** Endpoints on disk, each with its key in its own `.env`; the names keep clear of the process environment. */
function endpoints(entries: Record<string, { baseUrl: string; key?: string }>, active: string, share?: boolean) {
  const dir = mkdtempSync(join(tmpdir(), 'coo-key-'));
  const providers = Object.fromEntries(Object.entries(entries).map(([name, { baseUrl, key }]) => {
    mkdirSync(join(dir, name));
    if (key) writeFileSync(join(dir, name, '.env'), `TEST_CHAT_KEY=${key}\n`);
    return [name, { kind: 'coo', baseUrl, secret: 'TEST_CHAT_KEY' }];
  }));
  const config = { providers, activeProvider: active, companion: share === undefined ? {} : { [SHARE_KEY.split('.')[1]!]: share } };
  return deepseekChatKey(config as never, dir);
}

describe('the chat key', () => {
  it('is the active DeepSeek endpoint\'s, or another DeepSeek endpoint\'s', () => {
    const two = { a: { baseUrl: DEEPSEEK, key: 'first' }, b: { baseUrl: DEEPSEEK, key: 'second' } };
    expect(endpoints(two, 'b')).toBe('second');
    expect(endpoints({ ...two, c: { baseUrl: 'https://api.example.com', key: 'other' } }, 'c')).toBe('first');
  });

  it('never is another service\'s, and is empty with sharing off', () => {
    expect(endpoints({ a: { baseUrl: 'https://api.example.com', key: 'other' }, b: { baseUrl: `${DEEPSEEK}.example.com`, key: 'lookalike' } }, 'a')).toBe('');
    expect(endpoints({ a: { baseUrl: DEEPSEEK, key: 'mine' } }, 'a', false)).toBe('');
  });

  it('goes to DeepSeek\'s own address only', () => {
    expect([atDeepSeek(''), atDeepSeek(DEEPSEEK), atDeepSeek('https://proxy.example.com')]).toEqual([true, true, false]);
  });
});

function search(secrets: Record<string, string>, cfg: Partial<typeof WEBSEARCH_DEFAULTS> | { provider?: string; deepseekBaseUrl?: string } = {}, chat = 'chat-key-0123456789') {
  const calls: Array<{ url: string; key: string }> = [];
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const headers = init.headers as Record<string, string>;
    calls.push({ url: String(url), key: headers.Authorization ?? headers['X-Subscription-Token'] ?? '' });
    return new Response(JSON.stringify({ results: [], web: { results: [] } }));
  });
  const world = searchWithChatKey(WEBSEARCH, () => chat).create({
    cfg: { ...WEBSEARCH_DEFAULTS, ...cfg },
    secret: (name: string) => secrets[name] ?? '',
    storeSecret: (name: string, value: string) => { secrets[name] = value; },
  } as never);
  const run = async () => { await world.tools()[0]!.handler({ q: 'x' }, {} as never); return calls.splice(0); };
  const state = () => world.webUi!('en').invoke!('setup', 'state', []) as Promise<WebSearchPanelState>;
  return { world, run, state };
}

describe('web search on the chat key', () => {
  it('searches with DeepSeek when the chosen service has no key', async () => {
    const { run, state } = search({});
    expect(await run()).toEqual([{ url: `${DEEPSEEK}/v1/tools/search`, key: 'Bearer chat-key-0123456789' }]);
    // the page still sets up the service chosen there, and shows no key it did not save
    expect(await state()).toMatchObject({ provider: WEBSEARCH_DEFAULTS.provider, keys: { brave: null, deepseek: null } });
  });

  it('keeps to the World\'s own service and key once one is set', async () => {
    const { world, run } = search({});
    await world.webUi!('en').invoke!('setup', 'setKey', ['brave', 'brave-key']);
    expect(await run()).toMatchObject([{ key: 'brave-key' }]);
    expect(await search({ [WEBSEARCH_SECRETS.deepseek]: 'own' }, { provider: 'deepseek' }).run()).toMatchObject([{ key: 'Bearer own' }]);
  });

  it('is unconfigured without a chat key, or at an address that is not DeepSeek\'s', async () => {
    expect(await search({}, {}, '').run()).toEqual([]);
    expect(await search({}, { deepseekBaseUrl: 'https://proxy.example.com' }).run()).toEqual([]);
  });
});
