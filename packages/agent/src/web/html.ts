const ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  mdash: '—',
  ndash: '–',
  hellip: '…',
  rsquo: '’',
  lsquo: '‘',
  rdquo: '”',
  ldquo: '“',
};

function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, code: string) => {
    if (code.startsWith('#x') || code.startsWith('#X'))
      return safeChar(parseInt(code.slice(2), 16)) ?? m;
    if (code.startsWith('#')) return safeChar(parseInt(code.slice(1), 10)) ?? m;
    return ENTITIES[code.toLowerCase()] ?? m;
  });
}

function safeChar(n: number): string | undefined {
  return Number.isInteger(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : undefined;
}

/** Page title, if any. */
export function htmlTitle(html: string): string | undefined {
  const m = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  return m?.[1] ? decodeEntities(m[1]).replace(/\s+/g, ' ').trim() : undefined;
}

/**
 * Readable text from HTML: prefers `<article>`/`<main>`, drops scripts,
 * styles, navigation and other chrome, keeps paragraph breaks.
 */
export function htmlToText(html: string): string {
  let s = html.replace(/<!--[\s\S]*?-->/g, '');
  s = s.replace(
    /<(script|style|noscript|svg|template|iframe|head|nav|footer|header|aside|form)\b[\s\S]*?<\/\1\s*>/gi,
    ' ',
  );
  const main = /<(article|main)\b[^>]*>([\s\S]*?)<\/\1\s*>/i.exec(s);
  if (main?.[2] && main[2].replace(/<[^>]+>/g, '').trim().length > 200) s = main[2];
  s = s
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(
      /<\/(p|div|section|li|h[1-6]|tr|blockquote|pre|article|main|ul|ol|table)\s*>/gi,
      '\n\n',
    )
    .replace(/<li\b[^>]*>/gi, '- ')
    .replace(/<h([1-6])\b[^>]*>/gi, (_m, n: string) => `${'#'.repeat(Number(n))} `)
    .replace(/<[^>]+>/g, ' ');
  s = decodeEntities(s);
  return s
    .split('\n')
    .map((l) => l.replace(/[ \t\f\v\u00a0]+/g, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
