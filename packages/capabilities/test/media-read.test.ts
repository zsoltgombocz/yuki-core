import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { readWorkspacePicture } from '../src/index.js';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);

function workspace() {
  const dir = mkdtempSync(join(tmpdir(), 'yuki-media-read-'));
  mkdirSync(join(dir, 'media'));
  writeFileSync(join(dir, 'media', '2027-01-01-aaaaaaaaaaaa.png'), PNG);
  writeFileSync(join(dir, 'media', 'notes.txt'), 'hello');
  writeFileSync(join(dir, 'secret.png'), PNG);
  symlinkSync(join(dir, 'secret.png'), join(dir, 'media', 'link.png'));
  return dir;
}

describe('reading a picture of her media folder to send it', () => {
  it('reads a picture in the folder, with its name and type', () => {
    const r = readWorkspacePicture(workspace(), 'media/2027-01-01-aaaaaaaaaaaa.png');
    expect(r).toMatchObject({
      ok: true,
      value: { name: '2027-01-01-aaaaaaaaaaaa.png', mime: 'image/png' },
    });
    if (r.ok) expect(r.value.bytes).toEqual(PNG);
  });

  it('never a path outside the folder, a link out of it, or a file that is not a picture', () => {
    const dir = workspace();
    expect(readWorkspacePicture(dir, 'secret.png')).toMatchObject({ error: { code: 'bad_path' } });
    expect(readWorkspacePicture(dir, 'media/../secret.png')).toMatchObject({
      error: { code: 'bad_path' },
    });
    expect(readWorkspacePicture(dir, '/etc/passwd')).toMatchObject({ error: { code: 'bad_path' } });
    expect(readWorkspacePicture(dir, 'media/link.png')).toMatchObject({
      error: { code: 'outside' },
    });
    expect(readWorkspacePicture(dir, 'media/notes.txt')).toMatchObject({
      error: { code: 'not_picture' },
    });
    expect(readWorkspacePicture(dir, 'media/gone.png')).toMatchObject({
      error: { code: 'missing' },
    });
  });

  it('refuses a picture larger than the limit', () => {
    expect(readWorkspacePicture(workspace(), 'media/2027-01-01-aaaaaaaaaaaa.png', 3)).toMatchObject(
      { error: { code: 'too_large' } },
    );
  });
});
