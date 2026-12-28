import { createFakeClock, createIdGenerator, createNullLogger, unwrap } from '@yuki/kernel';
import { createEventBus, createEventFactory, type Visibility } from '@yuki/events';
import {
  ANTHROPIC_MAX_IMAGE_BASE64,
  createBudgetGuard,
  createFakeLlm,
  createLlmClient,
} from '@yuki/llm';
import {
  PUBLIC,
  createAttachmentRepository,
  createLlmCallRepository,
  createSqliteEventStore,
  createTaint,
  migrate,
  openDatabase,
  privateTo,
} from '@yuki/memory';
import { describe, expect, it } from 'vitest';
import { createPerception, renderCaption, VISIBLE_TEXT_CHARS } from '../src/index.js';

const MORGAN = 'discord:1000000000000000001';
const SHA = 'b'.repeat(64);
const PNG = Buffer.from('fake-png-bytes');

function setup(chatImages: boolean, bytes: Buffer = PNG) {
  const clock = createFakeClock('2026-12-11T09:00:00Z');
  const ids = createIdGenerator({ clock });
  const db = openDatabase(':memory:');
  unwrap(migrate(db, { clock }));
  const logger = createNullLogger();
  const llmConfig = {
    provider: 'fake' as const,
    api_key_env: 'X',
    base_url: 'https://x',
    request_timeout_ms: 60_000,
    roles: {
      chat: {
        model: 'chat/model',
        fallback: [],
        temperature: 0.95,
        top_p: null,
        presence_penalty: null,
        frequency_penalty: null,
      },
      background: {
        model: 'bg/model',
        fallback: [],
        temperature: 0.7,
        top_p: null,
        presence_penalty: null,
        frequency_penalty: null,
      },
      utility: {
        model: 'util/model',
        fallback: [],
        temperature: 0.2,
        top_p: null,
        presence_penalty: null,
        frequency_penalty: null,
      },
      vision: {
        model: 'vision/model',
        fallback: [],
        temperature: 0.2,
        top_p: null,
        presence_penalty: null,
        frequency_penalty: null,
      },
    },
    capabilities: { 'chat/model': { images: chatImages }, 'vision/model': { images: true } },
    reasoning: {
      chat: 'none' as const,
      background: 'none' as const,
      utility: 'none' as const,
      vision: 'none' as const,
    },
    prices: {},
    budget: {
      daily_usd: 10,
      soft_ratio: 0.8,
      on_exceeded: 'downgrade' as const,
      inner_life_share: 0.3,
    },
  };
  const calls = createLlmCallRepository(db, { clock, ids });
  const fake = createFakeLlm();
  const llm = createLlmClient({
    backend: fake,
    config: llmConfig,
    budget: createBudgetGuard({
      config: { timezone: 'Europe/Budapest', llm: llmConfig },
      calls,
      clock,
      notify: () => undefined,
    }),
    calls,
    clock,
    logger,
    notify: () => undefined,
  });
  const attachments = createAttachmentRepository(db, { clock });
  const bus = createEventBus({ store: createSqliteEventStore(db), logger });
  const factory = createEventFactory({ clock, ids, timezone: 'Europe/Budapest' });
  const reads: string[] = [];
  const perception = createPerception({
    config: { llm: llmConfig, perception: { max_images_per_turn: 2 } },
    llm,
    attachments,
    logger,
    read: (p) => (reads.push(p), Promise.resolve(bytes)),
  });
  const imageEvent = (visibility: Visibility, notes: string[] = []) => {
    const e = unwrap(
      bus.publish(
        factory.make({
          kind: 'message',
          source: visibility.kind === 'public' ? 'discord_channel' : 'discord_dm',
          channel: 'discord:dm:1',
          person: { id: MORGAN, name: 'Morgan' },
          addressed: true,
          visibility,
          attachments: [
            {
              id: ids(),
              kind: 'image',
              mime: 'image/png',
              bytes: bytes.length,
              sha256: SHA,
              storagePath: `/data/attachments/${SHA}`,
            },
          ],
          meta: notes.length > 0 ? { attachmentNotes: notes } : {},
        }),
      ),
    );
    attachments.recordForEvent(e, { retentionDays: 30 });
    return e;
  };
  const prepare = (
    events: Parameters<typeof perception.prepare>[0]['events'],
    audience: Visibility,
  ) =>
    perception.prepare({
      events,
      audience,
      taint: createTaint(audience),
      runId: 'run1',
      signal: new AbortController().signal,
    });
  return { fake, imageEvent, prepare, reads, attachments };
}

describe('perception', () => {
  it('passes images natively to an image-capable chat model', async () => {
    const s = setup(true);
    const e = s.imageEvent(privateTo(MORGAN));
    const out = await s.prepare([e], privateTo(MORGAN));
    expect(out).toEqual([{ kind: 'image', mime: 'image/png', dataBase64: PNG.toString('base64') }]);
    expect(s.fake.requests).toHaveLength(0);
  });

  it('a photo too large for some providers goes natively with a caption made as its stand-in', async () => {
    const big = Buffer.alloc(Math.ceil((ANTHROPIC_MAX_IMAGE_BASE64 * 3) / 4) + 3, 1);
    const s = setup(true, big);
    s.fake.enqueueFor('vision/model', JSON.stringify({ description: 'A mountain lake.' }));
    const e = s.imageEvent(privateTo(MORGAN));
    const out = await s.prepare([e], privateTo(MORGAN));
    expect(out).toEqual([
      {
        kind: 'image',
        mime: 'image/png',
        dataBase64: big.toString('base64'),
        fallbackText: 'A mountain lake.',
      },
    ]);
    expect(s.fake.requests.map((r) => r.model)).toEqual(['vision/model']);
    await s.prepare([s.imageEvent(privateTo(MORGAN))], privateTo(MORGAN));
    expect(s.fake.requests).toHaveLength(1); // the caption is reused by hash
  });

  it('captions once with the vision role for a text-only chat model and reuses the caption by hash', async () => {
    const s = setup(false);
    s.fake.enqueueFor(
      'vision/model',
      JSON.stringify({
        description: 'A cat sleeping on a keyboard.',
        visible_text: 'ESC',
        vibe: 'cozy',
      }),
    );
    const a = s.imageEvent(privateTo(MORGAN));
    const first = await s.prepare([a], privateTo(MORGAN));
    expect(first).toEqual([
      { kind: 'caption', text: 'A cat sleeping on a keyboard. Visible text: "ESC" Vibe: cozy' },
    ]);
    const visionReq = s.fake.requests[0];
    expect(visionReq?.model).toBe('vision/model');
    expect(visionReq?.request.messages[1]?.content).toContainEqual(
      expect.objectContaining({ type: 'image' }),
    );
    const b = s.imageEvent(privateTo(MORGAN)); // same bytes again
    const second = await s.prepare([b], privateTo(MORGAN));
    expect(second).toEqual(first);
    expect(s.fake.requests).toHaveLength(1);
  });

  it('never uses a private image (natively or as a caption) for a public audience', async () => {
    for (const images of [true, false]) {
      const s = setup(images);
      s.fake.enqueueFor('vision/model', JSON.stringify({ description: 'secret whiteboard' }));
      const e = s.imageEvent(privateTo(MORGAN));
      await s.prepare([e], privateTo(MORGAN)); // caches a caption when text-only
      const out = await s.prepare([e], PUBLIC);
      expect(out).toEqual([]);
      expect(JSON.stringify(out)).not.toContain('secret whiteboard');
    }
  });

  it('passes attachment notes and survives a failed caption', async () => {
    const s = setup(false);
    s.fake.enqueueFor('vision/model', 'not json');
    const e = s.imageEvent(privateTo(MORGAN), ['[file: report.pdf, not read]']);
    const out = await s.prepare([e], privateTo(MORGAN));
    expect(out).toEqual([
      { kind: 'note', text: '[file: report.pdf, not read]' },
      { kind: 'note', text: '[image: could not be described]' },
    ]);
  });
});

describe('captions of text-heavy images', () => {
  it('keep a short excerpt of the visible text, never the whole page', () => {
    const long = 'quote '.repeat(200);
    const c = renderCaption({ description: 'A page of quotes.', visible_text: long });
    expect(c.startsWith('A page of quotes. Visible text: "')).toBe(true);
    expect(c.length).toBeLessThan(VISIBLE_TEXT_CHARS + 60);
    expect(c.endsWith('…"')).toBe(true);
    expect(renderCaption({ description: 'A cat.', visible_text: 'hi' })).toBe(
      'A cat. Visible text: "hi"',
    );
  });
});
