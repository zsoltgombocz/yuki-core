/** A successful result. */
export type Ok<T> = { readonly ok: true; readonly value: T };
/** A failed result carrying an expected error. */
export type Err<E> = { readonly ok: false; readonly error: E };
/**
 * Result of an operation that can fail in an expected way.
 * Core logic returns `Result` values instead of throwing.
 */
export type Result<T, E> = Ok<T> | Err<E>;

/** Wrap a value as a successful result. */
export function ok<T>(value: T): Ok<T>;
export function ok(): Ok<undefined>;
export function ok<T>(value?: T): Ok<T | undefined> {
  return { ok: true, value };
}

/** Wrap an error as a failed result. */
export function err<E>(error: E): Err<E> {
  return { ok: false, error };
}

/** Transform the value of a successful result. */
export function mapResult<T, U, E>(r: Result<T, E>, fn: (value: T) => U): Result<U, E> {
  return r.ok ? ok(fn(r.value)) : r;
}

/** Transform the error of a failed result. */
export function mapErr<T, E, F>(r: Result<T, E>, fn: (error: E) => F): Result<T, F> {
  return r.ok ? r : err(fn(r.error));
}

/**
 * Return the value or throw. Use only where failure is a programmer error
 * (tests, process boundaries).
 */
export function unwrap<T, E>(r: Result<T, E>): T {
  if (r.ok) return r.value;
  throw new Error(`unwrap on error result: ${describeError(r.error)}`);
}

function describeError(e: unknown): string {
  if (e instanceof Error) return e.message;
  if (typeof e === 'string') return e;
  try {
    return JSON.stringify(e);
  } catch {
    return String(e);
  }
}
