/**
 * The shape of the published contracts, and the check that keeps a release
 * line compatible: within one major contract version a client written against
 * the frozen shape must keep working. Responses may gain fields and enum
 * values; requests may gain optional fields and accept more. Nothing may
 * disappear, change type, or become stricter for the side that reads it.
 */

/** One field of a schema: its JSON types, whether it is always present, its fixed values. */
export type FieldShape = { t: string[]; r: boolean; e?: (string | number | boolean | null)[] };

/** One operation of the API: its parameters and whether each is required. */
export type OperationShape = Record<string, boolean>;

/** The frozen shape of every contract file of one major version. */
export type ContractShape = {
  /** The major contract version this shape was frozen at. */
  major: number;
  /** Schema file → field path → shape. */
  schemas: Record<string, Record<string, FieldShape>>;
  /** `METHOD /path` → parameter `in:name` → required. */
  operations: Record<string, OperationShape>;
};

type Json = null | boolean | number | string | Json[] | { [k: string]: Json };
type Obj = Record<string, Json>;

const isObj = (v: Json | undefined): v is Obj =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** Files whose content is sent to the core (it reads them): the rest are what the core sends. */
export const isInputSchema = (file: string): boolean =>
  file.endsWith('-params.schema.json') || file === 'admin-request.schema.json';

type Acc = { t: Set<string>; r: boolean; e?: Set<string | number | boolean | null> };

/** Field paths of one JSON Schema: `a.b`, `a[]` for items, `a{}` for map values. */
export function schemaFields(schema: Json): Record<string, FieldShape> {
  const out = new Map<string, Acc>();
  const visit = (node: Json | undefined, path: string, required: boolean): void => {
    if (!isObj(node)) return;
    const variants = [node.anyOf, node.oneOf].find((v): v is Json[] => Array.isArray(v));
    if (variants !== undefined) {
      // A union: each field is the union of the variants; required only when every variant has it.
      const sub = variants.map((v) => schemaFields(v));
      const acc = out.get(path) ?? { t: new Set<string>(), r: required };
      for (const s of sub) for (const t of s['']?.t ?? []) acc.t.add(t);
      for (const s of sub)
        if (s['']?.e) {
          acc.e ??= new Set();
          for (const v of s[''].e) acc.e.add(v);
        }
      out.set(path, acc);
      const keys = new Set(sub.flatMap((s) => Object.keys(s).filter((k) => k !== '')));
      for (const k of keys) {
        const present = sub.map((s) => s[k]).filter((x): x is FieldShape => x !== undefined);
        const full = join(path, k);
        const a = out.get(full) ?? { t: new Set<string>(), r: true };
        for (const p of present) for (const t of p.t) a.t.add(t);
        a.r = a.r && present.length === sub.length && present.every((p) => p.r);
        for (const p of present)
          if (p.e) {
            a.e ??= new Set();
            for (const v of p.e) a.e.add(v);
          }
        out.set(full, a);
      }
      return;
    }
    const acc = out.get(path) ?? { t: new Set<string>(), r: required };
    const type = node.type;
    if (typeof type === 'string') acc.t.add(type);
    else if (Array.isArray(type)) for (const t of type) if (typeof t === 'string') acc.t.add(t);
    const fixed: Json[] =
      'const' in node ? [node.const ?? null] : Array.isArray(node.enum) ? node.enum : [];
    if (fixed.length > 0) {
      acc.e ??= new Set();
      for (const v of fixed) if (!isObj(v) && !Array.isArray(v)) acc.e.add(v);
      if (acc.t.size === 0)
        for (const v of fixed)
          acc.t.add(v === null ? 'null' : typeof v === 'string' ? 'string' : typeof v);
    }
    out.set(path, acc);
    if (isObj(node.properties)) {
      const req = new Set(
        Array.isArray(node.required)
          ? node.required.filter((x): x is string => typeof x === 'string')
          : [],
      );
      for (const [k, v] of Object.entries(node.properties)) visit(v, join(path, k), req.has(k));
    }
    if (isObj(node.items)) visit(node.items, `${path}[]`, true);
    if (isObj(node.additionalProperties)) visit(node.additionalProperties, `${path}{}`, true);
  };
  visit(schema, '', true);
  const result: Record<string, FieldShape> = {};
  for (const [k, a] of [...out].sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0))) {
    result[k] = {
      t: [...a.t].sort(),
      r: a.r,
      ...(a.e ? { e: [...a.e].sort((x, y) => String(x).localeCompare(String(y))) } : {}),
    };
  }
  return result;
}

const join = (path: string, key: string): string => (path === '' ? key : `${path}.${key}`);

/** Operations of an OpenAPI document with their parameters. */
function operations(openapi: Json): Record<string, OperationShape> {
  const out: Record<string, OperationShape> = {};
  if (!isObj(openapi) || !isObj(openapi.paths)) return out;
  for (const [path, item] of Object.entries(openapi.paths)) {
    if (!isObj(item)) continue;
    for (const [method, op] of Object.entries(item)) {
      if (!isObj(op)) continue;
      const params: OperationShape = {};
      if (Array.isArray(op.parameters))
        for (const p of op.parameters)
          if (isObj(p) && typeof p.name === 'string' && typeof p.in === 'string')
            params[`${p.in}:${p.name}`] = p.required === true;
      out[`${method.toUpperCase()} ${path}`] = params;
    }
  }
  return out;
}

/** The shape of a set of generated contract files (`name` → text). */
export function contractShape(files: Iterable<[string, string]>, major: number): ContractShape {
  const schemas: ContractShape['schemas'] = {};
  let ops: ContractShape['operations'] = {};
  for (const [name, text] of files) {
    const json = JSON.parse(text) as Json;
    if (name === 'openapi.json') ops = operations(json);
    else if (name.endsWith('.schema.json')) schemas[name] = schemaFields(json);
  }
  return { major, schemas, operations: ops };
}

const subset = <T>(a: readonly T[], b: readonly T[]): boolean => a.every((x) => b.includes(x));

/**
 * What in `now` breaks a client written against `frozen` (same major version):
 * one line per problem, empty when compatible.
 */
export function contractBreaks(frozen: ContractShape, now: ContractShape): string[] {
  const out: string[] = [];
  for (const [file, fields] of Object.entries(frozen.schemas)) {
    const cur = now.schemas[file];
    if (!cur) {
      out.push(`${file}: removed`);
      continue;
    }
    const input = isInputSchema(file);
    for (const [path, was] of Object.entries(fields)) {
      const at = `${file} ${path === '' ? '(root)' : path}`;
      const is = cur[path];
      if (!is) {
        out.push(`${at}: removed`);
        continue;
      }
      if (input) {
        if (!subset(was.t, is.t)) out.push(`${at}: no longer accepts ${was.t.join('|')}`);
        if (!was.r && is.r) out.push(`${at}: now required`);
        if (was.e && is.e && !subset(was.e, is.e))
          out.push(`${at}: no longer accepts a value it did`);
        if (!was.e && is.e) out.push(`${at}: now limited to fixed values`);
      } else {
        if (!subset(is.t, was.t)) out.push(`${at}: may now be ${is.t.join('|')}`);
        if (was.r && !is.r) out.push(`${at}: no longer always present`);
      }
    }
    if (input)
      for (const [path, is] of Object.entries(cur)) {
        if (path in fields || !is.r) continue;
        const parent = /[.[{]/.test(path) ? path.replace(/(\.[^.[\]{}]+|\[\]|\{\})$/, '') : '';
        if (parent in fields) out.push(`${file} ${path}: new required field`);
      }
  }
  for (const [op, params] of Object.entries(frozen.operations)) {
    const cur = now.operations[op];
    if (!cur) {
      out.push(`${op}: removed`);
      continue;
    }
    for (const name of Object.keys(params)) if (!(name in cur)) out.push(`${op} ${name}: removed`);
    for (const [name, req] of Object.entries(cur))
      if (req && params[name] !== true) out.push(`${op} ${name}: now required`);
  }
  return out;
}
