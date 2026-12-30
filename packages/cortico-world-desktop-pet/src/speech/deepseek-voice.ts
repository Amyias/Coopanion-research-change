/**
 * Coo's natural voice: DeepSeek's text-to-speech reads a bubble's text, 24 kHz 16-bit mono PCM passed on as it is
 * synthesized. Every call is charged, so the last few clips are kept and a refused key is not tried again for a while.
 */
import { DEEPSEEK_TOOLS, isKeyRefusal, refusalText } from '../deepseek.ts';
import type { Language } from 'cortico/core/language.ts';

export const NATURAL_VOICES = ['stella'] as const;
export type NaturalVoice = typeof NATURAL_VOICES[number];
/** The app languages the voices speak. */
const SPOKEN = new Set<Language>(['zh', 'zh-Hant', 'en', 'ja', 'ko']);
export const speaksLanguage = (language: Language): boolean => SPOKEN.has(language);

/** The longest text sent; the API takes 10,000 billed characters, a Han character counting two. */
const TEXT_MAX = 4000;
const CLIPS_KEPT = 8;
const CALL_TIMEOUT_MS = 60_000;
/** How long a refused key is left alone, unless another one is saved. */
export const REFUSED_MS = 5 * 60_000;

export type VoiceProblem = 'nothingToSay' | 'noKey' | 'refused' | 'failed';
export class VoiceError extends Error {
  readonly problem: VoiceProblem;
  constructor(problem: VoiceProblem, message: string = problem) {
    super(message);
    this.problem = problem;
  }
}

/** What is read out of a bubble's text: addresses are left out, and a text without a letter or digit is not read. */
export function spokenText(text: string): string {
  const said = text.replace(/https?:\/\/[^\s<>"'，。！？；、）】」]+/g, ' ').trim();
  return /[\p{L}\p{N}]/u.test(said) && said.length <= TEXT_MAX ? said : '';
}

/** The last clips that came whole, so a line read again is not synthesized again. */
export class VoiceClips {
  private readonly clips = new Map<string, Buffer>();

  get(id: string): AsyncIterable<Buffer> | null {
    const kept = this.clips.get(id);
    if (!kept) return null;
    this.clips.delete(id);
    this.clips.set(id, kept);
    return (async function* () { yield kept; })();
  }

  /** `body` as it comes; throws when it breaks off or is empty, and keeps only what came whole. */
  async* passOn(id: string, body: AsyncIterable<Uint8Array>): AsyncGenerator<Buffer> {
    const parts: Buffer[] = [];
    for await (const chunk of body) {
      const part = Buffer.from(chunk);
      parts.push(part);
      yield part;
    }
    if (!parts.length) throw new VoiceError('failed', 'no audio');
    this.clips.set(id, Buffer.concat(parts));
    while (this.clips.size > CLIPS_KEPT) this.clips.delete(this.clips.keys().next().value!);
  }
}

export interface DeepSeekVoiceOptions {
  /** The key, read at each use; empty when there is none. */
  key(): string;
  baseUrl?: string;
  now?(): number;
}

export class DeepSeekVoice {
  private readonly clips = new VoiceClips();
  private refusal: { key: string; until: number; message: string } | null = null;

  private readonly opts: DeepSeekVoiceOptions;
  constructor(opts: DeepSeekVoiceOptions) { this.opts = opts; }

  private now(): number { return this.opts.now?.() ?? Date.now(); }

  /** What the API said when it refused the key now in force, while that key is left alone. */
  refused(key = this.opts.key()): string | null {
    const r = this.refusal;
    return r && r.key === key && this.now() < r.until ? r.message : null;
  }

  /** The person asked for another try: a refused key is tried again. */
  forgetRefusal(): void { this.refusal = null; }

  /**
   * The audio of `text`, once the API accepted it; throws a VoiceError when it did not. The stream throws when the
   * API breaks off, and only a clip that came whole is kept.
   */
  async open(voice: NaturalVoice, text: string, signal: AbortSignal): Promise<AsyncIterable<Buffer>> {
    const said = spokenText(text);
    if (!said) throw new VoiceError('nothingToSay');
    const id = `${voice}\n${said}`;
    const kept = this.clips.get(id);
    if (kept) return kept;
    const key = this.opts.key();
    if (!key) throw new VoiceError('noKey');
    const refused = this.refused(key);
    if (refused) throw new VoiceError('refused', refused);
    let res: Response;
    try {
      res = await fetch(`${this.opts.baseUrl ?? DEEPSEEK_TOOLS}/tts`, {
        method: 'POST',
        headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
        body: JSON.stringify({ text: said, voice_id: voice, format: 'pcm' }),
        signal: AbortSignal.any([signal, AbortSignal.timeout(CALL_TIMEOUT_MS)]),
      });
    } catch (err) {
      throw new VoiceError('failed', err instanceof Error ? err.message : String(err));
    }
    if (!res.ok || !res.body) {
      const message = await refusalText(res);
      if (!isKeyRefusal(res.status)) throw new VoiceError('failed', message);
      this.refusal = { key, until: this.now() + REFUSED_MS, message };
      throw new VoiceError('refused', message);
    }
    return this.clips.passOn(id, res.body as unknown as AsyncIterable<Uint8Array>);
  }
}

/** Seconds the voice takes for a character, as charSeconds in web/voice.js. */
const PAUSES: Record<string, number> = {
  ',': .25, '，': .25, '、': .2, ';': .3, '；': .3, ':': .3, '：': .3,
  '.': .45, '。': .45, '!': .45, '！': .45, '?': .45, '？': .45, '…': .2,
};
export function voiceCharSeconds(ch: string): number {
  return PAUSES[ch] ?? (/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(ch) ? .2 : /\p{N}/u.test(ch) ? .25 : /\p{L}/u.test(ch) ? .065 : .01);
}
