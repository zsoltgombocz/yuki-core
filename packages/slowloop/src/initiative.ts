import type { EventBus, EventFactory, Visibility } from '@yuki/events';
import type { Logger, PersonId } from '@yuki/kernel';
import { canSee, privateTo } from '@yuki/memory';
import type { OutreachPlan } from './outreach.js';

/** The proactive reason of a heartbeat initiative. */
export const INITIATIVE_REASON = 'initiative';

/** Activity log: the gate marked an initiative and code submitted the request. */
export type InitiativeNotice = {
  type: 'initiative_marked';
  person: PersonId;
  /** The gate hour, `YYYY-MM-DDTHH` local. */
  hour: string;
  eventId: string;
  /** Whether a topic hint from the background run came with it. */
  hint: boolean;
  /** The outreach kind code picked. */
  kind?: OutreachPlan['kind'];
};

/** A topic hint from the background run and the label of what it was written from. */
export type InitiativeHint = { text: string; visibility: Visibility };

/** Submits heartbeat initiatives. */
export interface Initiative {
  /**
   * Submit the `proactive_request` for a person the gate marked. Called by
   * code, not by the model: the background run can add a hint, never cancel
   * it. Idempotent per person and gate hour; returns the request's event id.
   */
  submit(
    person: PersonId,
    hour: string,
    hint?: InitiativeHint,
    plan?: OutreachPlan,
  ): string | undefined;
}

/** Create the {@link Initiative} submitter. */
export function createInitiative(deps: {
  bus: Pick<EventBus, 'publish'>;
  events: EventFactory;
  logger: Logger;
  notify: (n: InitiativeNotice) => void;
}): Initiative {
  const submitted = new Map<string, string>();
  return {
    submit(person, hour, hint, plan) {
      const key = `${person}\u0000${hour}`;
      const known = submitted.get(key);
      if (known !== undefined) return known;
      // A hint written from content the recipient may not see is left out; the request still goes.
      const text = hint?.text.trim();
      const useHint =
        text !== undefined &&
        text !== '' &&
        hint !== undefined &&
        canSee(hint.visibility, privateTo(person));
      const r = deps.bus.publish(
        deps.events.make({
          kind: 'proactive_request',
          source: 'internal',
          channel: 'internal:heartbeat',
          addressed: false,
          visibility: privateTo(person),
          meta: {
            person,
            reason: INITIATIVE_REASON,
            origin: 'self',
            initiative: true,
            ...(useHint ? { draft: text } : {}),
            ...(plan ? { outreach: plan } : {}),
          },
        }),
      );
      if (!r.ok) {
        deps.logger.error({ person, hour, code: r.error.code }, 'initiative request not published');
        return undefined;
      }
      submitted.set(key, r.value.id);
      deps.notify({
        type: 'initiative_marked',
        person,
        hour,
        eventId: r.value.id,
        hint: useHint,
        ...(plan ? { kind: plan.kind } : {}),
      });
      return r.value.id;
    },
  };
}
