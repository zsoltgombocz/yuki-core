import type { PresenceActivity } from '../src/presence.js';
import type {
  DiscordGateway,
  IncomingMessage,
  IncomingReaction,
  IncomingTyping,
  SendTarget,
} from '../src/index.js';

export const BOT_ID = '900000000000000001';

/** A scriptable {@link DiscordGateway} for contract tests. */
export function createFakeGateway() {
  let onMessage: ((m: IncomingMessage) => void) | undefined;
  let onReaction: ((r: IncomingReaction) => void) | undefined;
  let onTyping: ((t: IncomingTyping) => void) | undefined;
  let onPresence:
    ((p: { userId: string; bot: boolean; activities: PresenceActivity[] }) => void) | undefined;
  const sent: {
    target: SendTarget;
    content: string;
    replyTo?: string;
    files?: string[];
    id: string;
  }[] = [];
  const typing: SendTarget[] = [];
  const files = new Map<string, Buffer>();
  const failures: Error[] = [];
  let n = 0;
  const gateway: DiscordGateway = {
    login: () => Promise.resolve(BOT_ID),
    destroy: () => Promise.resolve(),
    onMessage: (h) => {
      onMessage = h;
    },
    onTyping: (h) => {
      onTyping = h;
    },
    onPresence: (h) => {
      onPresence = h;
    },
    onReaction: (h) => {
      onReaction = h;
    },
    send(target, content, replyTo, attached) {
      const f = failures.shift();
      if (f) return Promise.reject(f);
      n++;
      const id = `70000000000000${String(n).padStart(4, '0')}`;
      sent.push({
        target,
        content,
        ...(replyTo !== undefined ? { replyTo } : {}),
        ...(attached !== undefined && attached.length > 0
          ? { files: attached.map((a) => a.name) }
          : {}),
        id,
      });
      return Promise.resolve(id);
    },
    typing(target) {
      typing.push(target);
      return Promise.resolve();
    },
    download(url, max) {
      const b = files.get(url);
      if (!b) return Promise.reject(new Error('404'));
      if (b.length > max) return Promise.reject(new Error('too big'));
      return Promise.resolve(b);
    },
  };
  let mid = 0;
  const message = (
    m: Partial<IncomingMessage> & { authorId: string; name?: string },
  ): IncomingMessage => ({
    id: `80000000000000${String(++mid).padStart(4, '0')}`,
    channelId: m.channelId ?? '100000000000000001',
    isDm: m.isDm ?? true,
    author: { id: m.authorId, displayName: m.name ?? 'Someone', bot: false },
    content: m.content ?? '',
    mentionsBot: m.mentionsBot ?? false,
    replyToMessageId: m.replyToMessageId ?? null,
    replyToBot: m.replyToBot ?? false,
    attachments: m.attachments ?? [],
  });
  return {
    gateway,
    sent,
    typing,
    files,
    failures,
    message,
    emit: (m: IncomingMessage) => onMessage?.(m),
    react: (r: IncomingReaction) => onReaction?.(r),
    typingStart: (t: IncomingTyping) => onTyping?.(t),
    presence: (userId: string, activities: PresenceActivity[]) =>
      onPresence?.({ userId, bot: false, activities }),
  };
}
