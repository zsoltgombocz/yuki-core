import { createFakeClock, createIdGenerator } from '@yuki/kernel';
import { createEventFactory, type EventDraft, type YukiEventInput } from '../src/index.js';

export const OWNER = { id: 'discord:1000000000000000001', name: 'Morgan' };
export const TAYLOR = { id: 'discord:222222222222222222', name: 'Taylor' };

export function makeFactory() {
  const clock = createFakeClock('2026-12-11T09:00:00Z');
  const ids = createIdGenerator({ clock });
  const factory = createEventFactory({ clock, ids, timezone: 'Europe/Budapest' });
  return { clock, ids, factory, make: (d: EventDraft): YukiEventInput => factory.make(d) };
}

export function validDrafts(causation: string): Record<YukiEventInput['kind'], EventDraft> {
  return {
    message: {
      kind: 'message',
      source: 'discord_dm',
      channel: `discord:dm:${OWNER.id.split(':')[1]}`,
      person: OWNER,
      text: 'hi Yuki',
      addressed: true,
      visibility: { kind: 'private', audience: [OWNER.id] },
    },
    reaction: {
      kind: 'reaction',
      source: 'discord_dm',
      channel: 'discord:dm:1000000000000000001',
      person: OWNER,
      addressed: true,
      visibility: { kind: 'private', audience: [OWNER.id] },
      meta: { emoji: '❤️', targetPlatformMessageId: '999' },
    },
    presence: {
      kind: 'presence',
      source: 'discord_voice',
      channel: 'discord:vc:123',
      person: OWNER,
      addressed: false,
      visibility: { kind: 'public' },
      meta: { action: 'voice_join' },
    },
    proactive_request: {
      kind: 'proactive_request',
      source: 'internal',
      channel: 'internal:slowloop',
      addressed: false,
      visibility: { kind: 'private', audience: [OWNER.id] },
      meta: { person: OWNER.id, reason: 'go to bed', origin: 'requested', requested_by: OWNER.id },
    },
    enrichment_ready: {
      kind: 'enrichment_ready',
      source: 'internal',
      channel: 'discord:dm:1000000000000000001',
      addressed: false,
      visibility: { kind: 'private', audience: [OWNER.id] },
      causation,
      meta: { summary: 'found the lyrics' },
    },
    owner_command: {
      kind: 'owner_command',
      source: 'discord_dm',
      channel: 'discord:dm:1000000000000000001',
      person: OWNER,
      text: '!mode quiet',
      addressed: true,
      visibility: { kind: 'private', audience: [OWNER.id] },
      meta: { name: 'mode', args: ['quiet'], via: 'discord' },
    },
    system: {
      kind: 'system',
      source: 'internal',
      channel: 'internal:core',
      addressed: false,
      visibility: { kind: 'public' },
      meta: { type: 'startup' },
    },
    expression_chosen: {
      kind: 'expression_chosen',
      source: 'internal',
      channel: 'discord:dm:1000000000000000001',
      addressed: false,
      visibility: { kind: 'private', audience: ['discord:1000000000000000001'] },
      meta: {
        run_id: '01M9QZDR4EAKTF1649JBG46K7J',
        mood: 'happy',
        expression: '(＾▽＾)',
        position: 'end',
      },
    },
  };
}
