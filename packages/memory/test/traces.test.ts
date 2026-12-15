import { existsSync, mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createFakeClock, createNullLogger } from '@yuki/kernel';
import { describe, expect, it } from 'vitest';
import { PUBLIC, createTraceStore, privateTo, type RunTrace } from '../src/index.js';

const OWNER = 'discord:1';
const TAYLOR = 'discord:2';

function setup(retentionDays = 14) {
  const clock = createFakeClock('2026-12-12T10:00:00Z');
  const dir = join(mkdtempSync(join(tmpdir(), 'yuki-traces-')), 'traces');
  const store = createTraceStore({ dir, retentionDays, clock, logger: createNullLogger() });
  const trace = (
    runId: string,
    visibility: RunTrace['visibility'],
    createdAt = clock.now().toISOString(),
  ): RunTrace => ({
    schemaVersion: 1,
    runId,
    createdAt,
    lane: 'discord:dm:2',
    kind: 'chat',
    purpose: 'reply',
    visibility,
    llm: [],
    tools: [
      {
        name: 'web_fetch',
        arguments: '{}',
        ok: true,
        result: 'x'.repeat(30_000),
        truncated: false,
      },
    ],
  });
  return { clock, dir, store, trace };
}

describe('trace store', () => {
  it('stores gzip JSON per day and caps tool results', () => {
    const s = setup();
    s.store.write(s.trace('RUN1', PUBLIC));
    const file = join(s.dir, '2026-12-12', 'RUN1.json.gz');
    expect(existsSync(file)).toBe(true);
    expect(readFileSync(file).subarray(0, 2)).toEqual(Buffer.from([0x1f, 0x8b])); // gzip
    const t = s.store.read('RUN1', { kind: 'operator' });
    expect(t?.tools[0]?.truncated).toBe(true);
    expect(t?.tools[0]?.result.length).toBeLessThan(20_100);
  });

  it('a private trace is readable by the operator and its audience only', () => {
    const s = setup();
    s.store.write(s.trace('PRIV', privateTo(TAYLOR)));
    expect(s.store.read('PRIV', { kind: 'operator' })?.runId).toBe('PRIV');
    expect(s.store.read('PRIV', privateTo(TAYLOR))?.runId).toBe('PRIV');
    expect(s.store.read('PRIV', PUBLIC)).toBeUndefined();
    expect(s.store.read('PRIV', privateTo(OWNER))).toBeUndefined();
    expect(s.store.read('PRIV', privateTo(OWNER, TAYLOR))).toBeUndefined();
  });

  it('amend merges fields but never the visibility', () => {
    const s = setup();
    s.store.write(s.trace('RUN2', privateTo(OWNER)));
    s.store.amend('RUN2', {
      delivery: { status: 'delivered', text: 'hi', at: '2026-12-12T10:00:01Z' },
    });
    const t = s.store.read('RUN2', { kind: 'operator' });
    expect(t?.delivery?.status).toBe('delivered');
    expect(t?.visibility).toEqual(privateTo(OWNER));
  });

  it('retention deletes day folders older than the setting', () => {
    const s = setup(14);
    s.store.write(s.trace('OLD', PUBLIC, '2026-11-27T10:00:00Z'));
    s.store.write(s.trace('EDGE', PUBLIC, '2026-11-28T10:00:00Z'));
    s.store.write(s.trace('NEW', PUBLIC));
    expect(s.store.prune()).toBe(1);
    expect(readdirSync(s.dir).sort()).toEqual(['2026-11-28', '2026-12-12']);
    expect(s.store.read('OLD', { kind: 'operator' })).toBeUndefined();
    expect(s.store.read('NEW', { kind: 'operator' })).toBeDefined();
  });

  it('refuses ids that could leave the folder', () => {
    const s = setup();
    s.store.write(s.trace('../evil', PUBLIC));
    expect(existsSync(join(s.dir, '..', 'evil.json.gz'))).toBe(false);
    expect(s.store.read('../evil', { kind: 'operator' })).toBeUndefined();
  });
});

describe('trace schema', () => {
  it('reads files written before the field was renamed (version → schemaVersion)', async () => {
    const { mkdirSync, writeFileSync } = await import('node:fs');
    const { gzipSync } = await import('node:zlib');
    const s = setup();
    const { schemaVersion: _v, ...rest } = s.trace('OLD1', PUBLIC);
    mkdirSync(join(s.dir, '2026-12-12'), { recursive: true });
    writeFileSync(
      join(s.dir, '2026-12-12', 'OLD1.json.gz'),
      gzipSync(JSON.stringify({ version: 1, ...rest })),
    );
    expect(s.store.read('OLD1', { kind: 'operator' })?.schemaVersion).toBe(1);
    expect(s.store.exists('OLD1')).toBe(true);
    expect(s.store.exists('NOPE')).toBe(false);
  });
});
