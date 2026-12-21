import { describe, expect, it } from 'vitest';
import { withoutPresence } from '../src/index.js';

describe('presence is never kept in a trace', () => {
  it('blanks the presence data block and nothing else', () => {
    const text =
      'Taylor: hi\n<data source="presence">\nTaylor: playing Stardew Valley\n</data>\nWhat they are doing right now.';
    const kept = withoutPresence(text);
    expect(kept).not.toContain('Stardew');
    expect(kept).toContain('<data source="presence">[not kept]</data>');
    expect(kept).toContain('Taylor: hi');
  });
});
