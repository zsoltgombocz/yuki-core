import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import type { Db } from '@yuki/memory';

/** JSON with keys in sorted order, so the same row always gives the same line. */
export function stableJson(value: unknown): string {
  return JSON.stringify(value, (_k, v: unknown) =>
    v !== null && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(
          Object.entries(v as Record<string, unknown>).sort(([a], [b]) =>
            a < b ? -1 : a > b ? 1 : 0,
          ),
        )
      : v,
  );
}

/** Largest workspace or persona file copied into the export. */
const MAX_WORKSPACE_FILE = 5_000_000;

/** Options of {@link writeExport}. */
export type ExportOptions = {
  /** The export directory (`{data_dir}/export`); replaced as a whole. */
  dir: string;
  workspaceDir: string;
  /** The live persona files (copied to `persona/`); absent: not exported. */
  personaDir?: string;
  /** Saved persona versions of the web platform (copied to `persona-history/`); absent: not exported. */
  personaHistoryDir?: string;
  /** Copy attachment binaries too (metadata and captions always). */
  includeAttachments: boolean;
};

/** What an export wrote. */
export type ExportResult = { files: number; bytes: number };

function writeLines(path: string, rows: readonly unknown[], counter: ExportResult): void {
  mkdirSync(dirname(path), { recursive: true });
  const text = rows.map((r) => stableJson(r)).join('\n') + (rows.length > 0 ? '\n' : '');
  writeFileSync(path, text);
  counter.files++;
  counter.bytes += Buffer.byteLength(text);
}

function copyTree(from: string, to: string, counter: ExportResult): void {
  if (!existsSync(from)) return;
  for (const name of readdirSync(from).sort()) {
    const src = join(from, name);
    const st = lstatSync(src);
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) copyTree(src, join(to, name), counter);
    else if (st.isFile() && st.size <= MAX_WORKSPACE_FILE) {
      mkdirSync(to, { recursive: true });
      copyFileSync(src, join(to, name));
      counter.files++;
      counter.bytes += st.size;
    }
  }
}

/**
 * The deterministic, readable export: `memories/<kind>.jsonl`,
 * `messages/YYYY-MM.jsonl`, `feedback.jsonl`, `reminders.jsonl`,
 * `attachments.jsonl` (metadata and captions), `workspace/notes/`,
 * `workspace/tools/`, and the persona: `persona/` (the live files) and
 * `persona-history/` (the web platform's saved versions), because the persona
 * edited in the web exists only on the server. Rows are ordered by id or time and written as JSON with
 * sorted keys, so the same database gives the same files. Deleted memories
 * are left out. Nothing else is read: no config, no environment, no traces,
 * no logs, no home directories. Written to a temporary directory and swapped
 * in, so a failed export never leaves half a tree.
 */
export function writeExport(db: Db, opts: ExportOptions): ExportResult {
  const tmp = `${opts.dir}.tmp`;
  rmSync(tmp, { recursive: true, force: true });
  mkdirSync(tmp, { recursive: true });
  const counter: ExportResult = { files: 0, bytes: 0 };

  const memories = db
    .prepare<[], { kind: string } & Record<string, unknown>>(
      "SELECT * FROM memories WHERE status != 'deleted' ORDER BY kind, id",
    )
    .all();
  const byKind = new Map<string, unknown[]>();
  for (const m of memories) byKind.set(m.kind, [...(byKind.get(m.kind) ?? []), m]);
  for (const [kind, rows] of [...byKind].sort(([a], [b]) => a.localeCompare(b)))
    writeLines(join(tmp, 'memories', `${kind}.jsonl`), rows, counter);

  const messages = db
    .prepare<[], { ts: string } & Record<string, unknown>>('SELECT * FROM messages ORDER BY ts, id')
    .all();
  const byMonth = new Map<string, unknown[]>();
  for (const m of messages) {
    const month = m.ts.slice(0, 7);
    byMonth.set(month, [...(byMonth.get(month) ?? []), m]);
  }
  for (const [month, rows] of byMonth)
    writeLines(join(tmp, 'messages', `${month}.jsonl`), rows, counter);

  writeLines(
    join(tmp, 'feedback.jsonl'),
    db.prepare('SELECT * FROM feedback ORDER BY ts, id').all(),
    counter,
  );
  writeLines(
    join(tmp, 'reminders.jsonl'),
    db.prepare('SELECT * FROM reminders ORDER BY id').all(),
    counter,
  );
  const attachments = db
    .prepare<[], { sha256: string; storage_path: string } & Record<string, unknown>>(
      `SELECT id, 'event' AS source, event_id AS owner_id, kind, mime, bytes, sha256, storage_path,
              visibility_json, caption, caption_model, created_at, expires_at FROM attachments
       UNION ALL
       SELECT id, 'run', run_id, kind, mime, bytes, sha256, storage_path,
              visibility_json, caption, caption_model, created_at, expires_at FROM run_attachments
       ORDER BY id`,
    )
    .all();
  writeLines(join(tmp, 'attachments.jsonl'), attachments, counter);
  if (opts.includeAttachments) {
    for (const a of attachments) {
      const target = join(tmp, 'attachments', a.sha256);
      if (existsSync(a.storage_path) && !existsSync(target)) {
        mkdirSync(dirname(target), { recursive: true });
        copyFileSync(a.storage_path, target);
        counter.files++;
      }
    }
  }
  copyTree(join(opts.workspaceDir, 'notes'), join(tmp, 'workspace', 'notes'), counter);
  copyTree(join(opts.workspaceDir, 'tools'), join(tmp, 'workspace', 'tools'), counter);
  if (opts.personaDir !== undefined) copyTree(opts.personaDir, join(tmp, 'persona'), counter);
  if (opts.personaHistoryDir !== undefined)
    copyTree(opts.personaHistoryDir, join(tmp, 'persona-history'), counter);

  rmSync(opts.dir, { recursive: true, force: true });
  renameSync(tmp, opts.dir);
  return counter;
}
