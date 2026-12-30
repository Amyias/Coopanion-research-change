/**
 * The local voice end to end inside the World with a real program: node under breeze-server's name, whose "model" is a
 * script that answers as breeze-server does. The page's `POST /api/voice` → that program → the audio streamed back.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DESKTOP_PET_DEFAULTS, type DesktopPetConfigSection } from '../src/config.ts';
import { DesktopPetWorld, type DesktopPetWorldOptions } from '../src/world.ts';
import { petText } from '../src/i18n/index.ts';
import { IDLE_MS, LocalVoice, findLocalVoice } from '../src/speech/local-voice.ts';
import { FakeHost } from './helpers/fake-host.ts';
import { FakePage } from './helpers/page.ts';

const t = petText('zh').naturalVoice;
const AUDIO_BYTES = 4801 * 2;
let cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const fn of cleanup.reverse()) await fn();
  cleanup = [];
});

/** Says it is ready as breeze-server does, writes each request down, and answers 409 to the first of a text with 忙. */
const SERVER = `
const http = require('node:http'), fs = require('node:fs'), path = require('node:path');
const arg = (n) => process.argv[process.argv.indexOf(n) + 1], here = path.dirname(process.argv[1]);
fs.appendFileSync(path.join(here, 'pids'), process.pid + '\\n');
let busy = true;
http.createServer((req, res) => {
  if (req.url === '/health') { res.end('{"status":"ok"}'); return; }
  let raw = '';
  req.on('data', (d) => { raw += d; });
  req.on('end', () => {
    const f = new URLSearchParams(raw);
    fs.appendFileSync(path.join(here, 'calls'), JSON.stringify({ path: req.url, ...Object.fromEntries(f) }) + '\\n');
    if (f.get('text').includes('忙') && busy) { busy = false; res.writeHead(409).end('{"error":"busy"}'); return; }
    if (f.get('text').includes('退出')) process.exit(3);
    res.writeHead(200, { 'content-type': 'audio/pcm' });
    res.write(Buffer.alloc(1001, 7)); res.end(Buffer.alloc(${AUDIO_BYTES} - 1001, 7));
  });
}).listen(Number(arg('--port')), arg('--host'));
`;

function folder(server = SERVER, voices = ['b', 'a']): string {
  const dir = mkdtempSync(join(tmpdir(), 'pet-local-voice-'));
  const app = join(dir, 'app', 'v1'), program = join(app, process.platform === 'win32' ? 'breeze-server.exe' : 'breeze-server');
  mkdirSync(app, { recursive: true });
  mkdirSync(join(dir, 'model'));
  mkdirSync(join(dir, 'voices'));
  if (process.platform === 'win32') { try { linkSync(process.execPath, program); } catch { copyFileSync(process.execPath, program); } }
  else symlinkSync(process.execPath, program);
  writeFileSync(join(dir, 'model', 'm.gguf'), server);
  for (const v of voices) writeFileSync(join(dir, 'voices', `${v}.breeze`), '');
  cleanup.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  return dir;
}
const lines = (dir: string, name: string) => (existsSync(join(dir, 'model', name)) ? readFileSync(join(dir, 'model', name), 'utf8').trim().split('\n') : []);
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
async function until(ok: () => boolean | Promise<boolean>): Promise<void> {
  for (let i = 0; i < 200; i++) { if (await ok()) return; await new Promise((r) => setTimeout(r, 50)); }
  throw new Error('never happened');
}

async function setup(localFolder: string, change: (cfg: DesktopPetConfigSection) => void = () => {}, opts: Partial<DesktopPetWorldOptions> = {}) {
  const cfg = structuredClone(DESKTOP_PET_DEFAULTS);
  Object.assign(cfg, { enabled: true, port: 0 });
  cfg.window.enabled = false;
  cfg.asr.enabled = false;
  Object.assign(cfg.speech, { enabled: true, voice: 'local', localFolder });
  change(cfg);
  const dir = mkdtempSync(join(tmpdir(), 'pet-voice-'));
  const world = new DesktopPetWorld({
    cfg, timezone: 'Asia/Shanghai', persist: () => {}, runtimesRoot: () => join(dir, 'rt'), modelsDir: () => join(dir, 'm'), ...opts,
  });
  Object.defineProperty(world, 'onDesktop', { get: () => true });
  await world.start(new FakeHost());
  cleanup.push(() => world.stop());
  const origin = world.petUrl.replace(/\/pet$/, '');
  const read = (text: string) => fetch(`${origin}/api/voice`, { method: 'POST', body: JSON.stringify({ text }) });
  const speech = async () => ((await (await fetch(`${origin}/api/state`)).json()) as { speech: { voice: string | null; starting: boolean } }).speech;
  const picked = async () => (await speech()).voice;
  const page = await FakePage.open(origin);
  cleanup.push(() => page.close());
  /** The person writes to Coo, and the program answers. */
  const start = async () => {
    page.send({ t: 'text', text: '在吗' });
    await until(async () => (await picked()) === 'local');
  };
  return { world, cfg, read, speech, picked, page, start };
}

describe('the local voice', () => {
  it('starts when the person writes, writes without a sound until it answers, and ends with the World', async () => {
    const dir = folder();
    const { world, read, speech, start } = await setup(dir);
    expect(await speech()).toMatchObject({ voice: null, starting: true });
    expect(world.petState().voiceProblem).toBeNull();
    expect((await read('你好')).status).toBe(502);
    expect(lines(dir, 'pids')).toHaveLength(0);
    await start();
    for (let i = 0; i < 2; i++) expect((await (await read('你好')).arrayBuffer()).byteLength).toBe(AUDIO_BYTES);
    // the same line again comes from the clip kept
    expect(lines(dir, 'calls').map((l) => JSON.parse(l))).toEqual([expect.objectContaining({ path: '/v1/audio/speech', text: '你好', voice_id: 'a' })]);
    const pid = Number(lines(dir, 'pids')[0]);
    expect(alive(pid)).toBe(true);
    await world.stop();
    await until(() => !alive(pid));
  });

  it('starts at once when it is picked, and says so until it answers', async () => {
    const dir = folder();
    const { world, cfg, speech, picked } = await setup(dir, (c) => { c.speech.voice = 'syllables'; });
    await new Promise((r) => setTimeout(r, 300));
    expect(await speech()).toMatchObject({ voice: null, starting: false });
    cfg.speech.voice = 'local';
    await until(() => world.petState().voiceStarting === true);
    await until(async () => (await picked()) === 'local');
    expect(world.petState()).toMatchObject({ voiceStarting: false, voiceProblem: null });
    expect(await speech()).toMatchObject({ starting: false });
    expect(lines(dir, 'pids')).toHaveLength(1);
  });

  it('asks again while the program is still busy with a text given up', async () => {
    const dir = folder();
    const { read, start } = await setup(dir);
    await start();
    expect((await read('正忙')).status).toBe(200);
    expect(lines(dir, 'calls').filter((l) => l.includes('正忙'))).toHaveLength(2);
  });

  it('reads with the voice picked, and ends when the speech is switched off', async () => {
    const dir = folder();
    const { cfg, read, start, picked } = await setup(dir, (c) => { c.speech.localVoice = 'b'; });
    await start();
    expect((await read('你好')).status).toBe(200);
    expect(JSON.parse(lines(dir, 'calls')[0]!)).toMatchObject({ voice_id: 'b', text: '你好' });
    cfg.speech.enabled = false;
    await until(() => !alive(Number(lines(dir, 'pids')[0])));
    expect(await picked()).toBeNull();
  });

  it('says what is missing, and why a program that ended is left alone until another voice is picked', async () => {
    const empty = mkdtempSync(join(tmpdir(), 'pet-local-voice-'));
    const a = await setup(empty);
    expect(a.world.petState().voiceProblem).toMatch(t.local.missing('breeze-server').slice(0, 8));
    a.cfg.speech.localFolder = '';
    expect(a.world.petState().voiceProblem).toBe(t.local.noFolder);
    expect(findLocalVoice({ folder: folder(SERVER, []), voice: 'x' })).toEqual({ missing: 'voices/x.breeze' });

    const dir = folder();
    const { world, cfg, read, picked, page, start } = await setup(dir);
    await start();
    expect((await read('退出')).status).toBe(502);
    await until(async () => (await picked()) === null);
    expect(world.petState().voiceProblem).toBe(t.local.stopped('exit code 3'));
    page.send({ t: 'text', text: '在吗' });
    await new Promise((r) => setTimeout(r, 300));
    expect(lines(dir, 'pids')).toHaveLength(1);
    cfg.speech.localVoice = 'b';
    await start();
    expect(lines(dir, 'pids')).toHaveLength(2);
    expect(world.petState().voiceProblem).toBeNull();
  });

  it('reads with the voice that comes with the package when the folder has none of its own', async () => {
    const dir = folder(SERVER, []);
    const { read, start } = await setup(dir);
    await start();
    await read('你好');
    expect(JSON.parse(lines(dir, 'calls')[0]!)).toMatchObject({ voice_id: 'daily' });
    const found = findLocalVoice({ folder: dir, voice: 'daily' });
    expect('voices' in found && existsSync(join(found.voices, 'CREDITS.md'))).toBe(true);
  });

  it('reads with the downloaded program and model while no folder is set', async () => {
    const root = mkdtempSync(join(tmpdir(), 'pet-loom-')), own = folder(SERVER, []);
    renameSync(own, join(root, 'dream-loom'));
    cleanup.push(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
    const file = { name: 'model/m.gguf', bytes: Buffer.byteLength(SERVER), sha256: '', sources: [] };
    const loom = { version: '1', program: { [`${process.platform}-${process.arch}`]: file }, model: file };
    const { world, read, start } = await setup('', () => {}, { modelsDir: () => root, loom });
    expect(world.petState()).toMatchObject({ voiceProblem: t.local.noFolder, loom: { phase: 'absent', supported: true } });
    mkdirSync(join(root, 'dream-loom', 'breeze-tts-2-cpp-1'));
    expect(world.petState()).toMatchObject({ voiceProblem: null, loom: { phase: 'ready' } });
    await start();
    await read('你好');
    expect(JSON.parse(lines(join(root, 'dream-loom'), 'calls')[0]!)).toMatchObject({ voice_id: 'daily' });
    expect(await world.webUi().invoke!('pet', 'loomLicense', [])).toContain('NON-COMMERCIAL');
  });

  it('ends after IDLE_MS without a line', async () => {
    const settings = { folder: folder(), voice: '' };
    let now = 0;
    const voice = new LocalVoice({ log: () => null, now: () => now });
    cleanup.push(() => voice.stop());
    voice.configure(settings);
    await voice.start();
    now = IDLE_MS;
    voice.configure(settings);
    expect(voice.ready).toBe(true);
    now++;
    voice.configure(settings);
    expect(voice.ready).toBe(false);
  });
});
