/**
 * Coo's voice synthesized on this computer: breeze-server of Breeze-TTS-2.cpp reads a bubble's text, streamed as 24 kHz
 * 16-bit mono PCM. The person's folder holds the program, a `.gguf` model and, for voices of their own,
 * `voices/<name>.breeze`; without one the voice in `./voices` reads (its author and terms: `voices/CREDITS.md`).
 *
 * The program takes seconds to load and about 3 GB of video memory while it runs, so it starts with `warm()` and ends
 * after IDLE_MS without a line. Until `ready`, the syllables read.
 */
import { fork, type ChildProcess } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { createServer } from 'node:net';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Language } from 'cortico/core/language.ts';
import type { Logger } from 'cortico/core/types.ts';
import { childExecArgv } from 'cortico/extensions/runtime.ts';
import { VoiceClips, VoiceError, spokenText } from './deepseek-voice.ts';

const CHILD_FILE = fileURLToPath(new URL('./local-voice-child.ts', import.meta.url));
/** The voice that comes with the package. */
const OWN_VOICES = fileURLToPath(new URL('./voices/', import.meta.url));
const PROGRAM = process.platform === 'win32' ? 'breeze-server.exe' : 'breeze-server';
/** The app languages the model speaks. */
const SPOKEN = new Set<Language>(['zh', 'zh-Hant', 'en']);
/** How deep in the folder the program and the model are looked for. */
const FIND_DEPTH = 3;
/** How long what was found in the folder holds before it is looked at again. */
const FOUND_MS = 2000;
const START_TIMEOUT_MS = 120_000;
const CALL_TIMEOUT_MS = 60_000;
/** The program reads one text at a time and answers 409 meanwhile; a text given up ends within this. */
const BUSY_MS = 2000;
/** How long the program runs without reading anything. */
export const IDLE_MS = 10 * 60_000;
/** How long a program that failed is left alone. */
export const FAILED_MS = 5 * 60_000;

export interface LocalVoiceSettings { folder: string; voice: string }
export type LocalVoiceProblem = { kind: 'noFolder' | 'language' } | { kind: 'missing'; what: string } | { kind: 'stopped'; message: string };
type Found = { program: string; model: string; voices: string; voice: string } | { missing: string };

/** The first file by name that `match` takes, a folder's own files before those of its subfolders. */
function find(dir: string, match: (name: string) => boolean, depth = FIND_DEPTH): string | null {
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1)); }
  catch { return null; }
  const file = entries.find((e) => (e.isFile() || e.isSymbolicLink()) && match(e.name));
  if (file) return join(dir, file.name);
  if (depth > 0) for (const e of entries) {
    const hit = e.isDirectory() ? find(join(dir, e.name), match, depth - 1) : null;
    if (hit) return hit;
  }
  return null;
}

/** What the program needs of the folder, or the first thing that is not there. */
export function findLocalVoice({ folder, voice }: LocalVoiceSettings): Found {
  const program = find(folder, (n) => n === PROGRAM);
  if (!program) return { missing: PROGRAM };
  const model = find(folder, (n) => /\.gguf$/i.test(n));
  if (!model) return { missing: '.gguf' };
  for (const voices of [join(folder, 'voices'), OWN_VOICES]) {
    const saved = find(voices, (n) => (voice ? n === `${voice}.breeze` : n.endsWith('.breeze')), 0);
    if (saved) return { program, model, voices, voice: basename(saved, '.breeze') };
  }
  return { missing: `voices/${voice}.breeze` };
}

function freePort(): Promise<number> {
  return new Promise((done, fail) => {
    const probe = createServer();
    probe.once('error', fail);
    probe.listen(0, '127.0.0.1', () => { const { port } = probe.address() as { port: number }; probe.close(() => done(port)); });
  });
}

const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

interface Running { child: ChildProcess; url: string; voice: string; ready: boolean }

export interface LocalVoiceOptions {
  log(): Logger | null;
  now?(): number;
}

export class LocalVoice {
  private settings: LocalVoiceSettings | null = null;
  private run: Running | null = null;
  private lastUsed = 0;
  private failure: { message: string; until: number } | null = null;
  private found: { at: number; settings: LocalVoiceSettings; value: Found } | null = null;
  private clips = new VoiceClips();
  /** Set by `stop`: a start still under way ends without a program. */
  private generation = 0;
  private starting: Promise<void> | null = null;
  /** The programs told to end are gone. */
  private ending: Promise<unknown> = Promise.resolve();

  private readonly opts: LocalVoiceOptions;
  constructor(opts: LocalVoiceOptions) { this.opts = opts; }

  private now(): number { return this.opts.now?.() ?? Date.now(); }

  /** The folder and voice to read with, null while the local voice is not wanted; called every time the settings are looked at. */
  configure(settings: LocalVoiceSettings | null): void {
    const was = this.settings;
    if (was?.folder !== settings?.folder || was?.voice !== settings?.voice) {
      this.settings = settings && { ...settings };
      this.found = this.failure = null;
      this.clips = new VoiceClips();
      void this.stop();
    } else if (this.run?.ready && this.now() - this.lastUsed > IDLE_MS) void this.stop();
  }

  /** The program runs and answers. */
  get ready(): boolean { return this.run?.ready === true; }

  /** Why the voice cannot read with these settings, apart from not having been started yet. */
  problem(language: Language, settings: LocalVoiceSettings): LocalVoiceProblem | null {
    if (!SPOKEN.has(language)) return { kind: 'language' };
    if (!settings.folder) return { kind: 'noFolder' };
    const found = this.look(settings);
    if ('missing' in found) return { kind: 'missing', what: found.missing };
    return this.failure && this.now() < this.failure.until ? { kind: 'stopped', message: this.failure.message } : null;
  }

  private look(settings: LocalVoiceSettings): Found {
    const now = this.now(), { found } = this;
    if (found && now - found.at <= FOUND_MS && found.settings.folder === settings.folder && found.settings.voice === settings.voice) return found.value;
    const value = findLocalVoice(settings);
    this.found = { at: now, settings: { ...settings }, value };
    return value;
  }

  /** The person asked for another try. */
  forgetFailure(): void { this.failure = this.found = null; }

  /** A line may come soon: the program starts, or is kept for another IDLE_MS. */
  warm(): void {
    this.lastUsed = this.now();
    void this.start().catch(() => {});
  }

  /** Resolves once the program answers; throws a VoiceError when it does not start. `signal` ends the wait only. */
  async start(signal?: AbortSignal): Promise<void> {
    this.lastUsed = this.now();
    if (this.ready) return;
    if (!this.starting) {
      const launch = this.launch().finally(() => { if (this.starting === launch) this.starting = null; });
      this.starting = launch;
    }
    if (!signal) return this.starting;
    let gaveUp = () => {};
    try {
      await Promise.race([this.starting, new Promise<never>((_, fail) => {
        gaveUp = () => fail(new VoiceError('failed', 'timeout'));
        signal.addEventListener('abort', gaveUp, { once: true });
      })]);
    } finally { signal.removeEventListener('abort', gaveUp); }
  }

  private async launch(): Promise<void> {
    const generation = this.generation, { settings } = this;
    if (!settings?.folder) throw new VoiceError('failed', 'no folder');
    if (this.failure && this.now() < this.failure.until) throw new VoiceError('failed', this.failure.message);
    const found = this.look(settings);
    if ('missing' in found) throw new VoiceError('failed', found.missing);
    const port = await freePort();
    if (generation !== this.generation) throw new VoiceError('failed', 'stopped');
    // the text encoder on the CPU: about 1 GB less video memory for a fraction of a second more before a line
    const child = fork(CHILD_FILE, [found.program, found.model, '--host', '127.0.0.1', '--port', String(port), '--ws-port', '-1', '--voices-dir', found.voices, '--te-cpu'],
      { execArgv: childExecArgv(), stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
    let last = '';
    const read = (d: Buffer) => { last = d.toString().split(/[\r\n]+/).map((l) => l.trim()).filter(Boolean).pop() ?? last; };
    child.stdout!.on('data', read);
    child.stderr!.on('data', read);
    const run: Running = { child, url: `http://127.0.0.1:${port}`, voice: found.voice, ready: false };
    this.run = run;
    const fail = (message: string) => {
      if (this.run !== run) return;
      this.run = null;
      this.failure = { message, until: this.now() + FAILED_MS };
      this.opts.log()?.warn(`织梦机停止了:${message}`);
    };
    child.on('error', (err) => fail(err.message));
    child.on('exit', (code) => fail(last ? last.slice(0, 200) : `exit code ${code}`));
    const until = Date.now() + START_TIMEOUT_MS;
    while (this.run === run) {
      try { if ((await fetch(`${run.url}/health`, { signal: AbortSignal.timeout(2000) })).ok) break; } catch { /* still loading */ }
      if (Date.now() > until) { fail('timeout'); void endChild(child); }
      await wait(200);
    }
    if (this.run !== run) throw new VoiceError('failed', this.failure?.message ?? 'stopped');
    run.ready = true;
    this.lastUsed = this.now();
  }

  /** The audio of `text`, once the program accepted it; throws a VoiceError when it does not run or refuses. */
  async open(text: string, signal: AbortSignal): Promise<AsyncIterable<Buffer>> {
    const said = spokenText(text);
    if (!said) throw new VoiceError('nothingToSay');
    this.lastUsed = this.now();
    const { run, clips } = this;
    if (!run?.ready) throw new VoiceError('failed', 'not started');
    const kept = clips.get(said);
    if (kept) return kept;
    const body = new URLSearchParams({ text: said, voice_id: run.voice, cfg_scale: '1' });
    const both = AbortSignal.any([signal, AbortSignal.timeout(CALL_TIMEOUT_MS)]);
    let res: Response;
    try {
      const until = Date.now() + BUSY_MS;
      for (;;) {
        res = await fetch(`${run.url}/v1/audio/speech`, { method: 'POST', body, signal: both });
        if (res.status !== 409 || Date.now() > until) break;
        await res.body?.cancel();
        await wait(100);
      }
    } catch (err) {
      throw new VoiceError('failed', err instanceof Error ? err.message : String(err));
    }
    if (!res.ok || !res.body) throw new VoiceError('failed', `HTTP ${res.status}: ${(await res.text().catch(() => '')).slice(0, 200)}`);
    return clips.passOn(said, res.body as unknown as AsyncIterable<Uint8Array>);
  }

  /** Ends the program and resolves once it, and any ended before, is gone. */
  async stop(): Promise<void> {
    this.generation++;
    const { run } = this;
    this.run = this.starting = null;
    if (run) this.ending = Promise.all([this.ending, endChild(run.child)]);
    await this.ending;
  }
}

async function endChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const gone = new Promise<void>((r) => child.once('exit', () => r()));
  if (child.connected) child.disconnect();
  await Promise.race([gone, wait(3000)]);
  if (child.exitCode === null && child.signalCode === null) child.kill();
}
