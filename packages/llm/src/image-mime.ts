/**
 * The image type that image bytes really are, read from their first bytes (PNG, JPEG, GIF,
 * WebP), or undefined when they are none of these. A chat platform reports the type from the
 * file name, which can be wrong (a JPEG saved as `.png`); some providers reject an image
 * whose declared type does not match its bytes.
 */
export function sniffImageMime(dataBase64: string): string | undefined {
  // 16 base64 characters decode to the 12 bytes the signatures need.
  const head = Buffer.from(dataBase64.slice(0, 16), 'base64');
  const at = (i: number): number => head[i] ?? -1;
  const ascii = (from: number, to: number): string => head.subarray(from, to).toString('latin1');
  if (at(0) === 0x89 && ascii(1, 4) === 'PNG') return 'image/png';
  if (at(0) === 0xff && at(1) === 0xd8 && at(2) === 0xff) return 'image/jpeg';
  if (ascii(0, 4) === 'GIF8') return 'image/gif';
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'image/webp';
  return undefined;
}

/** Image types Anthropic models accept. */
export const ANTHROPIC_IMAGE_MIMES: readonly string[] = [
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
];

/** Anthropic's limit for one image, which it applies to the base64 text. */
export const ANTHROPIC_MAX_IMAGE_BASE64 = 5 * 1024 * 1024;
