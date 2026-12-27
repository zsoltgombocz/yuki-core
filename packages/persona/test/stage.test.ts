import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DEFAULT_STAGE_PROFILE, loadStageProfile } from '../src/index.js';

const dir = (text?: string): string => {
  const d = mkdtempSync(join(tmpdir(), 'stage-'));
  if (text !== undefined) writeFileSync(join(d, 'stage.yaml'), text);
  return d;
};

describe('stage.yaml', () => {
  it('gives the built-in body language without the file', () => {
    const r = loadStageProfile(dir());
    expect(r.ok && r.value).toEqual(DEFAULT_STAGE_PROFILE);
  });

  it('puts the file over the defaults section by section', () => {
    const r = loadStageProfile(
      dir('baseline: { tempo: 1.2 }\nmoods:\n  sad: { face: { sad: 1 }, posture: slumped }\nsleep: false\n'),
    );
    if (!r.ok) throw new Error(r.error.message);
    expect(r.value.baseline.tempo).toBe(1.2);
    expect(r.value.baseline.blink_seconds).toEqual([2, 6]);
    expect(r.value.moods.sad).toEqual({ face: { sad: 1 }, posture: 'slumped', tempo: 1 });
    expect(r.value.moods.happy).toEqual(DEFAULT_STAGE_PROFILE.moods.happy);
    expect(r.value.sleep).toBe(false);
  });

  it('refuses an unknown mood or gesture, a face name that is not a name, and a weight outside 0–1', () => {
    for (const text of [
      'moods: { furious: {} }\n',
      'baseline: { face: { "../grin": 0.5 } }\n',
      `baseline: { face: { ${'a'.repeat(65)}: 0.5 } }\n`,
      'clips: { reading: [] }\n',
      `clips: { reading: [${Array.from({ length: 17 }, (_, i) => `c${String(i)}`).join(', ')}] }\n`,
      'gestures: { dab: { probability: 0.5 } }\n',
      'baseline: { gesture_rate: 2 }\n',
      'baseline: { blink_seconds: [6, 2] }\n',
    ]) {
      const r = loadStageProfile(dir(text));
      expect(r.ok, text).toBe(false);
      if (!r.ok) expect(r.error.message).toMatch(/^stage\.yaml: /);
    }
  });

  it("accepts any expression the model carries, a list of clips, and the cheer and tease gestures", () => {
    const r = loadStageProfile(
      dir(
        [
          'baseline: { face: { "Joy Bright": 0.4, halfLidded: 0.2 } }',
          'moods:',
          '  happy: { face: { cheek_puff: 0.6 }, posture: open }',
          'clips: { reading: [Reading, Reading 2], writing: Writing }',
          'gestures: { cheer: { probability: 0.9 }, tease: { probability: 0.1 } }',
          '',
        ].join('\n'),
      ),
    );
    if (!r.ok) throw new Error(r.error.message);
    expect(r.value.baseline.face).toEqual({ 'Joy Bright': 0.4, halfLidded: 0.2 });
    expect(r.value.moods.happy.face).toEqual({ cheek_puff: 0.6 });
    expect(r.value.clips).toEqual({ reading: ['Reading', 'Reading 2'], writing: 'Writing' });
    expect(r.value.gestures.cheer).toEqual({ probability: 0.9, cooldown_seconds: 20 });
    expect(r.value.gestures.tease.probability).toBe(0.1);
    expect(DEFAULT_STAGE_PROFILE.gestures.cheer).toBeDefined();
  });

  it('loads the example persona file', () => {
    const r = loadStageProfile(join(import.meta.dirname, '../../../persona'));
    expect(r.ok ? 'ok' : r.error.message).toBe('ok');
  });
});
