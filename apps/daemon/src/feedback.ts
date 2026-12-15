import type { Logger, PersonId } from '@yuki/kernel';
import type { EventBus } from '@yuki/events';
import type { FeedbackLabel, FeedbackRepository, MessageRepository } from '@yuki/memory';

/** Reaction emoji → label. Variation selectors are ignored. */
export function feedbackLabel(emoji: string): FeedbackLabel | undefined {
  const e = emoji.replace(/️/g, '');
  if (e === '❤') return 'good';
  if (e === '👎') return 'bad';
  return undefined;
}

const BETTER = /^better:\s*/i;

/**
 * Records the owner's ❤️ / 👎 reactions on Yuki's messages and `better:`
 * corrections (a reply to a 👎 message) as feedback.
 */
export function startFeedbackRecorder(deps: {
  bus: Pick<EventBus, 'subscribe'>;
  ownerId: PersonId;
  messages: Pick<MessageRepository, 'refByPlatformId'>;
  feedback: FeedbackRepository;
  logger: Logger;
}): () => void {
  return deps.bus.subscribe(
    'feedback',
    (event) => {
      if (event.person?.id !== deps.ownerId) return { status: 'done' };
      if (event.kind === 'reaction') {
        const label = feedbackLabel(event.meta.emoji);
        const ref = deps.messages.refByPlatformId(event.meta.targetPlatformMessageId);
        if (!label || ref?.role !== 'yuki') return { status: 'done' };
        if (event.meta.removed) deps.feedback.remove(ref.id, deps.ownerId, label);
        else deps.feedback.add(ref.id, deps.ownerId, label);
        deps.logger.info({ message_id: ref.id, label, removed: event.meta.removed }, 'feedback');
      } else if (event.kind === 'message') {
        const target = event.meta.replyToPlatformMessageId;
        const text = event.text ?? '';
        if (target === undefined || !BETTER.test(text)) return { status: 'done' };
        const ref = deps.messages.refByPlatformId(target);
        if (ref?.role !== 'yuki') return { status: 'done' };
        const stored = deps.feedback.setCorrection(
          ref.id,
          deps.ownerId,
          text.replace(BETTER, '').trim(),
        );
        deps.logger.info({ message_id: ref.id, stored }, 'feedback correction');
      }
      return { status: 'done' };
    },
    { kinds: ['reaction', 'message'] },
  );
}
