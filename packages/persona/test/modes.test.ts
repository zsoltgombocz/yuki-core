import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadExpressionModes, loadPersonaModes } from '../src/index.js';

describe('persona mode overlays', () => {
  it('reads mode-<name>.md with its optional examples; bad names and empty files are left out', () => {
    const dir = mkdtempSync(join(tmpdir(), 'modes-'));
    writeFileSync(join(dir, 'mode-stream.md'), '# Stream\nShort turns, banter.\n');
    writeFileSync(join(dir, 'mode-stream.examples.md'), '## greeting\nheyyy chat\n');
    writeFileSync(join(dir, 'mode-casual.md'), 'Relaxed.\n');
    writeFileSync(join(dir, 'mode-Bad Name.md'), 'x');
    writeFileSync(join(dir, 'mode-empty.md'), '   \n');
    const modes = loadPersonaModes(dir);
    expect(Object.keys(modes).sort()).toEqual(['casual', 'stream']);
    expect(modes.stream).toEqual({ overlay: '# Stream\nShort turns, banter.', examples: '## greeting\nheyyy chat' });
    expect(modes.casual?.examples).toBe('');
    expect(loadPersonaModes('/nonexistent')).toEqual({});
  });

  it('expression pools per mode override the base for the moods they name', () => {
    const dir = mkdtempSync(join(tmpdir(), 'modes-'));
    writeFileSync(
      join(dir, 'expressions.yaml'),
      'moods:\n  happy: { probability: 0.2, expressions: [":)"] }\n  playful: { probability: 0.1, expressions: [";)"] }\nmodes:\n  stream:\n    happy: { probability: 0.8 }\n',
    );
    const modes = loadExpressionModes(dir);
    expect(modes.stream?.happy).toEqual({ probability: 0.8, expressions: [':)'] });
    expect(modes.stream?.playful).toEqual({ probability: 0.1, expressions: [';)'] });
  });
});
