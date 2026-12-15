import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = join(import.meta.dirname, '..');
const changelog = readFileSync(join(root, 'CHANGELOG.md'), 'utf8');
const parsed: unknown = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const pkg = {
  version:
    typeof parsed === 'object' &&
    parsed !== null &&
    'version' in parsed &&
    typeof parsed.version === 'string'
      ? parsed.version
      : '',
};

/** Version headings of the changelog, newest first (`## [x.y.z] - YYYY-MM-DD`). */
const released = [...changelog.matchAll(/^## \[(\d+\.\d+\.\d+)\] - \d{4}-\d{2}-\d{2}$/gm)].map(
  (m) => m[1],
);

describe('versioning (README, Versioning and releases)', () => {
  it('the package version is a semantic version', () => {
    expect(pkg.version).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it('the changelog has an Unreleased section first', () => {
    const first = /^## \[(.+?)\]/m.exec(changelog);
    expect(first?.[1]).toBe('Unreleased');
  });

  it('the newest changelog release is the package version (the release job checks the tag)', () => {
    expect(released[0]).toBe(pkg.version);
  });

  it('every release has a compare link', () => {
    for (const v of released) expect(changelog).toContain(`[${String(v)}]: https://`);
  });
});
