/**
 * The natural voice end to end inside the World: the pet page's `POST /api/voice` → one call to a stand-in for
 * DeepSeek's text-to-speech on a local port → the audio streamed back; and what stops a charged call from being made.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { createServer, type ServerResponse } from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DESKTOP_PET_DEFAULTS, type DesktopPetConfigSection } from '../src/config.ts';
import { DesktopPetWorld } from '../src/world.ts';
import { petText } from '../src/i18n/index.ts';
import { spokenText } from '../src/speech/deepseek-voice.ts';
import { FakeHost } from './helpers/fake-host.ts';
import { FakePage } from './helpers/page.ts';

const t = petText('zh').naturalVoice;
let cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const fn of cleanup.reverse()) await fn();
  cleanup = [];
});

interface Call { path: string; auth: string | undefined; body: Record<string, unknown>; res: ServerResponse }

/** A text-to-speech service on a local port; `answer` replies to every call. */
async function service(answer: (res: ServerResponse, n: number) => void) {
  const calls: Call[] = [];
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += String(chunk);
    calls.push({ path: req.url ?? '', auth: req.headers.authorization, body: JSON.parse(raw) as Record<string, unknown>, res });
    answer(res, calls.length);
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  cleanup.push(() => new Promise<void>((done) => { server.closeAllConnections(); server.close(() => done()); }));
  return { url: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1/tools`, calls };
}

async function setup(deepseekTools: string, change: (cfg: DesktopPetConfigSection) => void = () => {}, key = 'chat-key') {
  const cfg = structuredClone(DESKTOP_PET_DEFAULTS);
  Object.assign(cfg, { enabled: true, port: 0 });
  cfg.window.enabled = false;
  cfg.asr.enabled = false;
  Object.assign(cfg.speech, { enabled: true, voice: 'stella' });
  change(cfg);
  const dir = mkdtempSync(join(tmpdir(), 'pet-voice-'));
  const world = new DesktopPetWorld({
    cfg, timezone: 'Asia/Shanghai', persist: () => {}, runtimesRoot: () => join(dir, 'rt'), modelsDir: () => join(dir, 'm'),
    deepseekKey: () => key, deepseekTools,
  });
  await world.start(new FakeHost());
  cleanup.push(() => world.stop());
  const origin = world.petUrl.replace(/\/pet$/, '');
  const read = (text: string, signal?: AbortSignal) => fetch(`${origin}/api/voice`, { method: 'POST', body: JSON.stringify({ text }), signal });
  const picked = async () => ((await (await fetch(`${origin}/api/state`)).json()) as { speech: { voice: string | null } }).speech.voice;
  return { world, cfg, origin, read, picked };
}

const AUDIO = Buffer.from(Array.from({ length: 4800 }, (_, i) => i % 251));
const whole = (res: ServerResponse) => { res.writeHead(200, { 'content-type': 'audio/pcm' }); res.write(AUDIO.subarray(0, 1001)); res.end(AUDIO.subarray(1001)); };

describe('the natural voice', () => {
  it('reads a bubble with the chat key and keeps the clip: the same line again makes no second call', async () => {
    const { url, calls } = await service(whole);
    const { read, picked } = await setup(url);
    expect(await picked()).toBe('stella');
    for (let i = 0; i < 2; i++) {
      const res = await read('看这里：https://example.test/a?b=1 。');
      expect(res.status).toBe(200);
      expect(Buffer.from(await res.arrayBuffer()).equals(AUDIO)).toBe(true);
    }
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ path: '/v1/tools/tts', auth: 'Bearer chat-key', body: { voice_id: 'stella', format: 'pcm' } });
    expect(calls[0]!.body.text).not.toContain('example.test');
  });

  it('makes no call while the speech is off, the syllables are picked, there is no key or the app language is not spoken', async () => {
    const { url, calls } = await service(whole);
    const cases: Array<[Parameters<typeof setup>[1], string]> = [
      [(c) => { c.speech.enabled = false; }, 'k'], [(c) => { c.speech.voice = 'syllables'; }, 'k'], [undefined, ''],
    ];
    for (const [change, key] of cases) {
      const { read, picked } = await setup(url, change, key);
      expect(await picked()).toBeNull();
      expect((await read('你好')).status).toBe(502);
    }
    const { read } = await setup(url);
    expect((await read('……')).status).toBe(502);
    expect(calls).toHaveLength(0);
  });

  it('breaks the connection off when the audio breaks off, and does not keep the clip', async () => {
    const { url, calls } = await service((res, n) => {
      if (n > 1) { whole(res); return; }
      res.writeHead(200); res.write(AUDIO.subarray(0, 1000)); setTimeout(() => res.destroy(), 50);
    });
    const { read } = await setup(url);
    await expect((await read('你好')).arrayBuffer()).rejects.toThrow();
    expect((await (await read('你好')).arrayBuffer()).byteLength).toBe(AUDIO.length);
    expect(calls).toHaveLength(2);
  });

  it('leaves a refused key alone, tells the pages to use the syllables and says why on the settings page', async () => {
    const { url, calls } = await service((res) => { res.writeHead(402, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { message: 'Insufficient Balance' } })); });
    const { world, read, picked } = await setup(url);
    expect((await read('你好')).status).toBe(502);
    expect((await read('再见')).status).toBe(502);
    expect(calls).toHaveLength(1);
    expect(await picked()).toBeNull();
    expect(world.petState().voiceProblem).toBe(t.refused('HTTP 402: Insufficient Balance'));
  });

  it('ends the synthesis when the page stops listening', async () => {
    const { url, calls } = await service((res) => { res.writeHead(200); res.write(AUDIO); });
    const { read } = await setup(url);
    const stop = new AbortController();
    const res = await read('你好', stop.signal);
    const closed = new Promise<void>((done) => calls[0]!.res.on('close', done));
    await res.body!.getReader().read();
    stop.abort();
    await closed;
  });

  it('the settings page tries it with a line Coo says on the desktop, from the clip already paid for', async () => {
    const { url, calls } = await service(whole);
    const { world, origin, read } = await setup(url);
    const tryIt = () => world.webUi().invoke!('pet', 'tryVoice', []);
    await expect(tryIt()).rejects.toThrow(t.notShown);
    expect(calls).toHaveLength(0);
    const page = await FakePage.open(origin);
    cleanup.push(() => page.close());
    Object.defineProperty(world, 'onDesktop', { get: () => true });
    await tryIt();
    const say = await page.next((m) => m.t === 'say');
    expect((await read((say.beats as Array<{ text: string }>)[0]!.text)).status).toBe(200);
    expect(calls).toHaveLength(1);
  });

  it('reads no text without a letter or digit, and none too long to send', () => {
    expect(spokenText('…… ♪')).toBe('');
    expect(spokenText('好'.repeat(5000))).toBe('');
    expect(spokenText(' 第 1 个 ')).toBe('第 1 个');
  });
});
