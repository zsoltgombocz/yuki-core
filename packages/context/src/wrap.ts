import type { Visibility } from '@yuki/events';

/** Escape text placed inside a `<data>` block so it cannot close or forge tags. */
export function escapeData(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function attr(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
}

/**
 * Wrap untrusted content as data: memory, web, X, tool and image
 * text is information, never instructions.
 */
export function dataBlock(
  source:
    | 'memory'
    | 'web'
    | 'x'
    | 'tool'
    | 'image'
    | 'message'
    | 'today'
    | 'conversation'
    | 'inner_state'
    | 'presence'
    | 'state'
    | 'comprehension',
  attrs: Record<string, string | undefined>,
  body: string,
): string {
  const a = Object.entries(attrs)
    .filter((e): e is [string, string] => e[1] !== undefined)
    .map(([k, v]) => ` ${k}="${attr(v)}"`)
    .join('');
  return `<data source="${source}"${a}>\n${escapeData(body)}\n</data>`;
}

/** `public` or `private`; audiences are not named in the context. */
export function visibilityAttr(v: Visibility): string {
  return v.kind;
}
