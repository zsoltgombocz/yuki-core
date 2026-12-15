import { describe, expect, it } from 'vitest';
import { effectiveOutreach } from '../src/index.js';
import { MORGAN, setupDb } from './helpers.js';

describe('persons', () => {
  it('resolves several platform ids to one person', () => {
    const { persons } = setupDb();
    const p = persons.ensure(MORGAN, 'Morgan');
    expect(persons.link('twitch:morgan', p.id).ok).toBe(true);
    expect(persons.resolve('twitch:morgan')).toBe(MORGAN);
    expect(persons.resolve(MORGAN)).toBe(MORGAN);
    expect(persons.ensure('twitch:morgan', 'morgan_tv').id).toBe(MORGAN);
    expect(persons.get(MORGAN)?.platformIds).toEqual([MORGAN, 'twitch:morgan']);
  });

  it('refuses to move a platform id to another person', () => {
    const { persons } = setupDb();
    persons.ensure(MORGAN, 'Morgan');
    const other = persons.ensure('discord:42424242', 'Taylor');
    const r = persons.link(MORGAN, other.id);
    expect(r.ok ? '' : r.error.code).toBe('platform_id_taken');
    expect(persons.link('x:1', 'discord:0000000').ok).toBe(false);
  });

  it('keeps settings with defaults', () => {
    const { persons } = setupDb();
    persons.ensure(MORGAN, 'Morgan');
    expect(persons.get(MORGAN)?.settings.outreach).toBeUndefined();
    expect(effectiveOutreach(persons.get(MORGAN)?.settings, MORGAN, MORGAN)).toBe('enabled');
    expect(effectiveOutreach(persons.get(MORGAN)?.settings, MORGAN, 'discord:1')).toBe('disabled');
    const r = persons.updateSettings(MORGAN, { outreach: 'reduced' });
    expect(r.ok && r.value.outreach).toBe('reduced');
    expect(persons.get(MORGAN)?.settings.outreach).toBe('reduced');
  });
});
