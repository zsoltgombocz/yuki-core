import { err, ok, type AppError, type Result } from '@yuki/kernel';
import { yukiEventSchema, type YukiEvent } from './schema.js';

/** Why an event was rejected. `message` lists each problem as `path: reason`. */
export type EventValidationError = AppError<'event_invalid'> & { issues: string[] };

/** Validate untrusted input as a {@link YukiEvent}. */
export function validateEvent(input: unknown): Result<YukiEvent, EventValidationError> {
  const parsed = yukiEventSchema.safeParse(input);
  if (parsed.success) return ok(parsed.data);
  const issues = parsed.error.issues.map((i) => {
    const path = i.path.map(String).join('.') || '(root)';
    return `${path}: ${i.message}`;
  });
  return err({ code: 'event_invalid', message: `invalid event: ${issues.join('; ')}`, issues });
}
