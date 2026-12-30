/**
 * What the local voice (`src/speech/local-voice.ts`) reads with, downloaded once the person agreed to the terms in the
 * settings page: breeze-server of Breeze-TTS-2.cpp from its author's release, and the Breeze TTS 2 model as its author
 * converted it. Both are pinned by SHA-256 and land in one folder, `<modelsDir>/dream-loom/`, with the model's licence.
 *
 * A download given up or broken off stays as `.partial` and goes on from there the next time, from either source: the
 * files are the same.
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { statfs } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { PetText } from '../i18n/index.ts';
import { downloadFile } from './download.ts';
import { extract, sha256File, type ArtifactState } from './store.ts';

const LICENSE_FILE = fileURLToPath(new URL('./licenses/breeze-tts-2-LICENSE.txt', import.meta.url));
/** The words the licence asks for beside the model (sections 4(c) and 4(d)). */
const NOTICE = `Breeze TTS 2 is licensed under the BreezeBlue Research and Non-Commercial License Agreement. Copyright (c) 2026 RESONIA, INC. All Rights Reserved.

The .gguf file is a quantization by HoppouAI (https://huggingface.co/HoppouAI/Breeze-TTS-2.cpp).
Derived from Breeze TTS 2 by BreezeBlue and licensed for research and non-commercial use only.
`;

export interface LoomFile { name: string; bytes: number; sha256: string; sources: readonly string[] }
export interface LoomSpec {
  /** The program's archive by platform, and the version its folder is named after. */
  version: string;
  program: Record<string, LoomFile>;
  model: LoomFile;
}

const release = (name: string, bytes: number, sha256: string): LoomFile =>
  ({ name, bytes, sha256, sources: [`https://github.com/HoppouAI/Breeze-TTS-2.cpp/releases/download/v0.1.7/${name}`] });

export const LOOM: LoomSpec = {
  version: '0.1.7',
  program: {
    'win32-x64': release('breeze-tts-2-v0.1.7-windows-x64-vulkan.zip', 72_930_161, '63fb117e5c6b04e33ac513d6ca80c621d01bdbdebcf7a8486f872d181ae3c88f'),
    'linux-x64': release('breeze-tts-2-v0.1.7-linux-x64-vulkan.tar.gz', 72_505_162, 'fafde710eee91909a09ab90a36c0d31c86a7742a088258e5c49d50e1d849f376'),
  },
  model: {
    name: 'breeze-tts-2-q8_0.gguf', bytes: 3_568_844_480, sha256: 'a02bcc4b69b0601032727f8040c4942149b1b73aa0f69022fe5aaa6a8f0ef879',
    // ModelScope answers from mainland China
    sources: [
      'https://modelscope.cn/models/tardigrade4ai/Breeze-TTS-2.cpp/resolve/master/breeze-tts-2-q8_0.gguf',
      'https://huggingface.co/HoppouAI/Breeze-TTS-2.cpp/resolve/e4fae6493ffb8bbeacc402d1b36f18dfa18fc8d5/breeze-tts-2-q8_0.gguf',
    ],
  },
};
/** Room the unpacked program needs beside the two files. */
const UNPACKED_BYTES = 300_000_000;

export class LoomSlot {
  private work: Promise<void> | null = null;
  private stopper: AbortController | null = null;
  private now: Pick<ArtifactState, 'done' | 'detail'> = { done: 0, detail: null };
  private failure: string | null = null;

  constructor(
    private readonly root: () => string,
    private readonly text: () => PetText['store'],
    private readonly fetchImpl?: typeof fetch,
    private readonly spec: LoomSpec = LOOM,
    private readonly platform = `${process.platform}-${process.arch}`,
  ) {}

  /** The folder the voice reads with once `ready`. */
  get dir(): string { return join(this.root(), 'dream-loom'); }
  get supported(): boolean { return this.platform in this.spec.program; }
  get bytes(): number { return this.spec.model.bytes + (this.spec.program[this.platform]?.bytes ?? 0); }
  get license(): string { return readFileSync(LICENSE_FILE, 'utf8'); }

  private get programDir(): string { return join(this.dir, `breeze-tts-2-cpp-${this.spec.version}`); }
  private path(f: LoomFile): string { return join(this.dir, f.name); }
  private has(f: LoomFile): boolean { return sizeOf(this.path(f)) === f.bytes; }
  get ready(): boolean { return !this.work && existsSync(this.programDir) && this.has(this.spec.model); }

  state(): ArtifactState {
    const of = (phase: ArtifactState['phase'], done: number, detail: string | null): ArtifactState => ({ phase, path: this.dir, done, total: this.bytes, detail });
    if (this.work) return of('working', this.now.done, this.now.detail);
    if (this.ready) return of('ready', this.bytes, null);
    return of(this.failure === null ? 'absent' : 'error', this.held(), this.failure);
  }

  /** The bytes already here, whole files and partial ones. */
  private held(): number {
    const program = this.spec.program[this.platform];
    const model = this.has(this.spec.model) ? this.spec.model.bytes : sizeOf(`${this.path(this.spec.model)}.partial`);
    return model + (!program ? 0 : existsSync(this.programDir) ? program.bytes : sizeOf(`${this.path(program)}.partial`));
  }

  install(): Promise<void> {
    if (this.work) return this.work;
    if (this.ready) return Promise.resolve();
    const stopper = this.stopper = new AbortController();
    this.failure = null;
    this.now = { done: this.held(), detail: null };
    this.work = this.fetchAll(stopper.signal)
      .catch((err: Error) => { if (!stopper.signal.aborted) this.failure = err.message; })
      .finally(() => { this.work = this.stopper = null; });
    return this.work;
  }

  /** Gives the download up; what is here stays for the next time. */
  async cancel(): Promise<void> {
    this.stopper?.abort();
    await this.work;
  }

  private async fetchAll(signal: AbortSignal): Promise<void> {
    const program = this.spec.program[this.platform], { model } = this.spec;
    if (!program) throw new Error(this.text().noBuild(this.platform));
    mkdirSync(this.dir, { recursive: true });
    const disk = await statfs(this.dir).catch(() => null), needed = this.bytes - this.held() + UNPACKED_BYTES;
    if (disk && disk.bavail * disk.bsize < needed) throw new Error(this.text().noSpace((needed / 1e9).toFixed(1)));
    // the terms are here before the model is
    copyFileSync(LICENSE_FILE, join(this.dir, 'LICENSE.txt'));
    writeFileSync(join(this.dir, 'NOTICE.txt'), NOTICE);
    if (!existsSync(this.programDir)) {
      const archive = await this.fetchFile(program, signal), unpacked = `${this.programDir}.partial`;
      this.now.detail = this.text().unpacking;
      rmSync(unpacked, { recursive: true, force: true });
      await extract(archive, unpacked, this.text());
      signal.throwIfAborted();
      renameSync(unpacked, this.programDir);
      rmSync(archive, { force: true });
    }
    if (!this.has(model)) renameSync(await this.fetchFile(model, signal), this.path(model));
  }

  /** Downloads and checks one file; resolves with where it lies, still named `.partial`. */
  private async fetchFile(f: LoomFile, signal: AbortSignal): Promise<string> {
    const partial = `${this.path(f)}.partial`;
    if (sizeOf(partial) > f.bytes) rmSync(partial, { force: true });
    /** What is here of the other file. */
    const others = this.held() - sizeOf(partial);
    let errors: string[] = [], held: number;
    // around the sources as long as a round brings the file further
    do {
      held = sizeOf(partial);
      errors = [];
      for (const url of f.sources) {
        const { host } = new URL(url);
        try {
          if (sizeOf(partial) !== f.bytes) {
            this.now = { done: others + sizeOf(partial), detail: this.text().downloadingFrom(f.name, host) };
            await downloadFile(url, partial, { fetchImpl: this.fetchImpl, signal, resume: true, onProgress: (done) => { this.now.done = others + done; } });
          }
          this.now = { done: others + f.bytes, detail: this.text().verifying(f.name) };
          const sum = await sha256File(partial);
          signal.throwIfAborted();
          if (sum === f.sha256) return partial;
          rmSync(partial, { force: true });
          throw new Error(this.text().mismatch(sum.slice(0, 12)));
        } catch (err) {
          signal.throwIfAborted();
          errors.push(`${host}: ${(err as Error).message}`);
        }
      }
    } while (sizeOf(partial) > held);
    throw new Error(this.text().failed(f.name, errors.join('; ')));
  }
}

function sizeOf(path: string): number {
  return statSync(path, { throwIfNoEntry: false })?.size ?? 0;
}
