import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { personaSync, resolvePersonaSource } from '../src/persona-sync.js';

const root = join(import.meta.dirname, '..', '..', '..');
const dirs: string[] = [];
const temp = (): string => {
  const d = mkdtempSync(join(tmpdir(), 'persona-sync-'));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** A checkout like the private instance repository: `<checkout>/persona/*`. */
function checkout(): { repo: string; persona: string } {
  const repo = temp();
  const persona = join(repo, 'persona');
  cpSync(join(root, 'persona'), persona, { recursive: true });
  return { repo, persona };
}

function deps(answer: boolean) {
  const lines: string[] = [];
  const asked: string[] = [];
  return {
    lines,
    asked,
    d: {
      out: (l: string) => lines.push(l),
      confirm: (q: string) => {
        asked.push(q);
        return Promise.resolve(answer);
      },
      diff: (_old: string | undefined, _new: string, label: string) => `--- ${label}`,
    },
  };
}

describe('yukictl persona sync (README, Persona)', () => {
  it('finds <checkout>/persona, or takes the path itself', () => {
    const { repo, persona } = checkout();
    expect(resolvePersonaSource(repo)).toBe(persona);
    expect(resolvePersonaSource(persona)).toBe(persona);
  });

  it('shows what changes, asks, installs 0644; files only on the server are kept', async () => {
    const { repo, persona } = checkout();
    const dest = temp();
    cpSync(join(root, 'persona'), dest, { recursive: true });
    writeFileSync(join(persona, 'voice.md'), 'Be brief.\n');
    writeFileSync(join(dest, 'notes.md'), 'server only\n');
    const t = deps(true);
    expect(await personaSync(repo, dest, { yes: false, checkOnly: false }, t.d)).toBe(0);
    expect(t.lines).toContain('changed: voice.md');
    expect(t.lines).toContain(`--- ${join(dest, 'voice.md')}`);
    expect(t.lines).toContain(`kept (only in ${dest}): notes.md`);
    expect(t.asked).toEqual([`Install 1 file(s) to ${dest}?`]);
    expect(readFileSync(join(dest, 'voice.md'), 'utf8')).toBe('Be brief.\n');
    expect(statSync(join(dest, 'voice.md')).mode & 0o777).toBe(0o644);
    expect(readFileSync(join(dest, 'notes.md'), 'utf8')).toBe('server only\n');
  });

  it('a no installs nothing; an unchanged persona needs no question', async () => {
    const { repo, persona } = checkout();
    const dest = temp();
    cpSync(join(root, 'persona'), dest, { recursive: true });
    const same = deps(true);
    expect(await personaSync(repo, dest, { yes: false, checkOnly: false }, same.d)).toBe(0);
    expect(same.asked).toEqual([]);
    expect(same.lines).toContain(`${dest} is up to date`);

    writeFileSync(join(persona, 'lore.md'), '# Lore\n\n1. New.\n');
    const no = deps(false);
    expect(await personaSync(repo, dest, { yes: false, checkOnly: false }, no.d)).toBe(1);
    expect(no.lines).toContain('Nothing installed.');
    expect(readFileSync(join(dest, 'lore.md'), 'utf8')).not.toContain('New.');
  });

  it('refuses a persona that would not load: missing file, bad expressions, unknown tool', async () => {
    const { repo, persona } = checkout();
    const dest = temp();
    rmSync(join(persona, 'rules.md'));
    writeFileSync(join(persona, 'expressions.yaml'), 'moods: { nope: 1 }\n');
    writeFileSync(join(persona, 'voice.md'), 'Always call `set_reminder` first.\n');
    const t = deps(true);
    expect(await personaSync(repo, dest, { yes: true, checkOnly: false }, t.d)).toBe(1);
    const out = t.lines.join('\n');
    expect(out).toContain('would not load');
    expect(out).toContain('rules.md');
    expect(out).toContain('no tool called set_reminder');
    expect(t.asked).toEqual([]);
  });

  it('checks appearance.md when present: its length and the tools it names', async () => {
    const { repo, persona } = checkout();
    writeFileSync(join(persona, 'appearance.md'), '# Appearance\n\nSilver hair.\n');
    const ok = deps(true);
    expect(await personaSync(repo, temp(), { yes: true, checkOnly: true }, ok.d)).toBe(0);
    writeFileSync(join(persona, 'appearance.md'), `${'a'.repeat(13_000)}\nAsk \`set_outfit\`.\n`);
    const bad = deps(true);
    expect(await personaSync(repo, temp(), { yes: true, checkOnly: true }, bad.d)).toBe(1);
    const out = bad.lines.join('\n');
    expect(out).toContain('appearance.md');
    expect(out).toContain('too long');
    expect(out).toContain('no tool called set_outfit');
  });

  it('check validates only; symlinks and other files are skipped, never followed', async () => {
    const { repo, persona } = checkout();
    const outside = temp();
    writeFileSync(join(outside, 'secret.md'), 'TOKEN');
    symlinkSync(join(outside, 'secret.md'), join(persona, 'linked.md'));
    mkdirSync(join(persona, 'modes'));
    const dest = temp();
    const t = deps(true);
    expect(await personaSync(repo, dest, { yes: true, checkOnly: true }, t.d)).toBe(0);
    expect(t.lines).toContain('skipped (not a persona file): linked.md');
    expect(t.lines).toContain('skipped (not a persona file): modes');
    expect(t.lines.at(-1)).toMatch(/: 6 file\(s\), ok$/);
  });
});
