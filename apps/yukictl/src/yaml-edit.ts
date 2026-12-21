import {
  isCollection,
  isMap,
  isPair,
  isScalar,
  parseDocument,
  stringify,
  type Document,
  type Node as YamlNode,
} from 'yaml';

/** One edit of a YAML file: set a value at a path, or remove the key. */
export type YamlEdit =
  | { path: readonly (string | number)[]; value: unknown }
  | { path: readonly (string | number)[]; remove: true };

/** The flow-style text of a value (`[a, b]`, `{k: v}`, a scalar), quoted like `quote`. */
function inline(value: unknown, quote?: string): string {
  const type =
    quote === 'QUOTE_SINGLE' ? 'QUOTE_SINGLE' : quote === 'QUOTE_DOUBLE' ? 'QUOTE_DOUBLE' : 'PLAIN';
  return stringify(value, {
    collectionStyle: 'flow',
    flowCollectionPadding: false,
    lineWidth: 0,
    defaultStringType: type,
    defaultKeyType: 'PLAIN',
  }).trimEnd();
}

/** The start of the line holding `offset`. */
const lineStart = (text: string, offset: number): number => text.lastIndexOf('\n', offset - 1) + 1;

/**
 * Apply one edit by changing only the text it touches, so the rest of the
 * file (comments, key order, how each value is laid out) stays as it was:
 * a scalar or flow value is replaced in place, a new key is added as a line
 * at the end of its block map, a removed key's lines go. Undefined when the
 * edit needs a restructure this cannot do in place.
 */
function spliceEdit(text: string, doc: Document, edit: YamlEdit): string | undefined {
  const path = [...edit.path];
  const key = path.at(-1);
  if (key === undefined) return undefined;
  const parent = path.length === 1 ? doc.contents : doc.getIn(path.slice(0, -1), true);
  if (!isMap(parent) || parent.flow === true) return undefined;
  const pair = parent.items.find((p) => isScalar(p.key) && String(p.key.value) === String(key));

  if ('remove' in edit) {
    if (!isPair(pair) || !isScalar(pair.key) || pair.key.range == null) return undefined;
    const value = pair.value as YamlNode | null;
    const end = value?.range?.[2] ?? pair.key.range[2];
    // The comment lines right above the key describe it: they go with it.
    let from = lineStart(text, pair.key.range[0]);
    while (from > 0) {
      const prev = lineStart(text, from - 1);
      if (!text.slice(prev, from).trimStart().startsWith('#')) break;
      from = prev;
    }
    const nl = text.indexOf('\n', end - 1);
    const to = nl === -1 ? text.length : nl + 1;
    return text.slice(0, from) + text.slice(to);
  }

  if (isPair(pair)) {
    const node = pair.value as YamlNode | null;
    const range = node?.range;
    if (node === null || range == null) return undefined;
    const [start, valueEnd] = range;
    if (isScalar(node))
      return text.slice(0, start) + inline(edit.value, node.type) + text.slice(valueEnd);
    if (isCollection(node) && node.flow === true)
      return text.slice(0, start) + inline(edit.value) + text.slice(valueEnd);
    return undefined;
  }

  // A new key: a line after the map's last item, indented like its first key.
  const first = parent.items[0];
  if (!isPair(first) || !isScalar(first.key) || first.key.range == null) return undefined;
  const indent = first.key.range[0] - lineStart(text, first.key.range[0]);
  const last = parent.items.at(-1);
  const lastValue = isPair(last) ? (last.value as YamlNode | null) : null;
  const end =
    lastValue?.range?.[2] ?? (isPair(last) && isScalar(last.key) ? last.key.range?.[2] : undefined);
  if (end === undefined) return undefined;
  const nl = text.indexOf('\n', end - 1);
  const at = nl === -1 ? text.length : nl + 1;
  const line = `${' '.repeat(indent)}${String(key)}: ${inline(edit.value)}\n`;
  return text.slice(0, at) + (nl === -1 ? '\n' : '') + line + text.slice(at);
}

/**
 * Apply edits to a YAML file keeping it as it was everywhere else. Each edit
 * is spliced into the text where it can be; an edit that cannot (a key whose
 * parent does not exist yet, a block collection replaced) goes through the
 * YAML document, which keeps comments and key order but may lay out flow
 * collections differently.
 */
export function editYaml(text: string, edits: readonly YamlEdit[]): string {
  let out = text;
  for (const edit of edits) {
    const doc = parseDocument(out);
    const spliced = spliceEdit(out, doc, edit);
    if (spliced !== undefined) {
      out = spliced;
      continue;
    }
    if ('remove' in edit) doc.deleteIn(edit.path);
    else doc.setIn(edit.path, edit.value);
    out = doc.toString({ flowCollectionPadding: false, lineWidth: 0 });
  }
  return out;
}
