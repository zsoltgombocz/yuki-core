import { toIsoWithOffset, type Clock, type IdGenerator } from '@yuki/kernel';
import type { YukiEventInput } from './schema.js';

/** Fields the factory fills in. */
type Filled = 'id' | 'ts' | 'attachments' | 'meta';

/** Event input without the fields {@link EventFactory} fills in. */
export type EventDraft = {
  [K in YukiEventInput['kind']]: Omit<Extract<YukiEventInput, { kind: K }>, Filled> &
    Partial<Pick<Extract<YukiEventInput, { kind: K }>, Filled>>;
}[YukiEventInput['kind']];

/** Builds events with ids and timestamps from the injected clock. */
export interface EventFactory {
  /** Fill `id`, `ts` (ISO 8601 with offset), `attachments: []` and `meta: {}` when absent. */
  make(draft: EventDraft): YukiEventInput;
}

/** Create an {@link EventFactory}. */
export function createEventFactory(deps: {
  clock: Clock;
  ids: IdGenerator;
  timezone: string;
}): EventFactory {
  return {
    make(draft) {
      return {
        attachments: [],
        meta: {},
        ...draft,
        id: draft.id ?? deps.ids(),
        ts: draft.ts ?? toIsoWithOffset(deps.clock.now(), deps.timezone),
      } as YukiEventInput;
    },
  };
}
