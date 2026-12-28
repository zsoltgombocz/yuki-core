import OpusScript from 'opusscript';

/** Discord's voice audio: 48 kHz, two channels, 20 ms Opus frames. */
export const DISCORD_SAMPLE_RATE = 48_000;
/** Bytes of one millisecond of Discord PCM (48 kHz, stereo, 16-bit). */
export const DISCORD_PCM_BYTES_PER_MS = (DISCORD_SAMPLE_RATE * 2 * 2) / 1000;
/** One received Opus packet holds this much audio. */
export const OPUS_FRAME_MS = 20;

/** Decodes one speaker's Opus packets into raw 16-bit little-endian PCM. */
export interface OpusDecoder {
  /** One Opus packet in, PCM at the decoder's rate and channel count out. */
  decode(packet: Uint8Array): Uint8Array;
  /** Free the decoder. */
  close(): void;
}

/** Makes a decoder for one speaker (Opus decodes straight to the rate the transcriber wants). */
export type OpusDecoderFactory = (sampleRate: 16000 | 48000, channels: 1 | 2) => OpusDecoder;

/** The production decoder: opusscript (WebAssembly; no native build). */
export const createOpusScriptDecoder: OpusDecoderFactory = (sampleRate, channels) => {
  const opus = new OpusScript(sampleRate, channels, OpusScript.Application.VOIP);
  return {
    decode: (packet) => new Uint8Array(opus.decode(Buffer.from(packet))),
    close: () => {
      opus.delete();
    },
  };
};

/**
 * Turns raw mono 16-bit PCM at `fromRate` into Discord's 48 kHz stereo PCM,
 * chunk by chunk (a sample split across two chunks is kept for the next one).
 * `fromRate` must divide 48 kHz (8, 12, 16, 24 or 48 kHz); samples in between
 * are interpolated linearly.
 */
export function createPcmUpsampler(fromRate: number): (chunk: Uint8Array) => Uint8Array {
  const factor = DISCORD_SAMPLE_RATE / fromRate;
  if (!Number.isInteger(factor) || factor < 1)
    throw new Error(`sample rate ${String(fromRate)} does not divide 48000`);
  let carry: Uint8Array = new Uint8Array(0);
  let prev: number | undefined;
  return (chunk) => {
    const bytes = carry.length > 0 ? concat(carry, chunk) : chunk;
    const whole = bytes.length - (bytes.length % 2);
    carry = bytes.slice(whole);
    const inView = new DataView(bytes.buffer, bytes.byteOffset, whole);
    const n = whole / 2;
    const out = new Uint8Array(n * factor * 4);
    const outView = new DataView(out.buffer);
    let o = 0;
    for (let i = 0; i < n; i++) {
      const cur = inView.getInt16(i * 2, true);
      const from = prev ?? cur;
      for (let k = 1; k <= factor; k++) {
        const v = Math.round(from + ((cur - from) * k) / factor);
        outView.setInt16(o, v, true);
        outView.setInt16(o + 2, v, true);
        o += 4;
      }
      prev = cur;
    }
    return out;
  };
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}
