import { randomBytes } from 'node:crypto';
import type { Clock } from './clock.js';

/** ULID string identifying an event. */
export type EventId = string;
/** ULID string identifying an agent or job run. */
export type RunId = string;
/** ULID string identifying a memory entry. */
export type MemoryId = string;
/** `"<platform>:<platform_user_id>"`, e.g. `"discord:1579…"`. */
export type PersonId = string;
/** Channel key, e.g. `"discord:dm:1579…"`, `"discord:ch:123…"`, `"twitch:#yuki"`. */
export type ChannelId = string;

/** Produces new ULIDs. */
export type IdGenerator = () => string;

const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const ULID_RE = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;

/** Dependencies of {@link createIdGenerator}. */
export type IdGeneratorDeps = {
  clock: Clock;
  /** Source of random bytes; defaults to `crypto.randomBytes`. */
  random?: (size: number) => Uint8Array;
};

/**
 * Create a monotonic ULID generator: ids sort by creation time, and ids
 * created within the same millisecond still sort in creation order.
 */
export function createIdGenerator(deps: IdGeneratorDeps): IdGenerator {
  const random = deps.random ?? ((n: number) => new Uint8Array(randomBytes(n)));
  let lastMs = -1;
  let lastRand: number[] = [];

  return () => {
    const ms = deps.clock.nowMs();
    if (ms <= lastMs) {
      lastRand = incrementBase32(lastRand);
    } else {
      lastMs = ms;
      const bytes = random(16);
      lastRand = Array.from({ length: 16 }, (_, i) => (bytes[i] ?? 0) % 32);
    }
    return encodeTime(lastMs) + lastRand.map((d) => ALPHABET.charAt(d)).join('');
  };
}

/** True when `s` is a syntactically valid ULID. */
export function isUlid(s: string): boolean {
  return ULID_RE.test(s);
}

function encodeTime(ms: number): string {
  let out = '';
  let t = ms;
  for (let i = 0; i < 10; i++) {
    out = ALPHABET.charAt(t % 32) + out;
    t = Math.floor(t / 32);
  }
  return out;
}

function incrementBase32(digits: number[]): number[] {
  const next = [...digits];
  for (let i = next.length - 1; i >= 0; i--) {
    const d = next[i] ?? 0;
    if (d < 31) {
      next[i] = d + 1;
      return next;
    }
    next[i] = 0;
  }
  throw new Error('ULID random component overflow');
}
