import { describe, expect, it } from 'vitest';
import { applyPersonaEdits, parseProposalBody } from '../src/index.js';

describe('persona proposals', () => {
  const rules = '1. Be honest.\n\n2. Be kind.\n';

  it('applies exact edits in order and appends with an empty find', () => {
    const r = applyPersonaEdits(rules, [
      { find: 'Be kind.', replace: 'Be kind, also to yourself.' },
      { find: '', replace: '3. Admit mistakes.' },
    ]);
    expect(r).toEqual({
      ok: true,
      value: '1. Be honest.\n\n2. Be kind, also to yourself.\n\n3. Admit mistakes.\n',
    });
  });

  it('refuses a missing or ambiguous find, so an old proposal never lands in the wrong place', () => {
    expect(applyPersonaEdits(rules, [{ find: 'Be rude.', replace: 'x' }])).toMatchObject({
      ok: false,
      error: { code: 'edit_not_found' },
    });
    expect(applyPersonaEdits(rules, [{ find: 'Be ', replace: 'x' }])).toMatchObject({
      ok: false,
      error: { code: 'edit_ambiguous' },
    });
  });

  it('parses stored bodies; free-text proposals are not_structured', () => {
    expect(parseProposalBody(JSON.stringify({ edits: [{ find: 'a', replace: 'b' }] }))).toEqual({
      ok: true,
      value: [{ find: 'a', replace: 'b' }],
    });
    expect(parseProposalBody('+ be kind')).toMatchObject({ ok: false, error: { code: 'not_structured' } });
  });
});
