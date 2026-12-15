import { createHash } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readdirSync,
  readFileSync,
  statSync,
} from 'node:fs';
import { join } from 'node:path';
import { err, ok, type Result } from '@yuki/kernel';
import { PERSONA_FILE_NAME, PERSONA_MAX_FILE_BYTES, type LivePersona } from './contracts.js';

/** Why the persona dir could not be read. */
export type PersonaReadError = { code: 'persona_dir_missing' | 'io'; message: string };

/** Largest file hashed for `base` when it is too large to edit. */
const MAX_HASHED_BYTES = 64 * 1024 * 1024;

const utf8 = new TextDecoder('utf-8', { fatal: true });

type Read = { buf: Buffer } | 'missing' | 'symlink' | 'not_regular' | 'too_large' | 'io';

/** Read a regular file without following a symlink or blocking on a FIFO; type and size from the open fd. */
function readRegular(path: string, max: number): Read {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return 'missing';
    if (code === 'ELOOP' || code === 'EMLINK') return 'symlink';
    return 'io';
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) return 'not_regular';
    if (st.size > max) return 'too_large';
    return { buf: readFileSync(fd) };
  } catch {
    return 'io';
  } finally {
    closeSync(fd);
  }
}

const sha256 = (buf: Buffer): string => createHash('sha256').update(buf).digest('hex');

/**
 * The live persona as the web platform's editor reads it (`GET /api/v1/persona`):
 * top-level regular files with a persona name, each at most 256 KiB and UTF-8, with their
 * SHA-256 (of the bytes); `base` hashes every live regular persona file, including ones too
 * large to edit, exactly the set `yukictl admin process-requests` compares a request with.
 * Symlinks and other types are skipped. The daemon reads the files, so the web needs no
 * access to the persona dir.
 */
export function readLivePersona(dir: string): Result<LivePersona, PersonaReadError> {
  let names: string[];
  try {
    if (!statSync(dir).isDirectory())
      return err({ code: 'persona_dir_missing', message: `${dir} is not a directory` });
    names = readdirSync(dir)
      .filter((n) => PERSONA_FILE_NAME.test(n))
      .sort();
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT'
      ? err({ code: 'persona_dir_missing', message: `${dir} does not exist` })
      : err({ code: 'io', message: `${dir} cannot be read` });
  }
  const live: LivePersona = { files: [], base: {}, skipped: [] };
  for (const name of names) {
    const path = join(dir, name);
    const r = readRegular(path, PERSONA_MAX_FILE_BYTES);
    if (r === 'missing') continue;
    if (r === 'io') return err({ code: 'io', message: `${name} cannot be read` });
    if (r === 'too_large') {
      const big = readRegular(path, MAX_HASHED_BYTES);
      if (typeof big === 'object') live.base[name] = sha256(big.buf);
      live.skipped.push({ name, reason: 'too_large' });
      continue;
    }
    if (typeof r !== 'object') {
      live.skipped.push({ name, reason: r });
      continue;
    }
    const hash = sha256(r.buf);
    live.base[name] = hash;
    let content: string;
    try {
      content = utf8.decode(r.buf);
    } catch {
      live.skipped.push({ name, reason: 'not_utf8' });
      continue;
    }
    live.files.push({ name, content, sha256: hash, bytes: r.buf.length });
  }
  return ok(live);
}
