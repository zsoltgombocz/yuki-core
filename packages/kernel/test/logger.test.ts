import { describe, expect, it } from 'vitest';
import { REDACTED, createLogger, redactDeep, redactSecrets } from '../src/index.js';

function capture(): {
  lines: () => Record<string, unknown>[];
  raw: () => string;
  write: (s: string) => void;
} {
  const chunks: string[] = [];
  return {
    write: (s) => chunks.push(s),
    raw: () => chunks.join(''),
    lines: () =>
      chunks
        .join('')
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l) as Record<string, unknown>),
  };
}

const OPENROUTER_KEY = 'sk-or-v1-0123456789abcdef0123456789abcdef';
const DISCORD_TOKEN = 'MTAwMDAwMDAwMDAwMDAwMDAwMQ.GabcDE.abcdefghijklmnopqrstuvwxyz0123456789AB';

describe('logger redaction', () => {
  it('redacts values of keys matching token|key|secret|password at any depth', () => {
    const out = capture();
    const log = createLogger({ destination: out });
    log.info(
      {
        token: 'plain-value',
        apiKey: 'abc',
        nested: { clientSecret: 'shh', list: [{ PASSWORD: 'pw' }], ok: 'visible' },
        input_tokens: 1234,
      },
      'hello',
    );
    const [line] = out.lines();
    expect(line).toMatchObject({
      msg: 'hello',
      token: REDACTED,
      apiKey: REDACTED,
      nested: { clientSecret: REDACTED, list: [{ PASSWORD: REDACTED }], ok: 'visible' },
      input_tokens: 1234,
    });
  });

  it('redacts secret-shaped strings under any key and in messages', () => {
    const out = capture();
    const log = createLogger({ destination: out });
    log.warn(
      { detail: `header was Bearer ${OPENROUTER_KEY}`, body: DISCORD_TOKEN },
      `leaked ${OPENROUTER_KEY}`,
    );
    log.info(`token ${DISCORD_TOKEN} in a plain message`);
    const raw = out.raw();
    expect(raw).not.toContain(OPENROUTER_KEY);
    expect(raw).not.toContain(DISCORD_TOKEN);
    expect(raw).toContain(REDACTED);
  });

  it('redacts errors including their messages', () => {
    const out = capture();
    const log = createLogger({ destination: out });
    log.error({ err: new Error(`request failed with key ${OPENROUTER_KEY}`) }, 'boom');
    expect(out.raw()).not.toContain(OPENROUTER_KEY);
    expect(out.lines()[0]?.err).toMatchObject({ type: 'Error' });
  });

  it('keeps level labels and base fields', () => {
    const out = capture();
    createLogger({ destination: out, base: { service: 'yuki-core' } }).info('x');
    expect(out.lines()[0]).toMatchObject({ level: 'info', service: 'yuki-core', msg: 'x' });
  });
});

describe('redactSecrets', () => {
  it.each([
    ['openrouter', OPENROUTER_KEY],
    ['anthropic', 'sk-ant-api03-abcdefghijklmnopqrstuvwxyz'],
    ['discord', DISCORD_TOKEN],
    ['github', 'ghp_abcdefghijklmnopqrstuvwxyz0123456789'],
    ['tavily', 'tvly-abcdefghijklmnop1234'],
  ])('masks %s keys', (_name, secret) => {
    expect(redactSecrets(`x ${secret} y`)).toBe(`x ${REDACTED} y`);
  });

  it('leaves ordinary text alone', () => {
    const text = 'Yuki read an article about JWST exomoons at 08:14. sk-short stays.';
    expect(redactSecrets(text)).toBe(text);
  });

  it('handles circular structures', () => {
    const a: Record<string, unknown> = { name: 'a' };
    a.self = a;
    expect(redactDeep(a)).toEqual({ name: 'a', self: '[circular]' });
  });
});
