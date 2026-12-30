/**
 * Coo's natural voice in the pet page: the World streams a bubble's text read aloud (`POST /api/voice`, 24 kHz 16-bit
 * mono PCM) and the bubble writes the text out as it is heard. It takes the place of the syllables (speech.js) and is
 * muted with them; with the sound off nothing is asked for, since every text asked for is charged.
 *
 * The bubble waits for the first audio at most FIRST_AUDIO_MS, then the syllables take the text over. How far the
 * text is written follows from how much was heard: until the audio is whole its length is taken from `charSeconds`.
 */
const RATE = 24000;
/** How long a bubble waits for its voice before the syllables read it. */
export const FIRST_AUDIO_MS = 2500;
/** Seconds of audio in hand before playing starts, so a pause between two chunks is not heard. */
const LEAD = .25;
/** Seconds the microphone still hears the voice after its last sample. */
const TAIL = .3;
const PAUSES = {
  ',': .25, '，': .25, '、': .2, ';': .3, '；': .3, ':': .3, '：': .3,
  '.': .45, '。': .45, '!': .45, '！': .45, '?': .45, '？': .45, '…': .2,
};
/** About how long the voice takes for a character, in seconds; voiceCharSeconds in src/speech/deepseek-voice.ts mirrors it. */
export function charSeconds(ch) {
  return PAUSES[ch] ?? (/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(ch) ? .2 : /\p{N}/u.test(ch) ? .25 : /\p{L}/u.test(ch) ? .065 : .01);
}

/** 16-bit little-endian PCM in chunks of any size → samples; a byte left over waits for the next chunk. */
export function pcmReader() {
  let left = null;
  return (chunk) => {
    let bytes = chunk;
    if (left !== null) {
      bytes = new Uint8Array(chunk.length + 1);
      bytes[0] = left; bytes.set(chunk, 1);
    }
    left = bytes.length % 2 ? bytes[bytes.length - 1] : null;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length - bytes.length % 2);
    const out = new Float32Array(view.byteLength / 2);
    for (let i = 0; i < out.length; i++) out[i] = view.getInt16(i * 2, true) / 32768;
    return out;
  };
}

/** `sfx` (sound.js) gives the output; `open(text, signal)` answers with the audio's stream reader; `now`: milliseconds. */
export function createVoice(sfx, {
  now = () => performance.now(),
  open = (text, signal) => fetch('/api/voice', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text }), signal })
    .then((r) => (r.ok ? r.body.getReader() : r.json().then((d) => Promise.reject(new Error(d.error))))),
} = {}) {
  let on = false, current = null;
  /** The text being read and the one after it, by text. */
  const jobs = new Map(), playing = new Set();

  function fetchJob(text) {
    const had = jobs.get(text);
    // one already read is asked for again: the same bubble twice in a row
    if (had && !had.failed && !had.started) return had;
    const j = { text, abort: new AbortController(), pieces: [], got: 0, whole: false, failed: false, started: false, next: 0, begunAt: 0, after: '' };
    j.estimate = [...text].reduce((n, ch) => n + charSeconds(ch), 0);
    jobs.set(text, j);
    void (async () => {
      try {
        const reader = await open(text, j.abort.signal), read = pcmReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          const samples = read(value);
          if (samples.length) { j.pieces.push(samples); j.got += samples.length / RATE; }
        }
        if (!j.got) throw new Error('no audio');
        j.whole = true;
      } catch (err) {
        j.failed = true;
        if (!j.abort.signal.aborted) console.warn('真人声音没能念出来:', err);
      }
    })();
    return j;
  }
  function silence() {
    for (const s of playing) { try { s.stop(); } catch { /* not started */ } }
    playing.clear();
  }
  function drop() {
    for (const j of jobs.values()) j.abort.abort();
    jobs.clear();
    silence();
    current = null;
  }
  function schedule(out, j) {
    const { ctx, master } = out;
    for (const samples of j.pieces.splice(0)) {
      const buffer = ctx.createBuffer(1, samples.length, RATE);
      buffer.getChannelData(0).set(samples);
      const src = ctx.createBufferSource();
      src.buffer = buffer;
      src.connect(master);
      // the stream fell behind: the rest starts now
      if (j.next < ctx.currentTime) j.next = ctx.currentTime + .02;
      src.start(j.next);
      j.next += samples.length / RATE;
      playing.add(src);
      src.onended = () => playing.delete(src);
    }
  }
  /** How many characters of the text take `seconds` to read. */
  function written(j, seconds) {
    let sum = 0, n = 0;
    for (const ch of j.text) {
      if (sum >= seconds) break;
      sum += charSeconds(ch); n += ch.length;
    }
    return n;
  }

  return {
    configure(enabled) { on = enabled; if (!on) drop(); },
    /** A text begun now would be read: the voice is picked and can be heard. */
    get reads() { return on && Boolean(sfx.output('talk')); },
    /** The bubble starts on `text`, with `after` to follow it; false = the voice does not read now. */
    begin(text, after = '') {
      if (!on || !sfx.output('talk')) { drop(); return false; }
      for (const [t, j] of jobs) if (t !== text) { j.abort.abort(); jobs.delete(t); }
      silence();
      current = fetchJob(text);
      current.begunAt = now();
      current.after = after;
      return true;
    },
    /** How many characters of the text have been heard, 0 while its audio is awaited; null = the voice is not reading it (any more). */
    pace() {
      const j = current;
      if (!j) return null;
      const out = sfx.output('talk');
      if (!out) { drop(); return null; }
      if (!j.started) {
        if (j.failed || (j.got < LEAD && !j.whole && now() - j.begunAt > FIRST_AUDIO_MS)) { drop(); return null; }
        if (j.got < LEAD && !j.whole) return 0;
        j.started = true;
        j.next = out.ctx.currentTime + .05;
      }
      schedule(out, j);
      // the next beat's audio is asked for once this one came whole: a line closed early costs no more
      if (j.whole && j.after) { fetchJob(j.after); j.after = ''; }
      const ahead = j.next - out.ctx.currentTime, heard = Math.max(0, j.got - Math.max(0, ahead));
      if (j.whole) return ahead <= 0 ? j.text.length : Math.min(j.text.length - 1, written(j, heard / j.got * j.estimate));
      // broken off: the rest is written out at the pace the voice would have had
      if (j.failed) return written(j, heard + Math.max(0, -ahead));
      return Math.min(j.text.length - 1, written(j, heard));
    },
    /** The voice can be heard, so the microphone hears it too. */
    get sounding() {
      const out = current?.started && sfx.output('talk');
      return Boolean(out) && out.ctx.currentTime < current.next + TAIL;
    },
    stop: drop,
  };
}
