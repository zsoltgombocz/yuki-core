/**
 * The shape of an expected error: a stable machine code plus a human message.
 * Packages narrow `code` to their own string-literal unions.
 */
export type AppError<C extends string = string> = {
  readonly code: C;
  readonly message: string;
  readonly cause?: unknown;
};

/** Build an {@link AppError}. */
export function appError<C extends string>(code: C, message: string, cause?: unknown): AppError<C> {
  return cause === undefined ? { code, message } : { code, message, cause };
}

/** Exhaustiveness helper for discriminated unions. Throws: reaching it is a programmer error. */
export function assertNever(value: never, context = 'unexpected value'): never {
  throw new Error(`${context}: ${JSON.stringify(value)}`);
}

/** Convert an unknown thrown value into an Error. */
export function toError(e: unknown): Error {
  if (e instanceof Error) return e;
  return new Error(typeof e === 'string' ? e : JSON.stringify(e));
}
