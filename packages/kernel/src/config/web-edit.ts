import { isMap, isScalar, isSeq, parseDocument, type Node as YamlNode } from 'yaml';
import { z } from 'zod';
import { configSchema } from './schema.js';

/** A key path in the config: object keys and array indexes. */
export type ConfigPath = readonly (string | number)[];

/**
 * Keys the web may not change, as patterns (`*` is one key, a leading `*_`
 * any key with that ending): they can lock the owner out, move the install,
 * name an environment variable (secrets stay in `/etc/yuki/env`), or name a
 * host a secret is sent to (the model and embeddings endpoints get the API
 * keys, a restic repository the rest-server credentials), so a web session
 * can never redirect a key elsewhere.
 */
export const CONFIG_READ_ONLY = [
  'paths.*',
  'llm.base_url',
  'embeddings.base_url',
  'slowloop.backup.targets.*.repository',
  'observability.api.host',
  'observability.api.port',
  'observability.api.token_env',
  'web.*',
  'owner.person_id',
  '*_env',
] as const;

/** Whether a changed path touches a key the web may not change. */
export function isReadOnlyPath(path: ConfigPath): boolean {
  const keys = path.map(String);
  if (keys.some((k) => k.endsWith('_env'))) return true;
  return CONFIG_READ_ONLY.some((pattern) => {
    if (pattern.startsWith('*_')) return false;
    const parts = pattern.split('.');
    const same = (p: string, i: number): boolean => p === '*' || keys[i] === p;
    if (parts.at(-1) === '*') {
      const prefix = parts.slice(0, -1);
      return keys.length > prefix.length && prefix.every(same);
    }
    return keys.length >= parts.length && parts.every(same);
  });
}

/** Whether a value (an added array element or object) holds a key ending in `_env`. */
function holdsEnvKey(v: unknown): boolean {
  if (Array.isArray(v)) return v.some(holdsEnvKey);
  if (typeof v === 'object' && v !== null)
    return Object.entries(v).some(([k, x]) => k.endsWith('_env') || holdsEnvKey(x));
  return false;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * The leaf paths that differ between two parsed config documents: objects
 * key by key, arrays index by index; a key or element only on one side is
 * one path.
 */
export function changedPaths(before: unknown, after: unknown, at: ConfigPath = []): ConfigPath[] {
  if (isRecord(before) && isRecord(after)) {
    const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort();
    return keys.flatMap((k) => changedPaths(before[k], after[k], [...at, k]));
  }
  if (Array.isArray(before) && Array.isArray(after)) {
    const n = Math.max(before.length, after.length);
    const out: ConfigPath[] = [];
    for (let i = 0; i < n; i++) out.push(...changedPaths(before[i], after[i], [...at, i]));
    return out;
  }
  return JSON.stringify(before) === JSON.stringify(after) ? [] : [at];
}

/**
 * The changed paths that touch read-only keys: the key itself, or an added or
 * removed element that holds an environment variable name.
 */
export function readOnlyChanges(before: unknown, after: unknown): ConfigPath[] {
  return changedPaths(before, after).filter((p) => {
    if (isReadOnlyPath(p)) return true;
    return holdsEnvKey(valueAt(before, p)) || holdsEnvKey(valueAt(after, p));
  });
}

/** The value at a path, or undefined. */
export function valueAt(doc: unknown, path: ConfigPath): unknown {
  let v: unknown = doc;
  for (const k of path) {
    if (Array.isArray(v) && typeof k === 'number') v = v[k];
    else if (isRecord(v) && typeof k === 'string') v = v[k];
    else return undefined;
  }
  return v;
}

/** A path as text: `slowloop.backup.targets[0].name`. */
export function formatConfigPath(path: ConfigPath): string {
  return path
    .map((k, i) => (typeof k === 'number' ? `[${String(k)}]` : i === 0 ? k : `.${k}`))
    .join('');
}

/** Every `*_env` key in a config with the variable it names. */
export function envReferences(config: unknown): { key: string; name: string }[] {
  const out: { key: string; name: string }[] = [];
  const walk = (v: unknown, at: ConfigPath): void => {
    if (Array.isArray(v))
      v.forEach((x, i) => {
        walk(x, [...at, i]);
      });
    else if (isRecord(v))
      for (const [k, x] of Object.entries(v)) {
        if (k.endsWith('_env') && typeof x === 'string' && x !== '')
          out.push({ key: formatConfigPath([...at, k]), name: x });
        else walk(x, [...at, k]);
      }
  };
  walk(config, []);
  return out;
}

/** The config's JSON Schema (input side: what the file may say, with defaults). */
export function configJsonSchema(): Record<string, unknown> {
  return z.toJSONSchema(configSchema, { io: 'input', unrepresentable: 'any' });
}

/**
 * What each key means, from the comments above it in the example config
 * (`config/example.yaml` documents every key): dotted path → text. Array
 * elements are keyed without the index (`slowloop.backup.targets.name`).
 */
export function configDescriptions(exampleYaml: string): Record<string, string> {
  const out: Record<string, string> = {};
  const doc = parseDocument(exampleYaml);
  const clean = (c: string | null | undefined): string | undefined => {
    if (c === null || c === undefined) return undefined;
    const t = c
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l !== '')
      .join(' ');
    return t === '' ? undefined : t;
  };
  const walk = (node: YamlNode | null | undefined, at: string[]): void => {
    if (isMap(node))
      node.items.forEach((pair, i) => {
        const key = isScalar(pair.key) ? String(pair.key.value) : undefined;
        if (key === undefined) return;
        const path = [...at, key];
        const keyNode = isScalar(pair.key) ? pair.key : undefined;
        // A comment right under `section:` belongs to the map, not to its first key.
        const text =
          clean(keyNode?.commentBefore) ??
          (i === 0 && at.length > 0 ? clean(node.commentBefore) : undefined);
        if (text !== undefined) out[path.join('.')] = text;
        walk(pair.value as YamlNode | null, path);
      });
    else if (isSeq(node)) for (const item of node.items) walk(item as YamlNode | null, at);
  };
  walk(doc.contents, []);
  return out;
}
