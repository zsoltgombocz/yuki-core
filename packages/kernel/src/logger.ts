import {
  pino,
  type DestinationStream,
  type Logger as PinoLogger,
  type LevelWithSilent,
} from 'pino';
import { redactDeep, redactSecrets } from './secrets.js';

/** Structured JSON logger (pino). */
export type Logger = PinoLogger;

/** Options for {@link createLogger}. */
export type LoggerOptions = {
  level?: LevelWithSilent;
  /** Static fields added to every line, e.g. `{ service: 'yuki-core' }`. */
  base?: Record<string, unknown>;
  /** Output stream; defaults to stdout. Tests pass a capturing stream. */
  destination?: DestinationStream;
};

/**
 * Create the process logger. Every line is passed through secret redaction:
 * values of secret-looking keys and substrings shaped like API keys or
 * Discord tokens never reach the output.
 */
export function createLogger(opts: LoggerOptions = {}): Logger {
  const options = {
    level: opts.level ?? 'info',
    base: opts.base ?? null,
    timestamp: pino.stdTimeFunctions.isoTime,
    // Errors are already converted to plain, redacted objects by `formatters.log`.
    serializers: { err: (e: unknown) => e },
    formatters: {
      level: (label: string) => ({ level: label }),
      log: (obj: Record<string, unknown>) => redactDeep(obj) as Record<string, unknown>,
    },
    hooks: {
      logMethod(this: PinoLogger, args: unknown[], method: (...a: unknown[]) => void): void {
        method.apply(
          this,
          args.map((a) => (typeof a === 'string' ? redactSecrets(a) : a)),
        );
      },
    },
  };
  return opts.destination ? pino(options, opts.destination) : pino(options);
}

/** A logger that discards everything; for tests and defaults. */
export function createNullLogger(): Logger {
  return pino({ level: 'silent' });
}

/**
 * A log destination that writes every line to `primary` (stdout by default)
 * and hands it to attached listeners, e.g. the queryable log store.
 * Lines are already redacted by the logger. A failing listener is detached
 * silently: logging about logging would recurse.
 */
export type LogTee = DestinationStream & {
  /** Receive every line from now on; returns a function that detaches. */
  attach(listener: (line: string) => void): () => void;
};

/** Create a {@link LogTee}. */
export function createLogTee(primary: DestinationStream = pino.destination(1)): LogTee {
  const listeners = new Set<(line: string) => void>();
  return {
    write(line: string) {
      primary.write(line);
      for (const l of listeners) {
        try {
          l(line);
        } catch {
          listeners.delete(l);
        }
      }
    },
    attach(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
