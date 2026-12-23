import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = join(import.meta.dirname, '..');

/** Packages and apps the workspace must have. */
const REQUIRED = [
  'packages/kernel',
  'packages/events',
  'packages/orchestrator',
  'packages/memory',
  'packages/context',
  'packages/llm',
  'packages/agent',
  'packages/perception',
  'packages/persona',
  'packages/slowloop',
  'packages/adapters-discord',
  'packages/outputs',
  'packages/stage',
  'packages/activity-log',
  'packages/observability',
  'packages/migrate-hermes',
  'apps/daemon',
  'apps/shd',
  'apps/yukictl',
] as const;

describe('workspace layout', () => {
  it.each(REQUIRED)('%s exists with a public index.ts', (dir) => {
    const pkgPath = join(root, dir, 'package.json');
    expect(existsSync(pkgPath)).toBe(true);
    expect(existsSync(join(root, dir, 'src', 'index.ts'))).toBe(true);
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { name: string };
    expect(pkg.name).toMatch(/^@yuki\//);
  });

  it.each(REQUIRED)('%s exports its package name', async (dir) => {
    const mod = (await import(join(root, dir, 'src', 'index.ts'))) as { PACKAGE_NAME?: string };
    expect(mod.PACKAGE_NAME).toMatch(/^@yuki\//);
  });
});
