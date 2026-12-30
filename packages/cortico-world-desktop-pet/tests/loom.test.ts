/**
 * The download of the local voice's program and model against a local file server that answers ranges: both checked and
 * laid out where the voice finds them, going on after a break, a wrong file refused. Nothing reaches the network.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { petText } from '../src/i18n/index.ts';
import { LOOM, LoomSlot, type LoomSpec } from '../src/runtime/loom.ts';
import { findLocalVoice } from '../src/speech/local-voice.ts';

const PROGRAM = process.platform === 'win32' ? 'breeze-server.exe' : 'breeze-server';
const MODEL = Buffer.alloc(400_000, 'model');
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
const temp = () => mkdtempSync(join(tmpdir(), 'pet-loom-'));
let cleanup: Array<() => void> = [];
afterEach(() => { for (const fn of cleanup) fn(); cleanup = []; });

const ARCHIVE = (() => {
  const dir = temp(), out = join(temp(), 'p.tar.gz');
  mkdirSync(join(dir, 'v'));
  writeFileSync(join(dir, 'v', PROGRAM), 'the program');
  const tar = process.platform === 'win32' ? join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe') : 'tar';
  const r = spawnSync(tar, ['-czf', out, '-C', dir, '.'], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(r.stderr);
  return readFileSync(out);
})();

/** Serves files by name, from the byte asked for; `cut` ends the first answer for that name after so many bytes, `hang` never ends it. */
async function serve(files: Record<string, Buffer>, opts: { cut?: Record<string, number>; hang?: boolean } = {}) {
  const hits: string[] = [], cut = { ...opts.cut };
  const server = createServer((req, res) => {
    const name = req.url!.split('/').pop()!, from = Number(/bytes=(\d+)-/.exec(req.headers.range ?? '')?.[1] ?? 0), body = files[name];
    hits.push(`${name}@${from}`);
    if (!body) { res.writeHead(404).end(); return; }
    const rest = body.subarray(from);
    res.writeHead(from ? 206 : 200, { 'content-length': rest.length, ...(from ? { 'content-range': `bytes ${from}-${body.length - 1}/${body.length}` } : {}) });
    const stop = cut[name];
    if (stop === undefined) { res.end(rest); return; }
    delete cut[name];
    res.write(rest.subarray(0, stop), () => { if (!opts.hang) setTimeout(() => res.destroy(), 50); });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  cleanup.push(() => { server.closeAllConnections(); server.close(); });
  return { url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, hits };
}

function spec(...urls: string[]): LoomSpec {
  const file = (name: string, body: Buffer) => ({ name, bytes: body.length, sha256: sha(body), sources: urls.map((u) => `${u}/${name}`) });
  return { version: '1', program: { here: file('p.tar.gz', ARCHIVE) }, model: file('m.gguf', MODEL) };
}
const slot = (s: LoomSpec, root = temp()) => {
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  return new LoomSlot(() => root, () => petText('zh').store, undefined, s, 'here');
};

describe('the local voice download', () => {
  it('is pinned, and takes the model from ModelScope first', () => {
    expect(new URL(LOOM.model.sources[0]!).host).toBe('modelscope.cn');
    for (const f of [LOOM.model, ...Object.values(LOOM.program)]) expect(f.sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it('leaves a folder the voice reads with, the licence and its notice beside the model', async () => {
    const { url } = await serve({ 'p.tar.gz': ARCHIVE, 'm.gguf': MODEL });
    const loom = slot(spec(url));
    expect(loom.state()).toMatchObject({ phase: 'absent', done: 0, total: ARCHIVE.length + MODEL.length });
    await loom.install();
    expect(loom.state()).toMatchObject({ phase: 'ready', detail: null });
    expect(findLocalVoice({ folder: loom.dir, voice: '' })).toMatchObject({ model: join(loom.dir, 'm.gguf'), voice: 'daily' });
    expect(readdirSync(loom.dir).sort()).toEqual(['LICENSE.txt', 'NOTICE.txt', 'breeze-tts-2-cpp-1', 'm.gguf']);
    expect(readFileSync(join(loom.dir, 'LICENSE.txt'), 'utf8')).toBe(loom.license);
    expect(loom.license).toContain('BREEZEBLUE RESEARCH AND NON-COMMERCIAL LICENSE AGREEMENT');
  });

  it('goes on after a broken connection, from the next source', async () => {
    const a = await serve({ 'p.tar.gz': ARCHIVE, 'm.gguf': MODEL }, { cut: { 'm.gguf': 150_000 } });
    const b = await serve({ 'm.gguf': MODEL });
    const loom = slot(spec(a.url, b.url));
    await loom.install();
    expect(loom.ready).toBe(true);
    expect(b.hits).toHaveLength(1);
    expect(Number(b.hits[0]!.split('@')[1])).toBeGreaterThan(0);
  });

  it('keeps what is here when stopped, and goes on from there', async () => {
    const root = temp(), files = { 'p.tar.gz': ARCHIVE, 'm.gguf': MODEL };
    const a = await serve(files, { cut: { 'm.gguf': 150_000 }, hang: true });
    const loom = slot(spec(a.url), root);
    void loom.install();
    for (let i = 0; i < 200 && loom.state().done < ARCHIVE.length + 100_000; i++) await new Promise((r) => setTimeout(r, 25));
    expect(loom.state().phase).toBe('working');
    await loom.cancel();
    const { phase, done } = loom.state();
    expect(phase).toBe('absent');
    expect(done).toBeGreaterThan(ARCHIVE.length);
    // another run of the app
    const again = slot(spec(a.url), root);
    expect(again.state().done).toBe(done);
    const work = again.install();
    expect(again.state()).toMatchObject({ phase: 'working', done });
    await work;
    expect(again.ready).toBe(true);
    expect(a.hits.filter((h) => h.startsWith('p.'))).toEqual(['p.tar.gz@0']);
    expect(a.hits.at(-1)).toBe(`m.gguf@${done - ARCHIVE.length}`);
  });

  it('counts the part of the model already here while the program downloads', async () => {
    const { url } = await serve({ 'p.tar.gz': ARCHIVE, 'm.gguf': MODEL }, { cut: { 'p.tar.gz': 10 }, hang: true });
    const loom = slot(spec(url));
    mkdirSync(loom.dir, { recursive: true });
    writeFileSync(join(loom.dir, 'm.gguf.partial'), MODEL.subarray(0, 300_000));
    void loom.install();
    for (let i = 0; i < 200 && loom.state().done <= 300_000; i++) await new Promise((r) => setTimeout(r, 25));
    expect(loom.state()).toMatchObject({ phase: 'working', done: 300_010 });
    await loom.cancel();
  });

  it('refuses a file that is not the pinned one and says so', async () => {
    const { url } = await serve({ 'p.tar.gz': ARCHIVE, 'm.gguf': Buffer.alloc(MODEL.length, 'other') });
    const loom = slot(spec(url));
    await loom.install();
    expect(loom.state()).toMatchObject({ phase: 'error', detail: expect.stringContaining('校验不符') });
    expect(existsSync(join(loom.dir, 'm.gguf'))).toBe(false);
    expect(existsSync(join(loom.dir, 'm.gguf.partial'))).toBe(false);
  });
});
