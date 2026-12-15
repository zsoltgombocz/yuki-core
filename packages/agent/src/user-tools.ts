import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { join, sep } from 'node:path';
import { z } from 'zod';

/** A validated user tool. */
export type UserTool = {
  name: string;
  description: string;
  /** Entry file, relative to the tool's directory. */
  entry: string;
  argsSchema: Record<string, unknown>;
  timeoutMs: number;
  /** The tool's directory, relative to the workspace (`tools/<name>`). */
  dir: string;
  /** Hash of manifest + entry, for change detection. */
  hash: string;
  /** Lines of the entry file. */
  lines: number;
};

/** A manifest that was refused, with every reason. */
export type RejectedUserTool = { dir: string; reasons: string[] };

/** Limits of user tool manifests. */
export type UserToolLimits = {
  /** Upper bound of `timeout_ms` (the runner's limit). */
  maxTimeoutMs: number;
  maxManifestBytes?: number;
  maxEntryBytes?: number;
  maxTools?: number;
};

const NAME = /^[a-z][a-z0-9_]{2,47}$/;
const DEFAULT_MANIFEST_BYTES = 16_384;
const DEFAULT_ENTRY_BYTES = 262_144;
const DEFAULT_MAX_TOOLS = 50;

const manifestSchema = z.strictObject({
  name: z.string(),
  description: z.string().min(1).max(500),
  entry: z.string().min(1).max(200),
  args_schema: z.record(z.string(), z.unknown()),
  timeout_ms: z.number().int().positive().optional(),
});

/**
 * Scan `{workspace}/tools/<name>/manifest.json` and validate
 * each: the name pattern and its directory, no clash with a built-in tool,
 * a JSON Schema of an object that zod can compile, an entry file inside the
 * directory (no `..`, no symlink out) and size limits. Invalid manifests are
 * returned with all their reasons; nothing is ever executed here.
 */
export function scanUserTools(
  workspaceDir: string,
  opts: UserToolLimits & { builtinNames: readonly string[] },
): { tools: UserTool[]; rejected: RejectedUserTool[] } {
  const root = join(workspaceDir, 'tools');
  const tools: UserTool[] = [];
  const rejected: RejectedUserTool[] = [];
  if (!existsSync(root)) return { tools, rejected };
  const maxManifest = opts.maxManifestBytes ?? DEFAULT_MANIFEST_BYTES;
  const maxEntry = opts.maxEntryBytes ?? DEFAULT_ENTRY_BYTES;
  for (const dirName of readdirSync(root).sort()) {
    const dirPath = join(root, dirName);
    const rel = `tools/${dirName}`;
    let st;
    try {
      st = lstatSync(dirPath);
    } catch {
      continue;
    }
    if (!st.isDirectory()) continue;
    const reasons: string[] = [];
    const manifestPath = join(dirPath, 'manifest.json');
    if (!existsSync(manifestPath)) {
      rejected.push({ dir: rel, reasons: ['manifest.json is missing'] });
      continue;
    }
    const mst = lstatSync(manifestPath);
    if (!mst.isFile()) {
      rejected.push({ dir: rel, reasons: ['manifest.json must be a regular file'] });
      continue;
    }
    if (mst.size > maxManifest) {
      rejected.push({
        dir: rel,
        reasons: [`manifest.json is larger than ${String(maxManifest)} bytes`],
      });
      continue;
    }
    const manifestText = readFileSync(manifestPath, 'utf8');
    let raw: unknown;
    try {
      raw = JSON.parse(manifestText);
    } catch {
      rejected.push({ dir: rel, reasons: ['manifest.json is not valid JSON'] });
      continue;
    }
    const m = manifestSchema.safeParse(raw);
    if (!m.success) {
      rejected.push({
        dir: rel,
        reasons: m.error.issues.map((i) => `${i.path.join('.') || 'manifest'}: ${i.message}`),
      });
      continue;
    }
    const man = m.data;
    if (!NAME.test(man.name)) reasons.push('name must match ^[a-z][a-z0-9_]{2,47}$');
    if (man.name !== dirName) reasons.push(`name must equal its directory (${dirName})`);
    if (opts.builtinNames.includes(man.name))
      reasons.push(`name clashes with the built-in tool ${man.name}`);
    if (tools.some((t) => t.name === man.name)) reasons.push('duplicate name');
    const timeoutMs = man.timeout_ms ?? 30_000;
    if (timeoutMs > opts.maxTimeoutMs)
      reasons.push(`timeout_ms must be at most ${String(opts.maxTimeoutMs)}`);
    if (man.args_schema.type !== 'object')
      reasons.push('args_schema must describe an object (type: object)');
    else {
      try {
        z.fromJSONSchema(man.args_schema);
      } catch (e) {
        reasons.push(
          `args_schema is not a usable JSON Schema: ${e instanceof Error ? e.message.slice(0, 200) : 'invalid'}`,
        );
      }
    }
    let entryText = '';
    if (man.entry.includes('..') || man.entry.startsWith('/') || man.entry.includes('\\'))
      reasons.push('entry must be a path inside the tool directory');
    else {
      const entryPath = join(dirPath, man.entry);
      if (!existsSync(entryPath)) reasons.push(`entry ${man.entry} does not exist`);
      else {
        const real = realpathSync(entryPath);
        const est = lstatSync(real);
        if (!real.startsWith(realpathSync(dirPath) + sep))
          reasons.push('entry must stay inside the tool directory');
        else if (!est.isFile()) reasons.push('entry must be a regular file');
        else if (est.size > maxEntry)
          reasons.push(`entry is larger than ${String(maxEntry)} bytes`);
        else entryText = readFileSync(real, 'utf8');
      }
    }
    if (tools.length >= (opts.maxTools ?? DEFAULT_MAX_TOOLS)) reasons.push('too many user tools');
    if (reasons.length > 0) {
      rejected.push({ dir: rel, reasons });
      continue;
    }
    tools.push({
      name: man.name,
      description: man.description,
      entry: man.entry,
      argsSchema: man.args_schema,
      timeoutMs,
      dir: rel,
      hash: createHash('sha256').update(manifestText).update('\0').update(entryText).digest('hex'),
      lines: entryText === '' ? 0 : entryText.split('\n').length,
    });
  }
  return { tools, rejected };
}

/** What changed between two scans (for the activity log). */
export type UserToolChange =
  | { type: 'user_tool_created'; tool: string; lines: number }
  | { type: 'user_tool_updated'; tool: string; lines: number; delta: number }
  | { type: 'user_tool_removed'; tool: string };

/** Changes from a previous snapshot (`name → { hash, lines }`) to a scan. */
export function diffUserTools(
  before: Readonly<Record<string, { hash: string; lines: number }>>,
  after: readonly UserTool[],
): UserToolChange[] {
  const out: UserToolChange[] = [];
  for (const t of after) {
    const b = before[t.name];
    if (!b) out.push({ type: 'user_tool_created', tool: t.name, lines: t.lines });
    else if (b.hash !== t.hash)
      out.push({
        type: 'user_tool_updated',
        tool: t.name,
        lines: t.lines,
        delta: t.lines - b.lines,
      });
  }
  for (const name of Object.keys(before))
    if (!after.some((t) => t.name === name)) out.push({ type: 'user_tool_removed', tool: name });
  return out;
}

/** The interpreter for an entry, by extension; others must be executable themselves. */
export function entryCommand(entry: string): string {
  const quoted = `'./${entry.replace(/'/g, `'\\''`)}'`;
  if (entry.endsWith('.py')) return `exec python3 ${quoted}`;
  if (entry.endsWith('.js') || entry.endsWith('.mjs')) return `exec node ${quoted}`;
  if (entry.endsWith('.sh')) return `exec bash ${quoted}`;
  return `exec ${quoted}`;
}
