import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  chownSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { unknownToolMentions } from '@yuki/agent';
import {
  loadBlocklistFile,
  loadExpressions,
  loadFormats,
  loadPersona,
  loadStageProfile,
  styleExampleProblems,
} from '@yuki/persona';

/** A persona file name: top level only, Markdown or YAML. */
const FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*\.(?:md|ya?ml)$/;
/** Largest persona file accepted (a persona is prose, not data). */
const MAX_FILE_BYTES = 256 * 1024;

/** Dependencies of {@link personaSync}: output, the yes/no question, and who owns installed files. */
export type PersonaSyncDeps = {
  out: (line: string) => void;
  /** Ask the owner; false when there is no terminal to ask on. */
  confirm: (question: string) => Promise<boolean>;
  /** Owner of installed files (root:root on the server); absent: leave as written. */
  owner?: { uid: number; gid: number };
  /** Unified diff of `oldPath` (or nothing) against `newPath`; defaults to `diff -u`. */
  diff?: (oldPath: string | undefined, newPath: string, label: string) => string;
};

/** The persona directory of a checkout: `<path>/persona` when it exists, else `<path>` itself. */
export function resolvePersonaSource(path: string): string {
  const sub = join(path, 'persona');
  return existsSync(sub) && statSync(sub).isDirectory() ? sub : path;
}

/** Read the persona files of a directory into memory (regular files only, no symlinks). */
function readSource(dir: string): { files: Map<string, string>; skipped: string[] } | string {
  if (!existsSync(dir) || !statSync(dir).isDirectory()) return `${dir}: not a directory`;
  const files = new Map<string, string>();
  const skipped: string[] = [];
  for (const name of readdirSync(dir).sort()) {
    if (name.startsWith('.')) continue;
    const st = lstatSync(join(dir, name));
    if (!st.isFile() || !FILE_NAME.test(name)) {
      skipped.push(name);
      continue;
    }
    if (st.size > MAX_FILE_BYTES) return `${name}: larger than ${String(MAX_FILE_BYTES)} bytes`;
    files.set(name, readFileSync(join(dir, name), 'utf8'));
  }
  return { files, skipped };
}

/**
 * Check a set of persona files the way the daemon loads them (README,
 * Persona): the required files, `expressions.yaml` when present, and tool
 * names that exist. Returns the problems; empty means it would load.
 */
export function checkPersonaFiles(dir: string, files: ReadonlyMap<string, string>): string[] {
  const problems: string[] = [];
  const persona = loadPersona(dir);
  if (!persona.ok) problems.push(persona.error.message);
  // The daemon would start without a skipped optional file; a check still refuses it.
  else {
    for (const skip of persona.value.skipped) problems.push(skip.message);
    problems.push(...styleExampleProblems(persona.value.styleExamples));
  }
  const expressions = loadExpressions(dir);
  if (!expressions.ok) problems.push(expressions.error.message);
  const formats = loadFormats(dir);
  if (!formats.ok) problems.push(formats.error.message);
  const blocklist = loadBlocklistFile(dir);
  if (!blocklist.ok) problems.push(blocklist.error.message);
  const stage = loadStageProfile(dir);
  if (!stage.ok) problems.push(stage.error.message);
  const md = Object.fromEntries([...files].filter(([n]) => n.endsWith('.md')));
  for (const m of unknownToolMentions(md))
    problems.push(`${m.file}:${String(m.line)}: no tool called ${m.name}`);
  return problems;
}

const defaultDiff = (oldPath: string | undefined, newPath: string, label: string): string =>
  spawnSync(
    'diff',
    ['-u', '--label', label, '--label', `${label} (new)`, oldPath ?? '/dev/null', newPath],
    {
      encoding: 'utf8',
    },
  ).stdout;

/**
 * `yukictl persona check <path>` and `persona sync <path>` (README, Persona):
 * install the persona files of a checkout (for example a private instance
 * repository) into the persona directory. The files are read once into
 * memory, validated as the daemon would load them, shown as a diff, and
 * installed only after a yes (or `--yes`), each atomically, mode 0644, owned
 * by `owner`. Files only in the persona directory are kept and listed; nothing
 * is deleted. `check` stops after validating.
 */
export async function personaSync(
  path: string,
  dest: string,
  opts: { yes: boolean; checkOnly: boolean },
  deps: PersonaSyncDeps,
): Promise<number> {
  const src = resolvePersonaSource(path);
  const read = readSource(src);
  if (typeof read === 'string') {
    deps.out(`persona: ${read}`);
    return 2;
  }
  const { files, skipped } = read;
  for (const name of skipped) deps.out(`skipped (not a persona file): ${name}`);
  // Validate the in-memory copy: what is checked is exactly what gets installed.
  const stage = mkdtempSync(join(tmpdir(), 'yuki-persona-'));
  try {
    for (const [name, text] of files) writeFileSync(join(stage, name), text);
    const problems = checkPersonaFiles(stage, files);
    if (problems.length > 0) {
      deps.out(`persona in ${src} would not load:`);
      for (const p of problems) deps.out(`  ${p}`);
      return 1;
    }
    const loaded = loadPersona(stage);
    if (loaded.ok) deps.out(`name: ${loaded.value.name} (the title of character.md)`);
    deps.out(`persona in ${src}: ${String(files.size)} file(s), ok`);
    if (opts.checkOnly) return 0;
    if (!existsSync(dest) || !statSync(dest).isDirectory()) {
      deps.out(`persona: ${dest} does not exist`);
      return 2;
    }

    const changed: string[] = [];
    for (const [name, text] of files) {
      const target = join(dest, name);
      const current = existsSync(target) ? readFileSync(target, 'utf8') : undefined;
      if (current === text) continue;
      changed.push(name);
      deps.out(`${current === undefined ? 'new' : 'changed'}: ${name}`);
      const diff = (deps.diff ?? defaultDiff)(
        current === undefined ? undefined : target,
        join(stage, name),
        target,
      );
      if (diff !== '') deps.out(diff.trimEnd());
    }
    if (existsSync(dest))
      for (const name of readdirSync(dest).sort())
        if (FILE_NAME.test(name) && !files.has(name)) deps.out(`kept (only in ${dest}): ${name}`);
    if (changed.length === 0) {
      deps.out(`${dest} is up to date`);
      return 0;
    }
    const go =
      opts.yes || (await deps.confirm(`Install ${String(changed.length)} file(s) to ${dest}?`));
    if (!go) {
      deps.out('Nothing installed.');
      return 1;
    }
    for (const name of changed) {
      const target = join(dest, name);
      const tmp = join(dest, `.${name}.sync`);
      writeFileSync(tmp, files.get(name) ?? '', { mode: 0o644 });
      chmodSync(tmp, 0o644);
      if (deps.owner) chownSync(tmp, deps.owner.uid, deps.owner.gid);
      renameSync(tmp, target);
    }
    deps.out(
      `Installed ${changed.join(', ')}. Restart Yuki to load it: sudo systemctl restart yuki-core`,
    );
    return 0;
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}
