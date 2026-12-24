import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_MOOD_TONES,
  DEFAULT_VOICE_STYLE,
  SPEECH_STYLE_FILE,
  loadVoiceStyle,
  voiceInstructions,
} from '../src/index.js';

const dir = (yaml?: string): string => {
  const d = mkdtempSync(join(tmpdir(), 'voice-'));
  if (yaml !== undefined) writeFileSync(join(d, SPEECH_STYLE_FILE), yaml);
  return d;
};

describe('her speaking style', () => {
  it('without speech.yaml: the built-in tone of each mood and no base', () => {
    expect(loadVoiceStyle(dir())).toEqual({ ok: true, value: DEFAULT_VOICE_STYLE });
    expect(voiceInstructions(DEFAULT_VOICE_STYLE, 'sad')).toBe(DEFAULT_MOOD_TONES.sad);
    expect(voiceInstructions(DEFAULT_VOICE_STYLE, null)).toBeNull();
    expect(voiceInstructions(DEFAULT_VOICE_STYLE, 'not-a-mood')).toBeNull();
  });

  it('speech.yaml sets a base for every line and replaces the moods it names', () => {
    const r = loadVoiceStyle(
      dir('base: Lazy, smug, soft-spoken.\nmoods:\n  teasing: Drawn-out and mocking.\n'),
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(voiceInstructions(r.value, 'teasing')).toBe(
      'Lazy, smug, soft-spoken. Drawn-out and mocking.',
    );
    expect(voiceInstructions(r.value, 'happy')).toBe(
      `Lazy, smug, soft-spoken. ${DEFAULT_MOOD_TONES.happy}`,
    );
    expect(voiceInstructions(r.value, undefined)).toBe('Lazy, smug, soft-spoken.');
  });

  it('a broken or unknown file is an error, not a guess', () => {
    expect(loadVoiceStyle(dir('moods:\n  grumpy: Low.\n')).ok).toBe(false);
    expect(loadVoiceStyle(dir('base: [unclosed')).ok).toBe(false);
    expect(loadVoiceStyle(dir(`base: ${'x'.repeat(400)}\n`)).ok).toBe(false);
  });
});
