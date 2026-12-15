import { err, ok, type AppError, type PersonId, type Result } from '@yuki/kernel';
import type { Visibility } from '@yuki/events';

/**
 * The audience of a run's output: `public` for a public channel
 * or stream, `private[A]` for a DM or private channel with members `A`.
 * Every read of memories or messages requires one.
 */
export type Audience = Visibility;

/** The run's output audience for a public channel. */
export const PUBLIC: Audience = Object.freeze({ kind: 'public' });

/** A private audience. */
export function privateTo(...audience: PersonId[]): Audience {
  return { kind: 'private', audience: [...new Set(audience)].sort() };
}

/**
 * Flow rule: public items flow anywhere; `private[A]` items flow
 * only to outputs whose audience is a subset of `A`.
 */
export function canSee(item: Visibility, audience: Audience): boolean {
  if (item.kind === 'public') return true;
  if (audience.kind === 'public') return false;
  const allowed = new Set(item.audience);
  return audience.audience.every((p) => allowed.has(p));
}

/** Raised when two private audiences share nobody. MUST abort the run. */
export type TaintError = AppError<'taint_empty_intersection'>;

/**
 * Join two labels; the stricter wins. `public ⊔ X = X`;
 * `private[A] ⊔ private[B] = private[A ∩ B]`; an empty intersection is an error.
 */
export function joinTaint(a: Visibility, b: Visibility): Result<Visibility, TaintError> {
  if (a.kind === 'public') return ok(normalize(b));
  if (b.kind === 'public') return ok(normalize(a));
  const inB = new Set(b.audience);
  const both = a.audience.filter((p) => inB.has(p));
  if (both.length === 0) {
    return err({
      code: 'taint_empty_intersection',
      message: `cannot join private[${a.audience.join(',')}] with private[${b.audience.join(',')}]`,
    });
  }
  return ok(privateTo(...both));
}

/** True when `a` is at least as strict as `b` (everything that may see `a` may see `b`). */
export function isAtLeastAsStrict(a: Visibility, b: Visibility): boolean {
  if (b.kind === 'public') return true;
  if (a.kind === 'public') return false;
  const inB = new Set(b.audience);
  return a.audience.every((p) => inB.has(p));
}

function normalize(v: Visibility): Visibility {
  return v.kind === 'public' ? PUBLIC : privateTo(...v.audience);
}

/**
 * The visibility label carried by one run. It only ever gets
 * stricter. Once a join fails, the taint is poisoned and every later
 * operation that needs it must abort.
 */
export interface Taint {
  /** Current label, or the error that poisoned the run. */
  current(): Result<Visibility, TaintError>;
  /** Join a label read into the run's context. */
  join(v: Visibility): Result<Visibility, TaintError>;
}

/** Start a taint at the visibility of the run's turn. */
export function createTaint(initial: Visibility): Taint {
  let label: Result<Visibility, TaintError> = ok(normalize(initial));
  return {
    current: () => label,
    join(v) {
      if (!label.ok) return label;
      label = joinTaint(label.value, v);
      return label;
    },
  };
}

/**
 * SQL predicate restricting rows whose `visibility_json` column is `col` to
 * what `audience` may see. Returns the clause and its single parameter.
 */
export function visibilitySql(col: string, audience: Audience): { sql: string; params: string[] } {
  if (audience.kind === 'public') {
    return { sql: `json_extract(${col}, '$.kind') = 'public'`, params: [] };
  }
  return {
    sql: `(json_extract(${col}, '$.kind') = 'public' OR (json_extract(${col}, '$.kind') = 'private'
      AND NOT EXISTS (SELECT 1 FROM json_each(?) o
        WHERE o.value NOT IN (SELECT a.value FROM json_each(${col}, '$.audience') a))))`,
    params: [JSON.stringify(audience.audience)],
  };
}
