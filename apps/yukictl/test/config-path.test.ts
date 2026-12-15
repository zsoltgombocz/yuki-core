import { describe, expect, it } from 'vitest';
import { LOCAL_CONFIG, PRODUCTION_CONFIG, resolveConfigPath } from '../src/config-path.js';

const cwd = '/repo';
const local = `${cwd}/${LOCAL_CONFIG}`;

describe('yukictl config path', () => {
  it('--config wins, relative to the working directory', () => {
    expect(resolveConfigPath('config/dev.yaml', { YUKI_CONFIG: '/x.yaml' }, cwd, () => true)).toBe(
      '/repo/config/dev.yaml',
    );
  });
  it('then $YUKI_CONFIG', () => {
    expect(resolveConfigPath(undefined, { YUKI_CONFIG: 'c.yaml' }, cwd, () => true)).toBe(
      '/repo/c.yaml',
    );
  });
  it('then the production config when it exists (/etc/yuki)', () => {
    expect(resolveConfigPath(undefined, {}, cwd, (p) => p === PRODUCTION_CONFIG)).toBe(
      PRODUCTION_CONFIG,
    );
  });
  it('then config/local.yaml for local development', () => {
    expect(resolveConfigPath(undefined, {}, cwd, (p) => p === local)).toBe(local);
  });
  it('with neither, the production path so the error names it', () => {
    expect(resolveConfigPath(undefined, {}, cwd, () => false)).toBe(PRODUCTION_CONFIG);
  });
});
