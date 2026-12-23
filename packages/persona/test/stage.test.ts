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

  it('refuses an unknown mood, face or gesture and a weight outside 0–1', () => {
    for (const text of [
      'moods: { furious: {} }\n',
      'baseline: { face: { grin: 0.5 } }\n',
      'gestures: { dab: { probability: 0.5 } }\n',
      'baseline: { gesture_rate: 2 }\n',
      'baseline: { blink_seconds: [6, 2] }\n',
    ]) {
      const r = loadStageProfile(dir(text));
      expect(r.ok, text).toBe(false);
      if (!r.ok) expect(r.error.message).toMatch(/^stage\.yaml: /);
    }
  });

  it('loads the example persona file', () => {
    const r = loadStageProfile(join(import.meta.dirname, '../../../persona'));
    expect(r.ok ? 'ok' : r.error.message).toBe('ok');
  });
});
