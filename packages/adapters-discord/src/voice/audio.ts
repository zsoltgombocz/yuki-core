import OpusScript from 'opusscript';

/** Discord's voice audio: 48 kHz, two channels, 20 ms Opus frames. */
export const DISCORD_SAMPLE_RATE = 48_000;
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
 * Turns raw 16-bit PCM (mono or stereo) at `fromRate` into Discord's 48 kHz
 * stereo PCM, chunk by chunk (a frame split across two chunks is kept for the
 * next one). `fromRate` must divide 48 kHz (8, 12, 16, 24 or 48 kHz); samples
 * in between are interpolated linearly, mono is played on both sides.
 */
export function createPcmConverter(
  fromRate: number,
  channels: 1 | 2 = 1,
): (chunk: Uint8Array) => Uint8Array {
  const factor = DISCORD_SAMPLE_RATE / fromRate;
  if (!Number.isInteger(factor) || factor < 1)
    throw new Error(`sample rate ${String(fromRate)} does not divide 48000`);
  const frameBytes = channels * 2;
  let carry: Uint8Array = new Uint8Array(0);
  let prevL: number | undefined;
  let prevR: number | undefined;
  return (chunk) => {
    const bytes = carry.length > 0 ? concat(carry, chunk) : chunk;
    const whole = bytes.length - (bytes.length % frameBytes);
    carry = bytes.slice(whole);
    const inView = new DataView(bytes.buffer, bytes.byteOffset, whole);
    const n = whole / frameBytes;
    const out = new Uint8Array(n * factor * 4);
    const outView = new DataView(out.buffer);
    let o = 0;
    for (let i = 0; i < n; i++) {
      const l = inView.getInt16(i * frameBytes, true);
      const r = channels === 2 ? inView.getInt16(i * frameBytes + 2, true) : l;
      const fromL = prevL ?? l;
      const fromR = prevR ?? r;
      for (let k = 1; k <= factor; k++) {
        outView.setInt16(o, Math.round(fromL + ((l - fromL) * k) / factor), true);
        outView.setInt16(o + 2, Math.round(fromR + ((r - fromR) * k) / factor), true);
        o += 4;
      }
      prevL = l;
      prevR = r;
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
