import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { loadConfig } from '@yuki/kernel';
import { describe, expect, it } from 'vitest';

const root = resolve(import.meta.dirname, '../../..');
const script = join(root, 'deploy/configure.mjs');
const example = join(root, 'config/example.yaml');

/** Run deploy/configure.mjs with the installer's answers. */
function configure(
  env: Record<string, string>,
): Promise<{ code: number; stderr: string; out: string }> {
  const out = join(mkdtempSync(join(tmpdir(), 'cfg-')), 'config.yaml');
  return new Promise((done) => {
    execFile(
      'node',
      [script, example, out],
      { env: { PATH: process.env.PATH ?? '', ...env } },
      (e, _stdout, stderr) => {
        done({ code: e ? (typeof e.code === 'number' ? e.code : 1) : 0, stderr, out });
      },
    );
  });
}

const ANSWERS = {
  YUKI_OWNER_ID: '123456789012345678',
  YUKI_OWNER_NAME: 'Teszt',
  YUKI_TIMEZONE: 'Europe/Budapest',
  YUKI_LOG_CHANNEL: '987654321098765432',
};

describe('install.sh first settings (deploy/configure.mjs)', () => {
  it('writes a valid config from the answers: DMs only, no secrets, web search off without a key', async () => {
    const r = await configure(ANSWERS);
    expect(r.stderr).toBe('');
    expect(r.code).toBe(0);
    expect(statSync(r.out).mode & 0o777).toBe(0o640);
    const text = readFileSync(r.out, 'utf8');
    expect(text).not.toMatch(/sk-|token:/i);
    const loaded = loadConfig(r.out, { env: {} });
    if (!loaded.ok) throw new Error(loaded.error.message);
    const c = loaded.value.config;
    expect(c.owner).toEqual({ person_id: 'discord:123456789012345678', display_name: 'Teszt' });
    expect(c.timezone).toBe('Europe/Budapest');
    expect(c.discord.dm).toMatchObject({ allowed: 'owner_only', allowlist: [] });
    expect(c.discord.dm.redirect_channel_id).toBeUndefined();
    expect(c.discord.channels).toEqual([]);
    expect(c.discord.log_channel_id).toBe('987654321098765432');
    expect(c.tools.web_search.provider).toBe('none');
    expect(c.slowloop.backup.targets).toEqual([]);
    expect(c.paths.persona_dir).toBe('/etc/yuki/persona');
    // The example's reply model (Haiku-class, Gemma as fallback).
    expect(c.llm.roles.chat.model).toBe('anthropic/claude-haiku-5.5');
  });

  it('adds a restic target and keeps web search when keys were given', async () => {
    const r = await configure({
      ...ANSWERS,
      YUKI_WEB_SEARCH: '1',
      YUKI_RESTIC_REPO: 'rest:https://backup.example:8000/yuki/',
      YUKI_RESTIC_REST: '1',
    });
    expect(r.code).toBe(0);
    const loaded = loadConfig(r.out, { env: {} });
    if (!loaded.ok) throw new Error(loaded.error.message);
    expect(loaded.value.config.tools.web_search.provider).toBe('tavily');
    expect(loaded.value.config.slowloop.backup.targets).toEqual([
      expect.objectContaining({
        name: 'main',
        repository: 'rest:https://backup.example:8000/yuki/',
        password_env: 'RESTIC_PASSWORD',
        credentials_env: 'RESTIC_REST_CREDENTIALS',
      }),
    ]);
  });

  it('refuses ids that are not Discord ids', async () => {
    expect((await configure({ ...ANSWERS, YUKI_OWNER_ID: 'morgan' })).code).toBe(2);
    expect((await configure({ ...ANSWERS, YUKI_LOG_CHANNEL: '' })).code).toBe(2);
  });
});
