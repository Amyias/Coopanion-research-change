import { describe, expect, it } from 'vitest';
import { voiceCharSeconds } from '../packages/cortico-world-desktop-pet/src/speech/deepseek-voice.ts';
import { createSpeech } from '../packages/cortico-world-desktop-pet/web/speech.js';
import { FIRST_AUDIO_MS, charSeconds, createVoice, pcmReader } from '../packages/cortico-world-desktop-pet/web/voice.js';

const RATE = 24000;
/** A page's output whose clock the test moves, and streams the test feeds. */
function rig() {
  const ctx = {
    currentTime: 0,
    createBuffer: (_, length) => ({ length, getChannelData: () => ({ set() {} }) }),
    createBufferSource: () => {
      const src = { connect() {}, start(at) { played.push({ at, seconds: src.buffer.length / RATE }); }, stop() { stopped++; } };
      return src;
    },
  };
  const played = [], asked = [];
  let stopped = 0, muted = false, ms = 0;
  const voice = createVoice({ output: () => (muted ? null : { ctx, master: {} }) }, {
    now: () => ms,
    open: async (text, signal) => {
      const waiting = [], queue = [];
      const stream = { text, signal, push: (v) => { const w = waiting.shift(); if (w) w(v); else queue.push(v); } };
      asked.push(stream);
      return { read: () => new Promise((done, fail) => { const take = (v) => (v instanceof Error ? fail(v) : done(v)); if (queue.length) take(queue.shift()); else waiting.push(take); }) };
    },
  });
  voice.configure(true);
  const flush = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };
  return {
    voice, ctx, played, asked, stopped: () => stopped, mute: () => { muted = true; }, wait: (n) => { ms += n; }, flush,
    audio: async (stream, seconds) => { stream.push({ done: false, value: new Uint8Array(seconds * RATE * 2) }); await flush(); },
    end: async (stream) => { stream.push({ done: true }); await flush(); },
    breakOff: async (stream) => { stream.push(new Error('gone')); await flush(); },
  };
}
const LINE = '今天天气很好我们出去走走吧';

describe('the natural voice in the page', () => {
  it('waits for the audio, then writes the text out as it is heard and finishes with it', async () => {
    const r = rig();
    expect(r.voice.reads).toBe(true);
    expect(r.voice.begin(LINE)).toBe(true);
    expect(r.voice.pace()).toBe(0);
    await r.flush();
    // twice as long as the characters suggest: the pace follows the audio once it is whole
    const seconds = [...LINE].reduce((n, ch) => n + charSeconds(ch), 0) * 2;
    await r.audio(r.asked[0], seconds / 2); await r.audio(r.asked[0], seconds / 2); await r.end(r.asked[0]);
    r.voice.pace();
    expect(r.played.map((p) => p.seconds).reduce((a, b) => a + b)).toBeCloseTo(seconds, 3);
    expect(r.played[1].at).toBeCloseTo(r.played[0].at + seconds / 2, 3);
    r.ctx.currentTime = r.played[0].at + seconds / 2;
    expect(Math.abs(r.voice.pace() - LINE.length / 2)).toBeLessThanOrEqual(1);
    expect(r.voice.sounding).toBe(true);
    r.ctx.currentTime = r.played[0].at + seconds - .01;
    expect(r.voice.pace()).toBe(LINE.length - 1);
    r.ctx.currentTime = r.played[0].at + seconds + 1;
    expect(r.voice.pace()).toBe(LINE.length);
    expect(r.voice.sounding).toBe(false);
  });

  it('gives a text up when no audio comes in time or the World has none, and asks for nothing while muted', async () => {
    const late = rig();
    late.voice.begin(LINE);
    late.wait(FIRST_AUDIO_MS - 1);
    expect(late.voice.pace()).toBe(0);
    late.wait(2);
    expect(late.voice.pace()).toBeNull();
    expect(late.asked[0].signal.aborted).toBe(true);

    const refused = rig();
    refused.voice.begin(LINE);
    await refused.flush();
    await refused.breakOff(refused.asked[0]);
    expect(refused.voice.pace()).toBeNull();

    const muted = rig();
    muted.mute();
    expect(muted.voice.begin(LINE)).toBe(false);
    expect(muted.asked).toHaveLength(0);
  });

  it('writes out the rest of a text whose audio broke off', async () => {
    const r = rig();
    r.voice.begin(LINE);
    await r.flush();
    await r.audio(r.asked[0], .5);
    r.voice.pace();
    await r.breakOff(r.asked[0]);
    r.ctx.currentTime = .6;
    expect(r.voice.pace()).toBeLessThan(LINE.length);
    r.ctx.currentTime = 30;
    expect(r.voice.pace()).toBe(LINE.length);
  });

  it('asks for the next bubble once this one came whole, uses it when it begins, and stops everything at once', async () => {
    const r = rig();
    r.voice.begin(LINE, '第二句');
    await r.flush();
    await r.audio(r.asked[0], 1);
    r.voice.pace();
    expect(r.asked.map((a) => a.text)).toEqual([LINE]);
    await r.end(r.asked[0]);
    r.voice.pace();
    await r.flush();
    expect(r.asked.map((a) => a.text)).toEqual([LINE, '第二句']);
    r.voice.begin('第二句');
    await r.audio(r.asked[1], 1);
    r.voice.pace();
    expect(r.asked).toHaveLength(2);
    const stopped = r.stopped();
    r.voice.stop();
    expect(r.stopped()).toBeGreaterThan(stopped);
    expect(r.asked[1].signal.aborted).toBe(true);
    expect(r.voice.pace()).toBeNull();
  });

  it('puts samples together across chunks of odd length', () => {
    const read = pcmReader();
    const bytes = new Uint8Array(new Int16Array([16384, -16384, 8192]).buffer);
    const out = [bytes.subarray(0, 1), bytes.subarray(1, 4), bytes.subarray(4)].flatMap((c) => [...read(c)]);
    expect(out).toEqual([.5, -.5, .25]);
  });

  it('takes as long for a character as the World reckons', () => {
    for (const ch of '今あア한aÉя7，。!…♪ ') expect(charSeconds(ch), ch).toBe(voiceCharSeconds(ch));
  });
});

describe('the syllables while the picked voice is starting', () => {
  it('are not heard: the text is written out without a sound, to its end even when the voice is ready meanwhile', () => {
    const asked = [];
    let reads = false;
    const voice = { configure: (on) => { reads = on; }, begin: () => reads, pace: () => null, stop() {}, get reads() { return reads; } };
    const speech = createSpeech({ output: () => null }, { voice, onUnit() {}, base: 'http://127.0.0.1/none/', unitsOf: async (text) => { asked.push(text); return []; } });
    globalThis.fetch = async () => ({ ok: false, status: 404 });
    globalThis.location ??= { href: 'http://127.0.0.1/' };
    speech.configure({ enabled: true, voice: null, starting: true });
    expect(speech.natural).toBe(true);
    speech.begin('你好');
    expect([speech.pace(), speech.active, speech.reveal(0)]).toEqual([null, true, true]);
    speech.configure({ enabled: true, voice: 'local', starting: false });
    expect(speech.reveal(1)).toBe(true);
    expect(asked).toEqual([]);
    speech.configure({ enabled: true, voice: null, starting: false });
    expect(speech.natural).toBe(false);
    speech.begin('再见');
    expect(speech.active).toBe(false);
    expect(asked).toEqual(['再见']);
  });
});
