import { err, ok, type Clock, type IdGenerator, type PersonId, type Result } from '@yuki/kernel';
import { visibilitySchema, type Visibility } from '@yuki/events';
import { parseJsonColumn } from './json.js';
import { z } from 'zod';
import type { Db } from './db.js';
import { cosine, embeddingHash } from './embeddings.js';
import {
  attachPeople,
  createMindRepository,
  mindNodeFromRow,
  type MindChangeMeta,
  type MindNode,
} from './mind.js';
import {
  checkMove,
  type MindEventView,
  type MindNodePerson,
  type MindNodeType,
  type MindRef,
  type MindStore,
  type MindStoreError,
  type PersonNow,
  type SelfNow,
  type WorkingItem,
} from './mind-v2.js';
import {
  canSee,
  createTaint,
  joinTaint,
  PUBLIC,
  visibilitySql,
  type Audience,
  type Taint,
} from './visibility.js';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** Public messages in one lane within this long of a burst's start join its episode. */
const BURST_WINDOW_MS = 10 * 60_000;
/** A burst episode stops taking messages at this length (the next one starts a new one). */
const BURST_MAX_CHARS = 1500;
/**
 * Senses whose items can be deleted at the source (posts on X): each percept is
 * an episode of its own, so a deletion removes exactly that one.
 */
export const STANDALONE_PERCEPT_SOURCES: readonly string[] = ['x'];

/** How fast activation fades, per type (hours until half of it is left). */
export const ACTIVATION_HALF_LIFE_HOURS: Readonly<Record<MindNodeType, number>> = {
  episode: 6,
  spark: 12,
  person: 24,
  situation: 24,
  deliverable: 48,
  ask: 48,
  result: 48,
  commitment: 72,
  curiosity: 72,
  note: 72,
  content: 72,
  gap: 72,
  capability: 7 * 24,
  project: 7 * 24,
  habit: 7 * 24,
  fact: 14 * 24,
  opinion: 14 * 24,
  impression: 30 * 24,
};

/** The activation of a node at `nowMs`, decayed from what was stored. */
export function activationAt(node: MindNode, nowMs: number): number {
  const a = node.activation ?? 0;
  if (a <= 0 || !node.activatedAt) return 0;
  const age = Math.max(0, nowMs - Date.parse(node.activatedAt));
  return a * 0.5 ** (age / (ACTIVATION_HALF_LIFE_HOURS[node.type] * HOUR));
}

const STOP = new Set(
  (
    'the and for you your are was were with that this have has had but not all any can will would ' +
    'should could from into onto about over under then than them they their there what when where ' +
    'which who whom why how its it’s i’ll ill i’m im out our ours his her hers him she he also just ' +
    'some more most very much really get got make made later today tonight tomorrow soon to of in on ' +
    'at by an a is be do did does done me my we us so if or as up'
  ).split(' '),
);

/** Content words of a text: lowercase letters and digits, without short and common words, crudely stemmed. */
export function contentWords(text: string): Set<string> {
  const out = new Set<string>();
  for (const raw of text.toLowerCase().split(/[^\p{L}\p{N}]+/u)) {
    if (raw.length < 2 || STOP.has(raw)) continue;
    let w = raw;
    for (const suf of ['ings', 'ing', 'ies', 'es', 'ed', 's']) {
      if (w.length > suf.length + 2 && w.endsWith(suf)) {
        w = suf === 'ies' ? `${w.slice(0, -3)}y` : w.slice(0, -suf.length);
        break;
      }
    }
    out.add(w);
  }
  return out;
}

/** Whether two short texts say the same thing (most content words in common, either order). */
export function sameMeaning(a: string, b: string): boolean {
  const x = contentWords(a);
  const y = contentWords(b);
  if (x.size === 0 || y.size === 0) return a.trim().toLowerCase() === b.trim().toLowerCase();
  let both = 0;
  for (const w of x) if (y.has(w)) both++;
  return both / Math.min(x.size, y.size) >= 0.75 && both / Math.max(x.size, y.size) >= 0.5;
}

const dataSchema = z.record(z.string(), z.unknown());
const failuresSchema = z.array(z.object({ code: z.string(), at: z.string() }));
const detailsSchema = z.array(z.string());

/** A failure code as stored: a short token, never free text. */
function safeCode(code: string | undefined): string {
  return code !== undefined && /^[A-Za-z0-9_.:-]{1,60}$/.test(code) ? code : 'error';
}

const fromBlob = (b: Buffer): Float32Array =>
  new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));
const toBlob = (v: Float32Array): Buffer => Buffer.from(v.buffer, v.byteOffset, v.byteLength);

/** Dependencies of {@link createMindStore}. */
export type MindStoreDeps = {
  clock: Clock;
  ids: IdGenerator;
  /** Embedding model whose node vectors relevance may use (with `focus.vector`). */
  vectorModel?: string;
};

/** The id of a person's anchor node. */
export const personAnchorId = (personId: PersonId): string => `person:${personId}`;

/**
 * Create the SQLite {@link MindStore}: the mind repository plus the lifecycle
 * calls. Every read filters by the audience in SQL; every write labels with
 * the run's taint and only joins labels.
 */
/** Failure codes that mean the call was used wrongly, not that the ability is failing. */
const USAGE_CODES: ReadonlySet<string> = new Set([
  'invalid_arguments',
  'unknown_tool',
  'page_loses_items',
  'too_long',
  'not_allowed',
  'wrong_type',
  'wrong_compartment',
  'invalid_move',
  'not_available',
]);

export function createMindStore(db: Db, deps: MindStoreDeps): MindStore {
  const repo = createMindRepository(db, deps);
  const nowIso = (): string => new Date(deps.clock.nowMs()).toISOString();
  const rawRow = (id: string): MindNode | undefined => {
    const r = db.prepare('SELECT * FROM mind_nodes WHERE id = ?').get(id);
    return r === undefined ? undefined : (attachPeople(db, [mindNodeFromRow(r)])[0] ?? undefined);
  };
  const select = (where: string, params: unknown[], audience: Audience, tail = ''): MindNode[] => {
    const v = visibilitySql('visibility_json', audience);
    const rows = db
      .prepare(`SELECT * FROM mind_nodes WHERE ${v.sql} AND (${where}) ${tail}`)
      .all(...v.params, ...params);
    return attachPeople(db, rows.map(mindNodeFromRow));
  };
  const aboutPersonSql =
    '(person_id = ? OR id IN (SELECT node_id FROM mind_node_people WHERE person_id = ?))';
  const addRefs = (nodeId: string, refs: readonly MindRef[] | undefined): void => {
    if (!refs || refs.length === 0) return;
    const stmt = db.prepare(
      'INSERT OR IGNORE INTO mind_refs (node_id, ref_type, ref_id, created_at) VALUES (?, ?, ?, ?)',
    );
    const at = nowIso();
    for (const r of refs) stmt.run(nodeId, r.type, r.id.slice(0, 300), at);
  };
  const boost = (ids: readonly string[], amount: number): void => {
    const nowMs = deps.clock.nowMs();
    const at = new Date(nowMs).toISOString();
    const stmt = db.prepare('UPDATE mind_nodes SET activation = ?, activated_at = ? WHERE id = ?');
    for (const id of ids) {
      const n = rawRow(id);
      if (!n) continue;
      stmt.run(Math.min(1, activationAt(n, nowMs) + amount), at, id);
    }
  };
  const setColumn = (
    id: string,
    col: 'delivered_at' | 'legacy_ref' | 'ground_id',
    value: string | null,
  ): void => {
    db.prepare(`UPDATE mind_nodes SET ${col} = ? WHERE id = ?`).run(value, id);
  };
  /**
   * A commitment was confirmed now (promised again, or an answer it waited for
   * came): `data.confirmedAt`, which tells a fresh promise from a stale one.
   * Bookkeeping only (a time, no content): the label is unchanged.
   */
  const confirm = (id: string): void => {
    db.prepare(
      "UPDATE mind_nodes SET data_json = json_set(data_json, '$.confirmedAt', ?) WHERE id = ?",
    ).run(nowIso(), id);
  };
  const runLabel = (taint: Taint): Result<Visibility, MindStoreError> => taint.current();
  const notFound = (id: string): Result<never, MindStoreError> =>
    err({ code: 'not_found', message: `no node ${id}` });

  /**
   * Situations about a commitment or a piece of work (linked `concerns` or
   * `blocked_by`, either way) are over once it is fulfilled or handed over:
   * "they are waiting for the list" stops being true when the list is theirs.
   * Joined with the run's label; skipped when they share nobody (never widened).
   */
  const closeConcerned = (id: string, taint: Taint, reason: string): void => {
    const linked = db
      .prepare<[string, string, string], { other: string }>(
        `SELECT CASE WHEN from_id = ? THEN to_id ELSE from_id END AS other FROM mind_edges
         WHERE kind IN ('blocked_by', 'concerns') AND (from_id = ? OR to_id = ?)`,
      )
      .all(id, id, id);
    for (const { other } of linked) {
      const s = rawRow(other);
      if (s?.type !== 'situation' || s.phase === 'closed') continue;
      if (!checkMove('situation', s.status, 'closed').ok) continue;
      repo.updateNode(s.id, { status: 'closed' }, s.visibility, taint, {
        event: 'status',
        reason,
      });
    }
  };

  /** Move a node (table-checked) as `taint`; the node must be visible to the run. */
  const move = (
    id: string,
    to: string,
    meta: MindChangeMeta,
    taint: Taint,
  ): Result<MindNode, MindStoreError> => {
    const label = runLabel(taint);
    if (!label.ok) return label;
    const n = rawRow(id);
    if (!n || !canSee(n.visibility, label.value)) return notFound(id);
    if (n.status === to) return ok(n);
    const m = checkMove(n.type, n.status, to);
    if (!m.ok) return m;
    const r = repo.updateNode(id, { status: to }, label.value, taint, { event: 'status', ...meta });
    if (!r.ok) return r;
    // Work done, handed over or let go: what was waiting on it is over.
    if (
      (n.type === 'commitment' || n.type === 'deliverable') &&
      (m.value === 'done' || m.value === 'closed')
    )
      closeConcerned(id, taint, `the ${n.type} it concerned is ${to}`);
    if (to === 'delivered' && !r.value.deliveredAt) {
      setColumn(id, 'delivered_at', nowIso());
      return ok(rawRow(id) ?? r.value);
    }
    return r;
  };

  const ensurePerson = (personId: PersonId): string => {
    const id = personAnchorId(personId);
    const t = nowIso();
    const r = db
      .prepare(
        `INSERT OR IGNORE INTO mind_nodes (id, type, title, body, status, score, data_json, visibility_json, origin,
           person_id, run_id, created_at, updated_at, last_touched_at, phase, legacy_ref)
         VALUES (?, 'person', ?, '', 'known', NULL, '{}', '{"kind":"public"}', 'builtin', ?, NULL, ?, ?, ?, 'active', ?)`,
      )
      .run(id, personId, personId, t, t, t, `persons:${personId}`);
    if (r.changes > 0) repo.logEvent(id, 'created', { type: 'person', status: 'known' });
    return id;
  };

  const findCommitment = (
    personId: PersonId,
    what: string,
    audience: Audience,
  ): MindNode | undefined =>
    select(
      `type = 'commitment' AND ${aboutPersonSql}
       AND (status IN ('open', 'in_progress', 'waiting') OR (status = 'fulfilled' AND delivered_at IS NULL))`,
      [personId, personId],
      audience,
      'ORDER BY created_at, rowid LIMIT 200',
    ).find((n) => sameMeaning(n.body || n.title, what));

  const store: MindStore = {
    ...repo,

    ensurePerson,
    findCommitment,

    byLegacyRef(ref, audience) {
      return select('legacy_ref = ?', [ref], audience, 'LIMIT 1')[0];
    },

    reschedule(id, dueAt, taint, meta = {}) {
      const label = runLabel(taint);
      if (!label.ok) return label;
      const n = rawRow(id);
      if (!n || !canSee(n.visibility, label.value)) return notFound(id);
      // An empty patch joins the run's label into the node (never wider).
      const j = repo.updateNode(id, {}, label.value, taint);
      if (!j.ok) return j;
      const due = dueAt === null ? null : new Date(dueAt).toISOString();
      if (due !== null && Number.isNaN(Date.parse(due)))
        return err({ code: 'invalid_input', message: 'dueAt is not a time' });
      db.prepare('UPDATE mind_nodes SET due_at = ?, updated_at = ? WHERE id = ?').run(
        due,
        nowIso(),
        id,
      );
      repo.logEvent(
        id,
        'rescheduled',
        {
          dueAt: due,
          prev: { dueAt: n.dueAt ?? null },
          ...(meta.reason ? { reason: meta.reason.slice(0, 300) } : {}),
        },
        meta.runId,
      );
      return ok(rawRow(id) ?? j.value);
    },

    pruneEpisodes({ publicBeforeMs, privateBeforeMs }) {
      const cut = (ms: number): string => new Date(ms).toISOString();
      // Never one another node is grounded on (it explains where that node came from).
      const where = `type = 'episode' AND created_at < ?
        AND id NOT IN (SELECT ground_id FROM mind_nodes WHERE ground_id IS NOT NULL)`;
      const ids = [
        ...db
          .prepare<[string], { id: string }>(
            `SELECT id FROM mind_nodes WHERE ${where} AND visibility_json = '{"kind":"public"}' LIMIT 5000`,
          )
          .all(cut(publicBeforeMs)),
        ...(privateBeforeMs === undefined
          ? []
          : db
              .prepare<[string], { id: string }>(
                `SELECT id FROM mind_nodes WHERE ${where} AND visibility_json != '{"kind":"public"}' LIMIT 5000`,
              )
              .all(cut(privateBeforeMs))),
      ].map((r) => r.id);
      if (ids.length === 0) return 0;
      db.transaction(() => {
        for (const id of ids) {
          db.prepare('DELETE FROM mind_events WHERE node_id = ?').run(id);
          db.prepare('DELETE FROM mind_edges WHERE from_id = ? OR to_id = ?').run(id, id);
          db.prepare('DELETE FROM mind_node_people WHERE node_id = ?').run(id);
          db.prepare('DELETE FROM mind_refs WHERE node_id = ?').run(id);
          db.prepare('DELETE FROM mind_node_vectors WHERE node_id = ?').run(id);
          db.prepare('DELETE FROM mind_nodes WHERE id = ?').run(id);
        }
      })();
      return ids.length;
    },

    setEndsAt(id, endsAt, taint, meta = {}) {
      const label = runLabel(taint);
      if (!label.ok) return label;
      const n = rawRow(id);
      if (!n || !canSee(n.visibility, label.value)) return notFound(id);
      const end = endsAt === null ? null : new Date(endsAt).toISOString();
      if (end !== null && Number.isNaN(Date.parse(end)))
        return err({ code: 'invalid_input', message: 'endsAt is not a time' });
      const j = repo.updateNode(id, {}, label.value, taint);
      if (!j.ok) return j;
      if ((n.endsAt ?? null) === end) return ok(rawRow(id) ?? j.value);
      db.prepare('UPDATE mind_nodes SET ends_at = ?, updated_at = ? WHERE id = ?').run(
        end,
        nowIso(),
        id,
      );
      repo.logEvent(
        id,
        'rescheduled',
        {
          endsAt: end,
          prev: { endsAt: n.endsAt ?? null },
          ...(meta.reason ? { reason: meta.reason.slice(0, 300) } : {}),
        },
        meta.runId,
      );
      return ok(rawRow(id) ?? j.value);
    },

    perceive(p, taint) {
      const run = runLabel(taint);
      if (!run.ok) return run;
      // A percept is at least as private as where it was heard.
      const label = joinTaint(run.value, p.audience);
      if (!label.ok) return label;
      const at = createTaint(label.value);
      const text = p.text.slice(0, 2000);
      const title = (text.trim() || `[${p.modality}]`).slice(0, 120);
      const ref = `percept:${p.id}`;
      const existing =
        db
          .prepare<[string], { id: string }>('SELECT id FROM mind_nodes WHERE legacy_ref = ?')
          .get(ref) ??
        db
          .prepare<[string], { id: string }>(
            "SELECT node_id AS id FROM mind_refs WHERE ref_type = 'event' AND ref_id = ? LIMIT 1",
          )
          .get(ref);
      if (existing && existing.id !== '' && rawRow(existing.id)?.data.burst === true) {
        // A message already folded into a channel burst: nothing to record again.
        return ok({ episodeId: existing.id });
      }
      // Public channel chatter: a burst of messages in one lane is one episode, not one per message.
      const burst =
        label.value.kind === 'public' &&
        p.lane !== null &&
        p.final &&
        p.modality === 'text' &&
        !STANDALONE_PERCEPT_SOURCES.includes(p.source)
          ? db
              .prepare<[string, string], { id: string }>(
                `SELECT id FROM mind_nodes WHERE type = 'episode' AND visibility_json = '{"kind":"public"}'
                 AND json_extract(data_json, '$.lane') = ? AND created_at >= ?
                 AND length(body) < ${String(BURST_MAX_CHARS)}
                 ORDER BY created_at DESC, rowid DESC LIMIT 1`,
              )
              .get(p.lane, new Date(deps.clock.nowMs() - BURST_WINDOW_MS).toISOString())
          : undefined;
      if (!existing && burst) {
        const n = rawRow(burst.id);
        if (n) {
          const who = p.personId ?? 'someone';
          const u = repo.updateNode(
            n.id,
            {
              body: `${n.body}\n${who}: ${text}`.slice(0, 2000),
              data: { ...n.data, burst: true, count: (Number(n.data.count) || 1) + 1, last: p.at },
            },
            n.visibility,
            at,
            { event: 'perceived' },
          );
          if (!u.ok) return u;
          addRefs(n.id, [{ type: 'event', id: ref }, ...p.refs]);
          if (p.personId !== null) {
            const anchor = ensurePerson(p.personId);
            db.prepare(
              'INSERT OR IGNORE INTO mind_node_people (node_id, person_id, role, created_at) VALUES (?, ?, ?, ?)',
            ).run(n.id, p.personId, 'from', nowIso());
            repo.link(n.id, anchor, 'concerns', at);
          }
          return ok({ episodeId: n.id });
        }
      }
      if (existing) {
        // A partial transcript followed by the final one: one episode.
        const n = rawRow(existing.id);
        if (n) {
          const u = repo.updateNode(n.id, { title, body: text }, n.visibility, at, {
            event: 'perceived',
          });
          if (!u.ok) return u;
        }
        return ok({ episodeId: existing.id });
      }
      const anchor = p.personId !== null ? ensurePerson(p.personId) : undefined;
      const c = repo.createNode(
        {
          type: 'episode',
          title,
          body: text,
          status: 'recorded',
          origin: 'conversation',
          data: {
            source: p.source,
            lane: p.lane,
            modality: p.modality,
            identity: p.identity,
            latencyClass: p.latencyClass,
            final: p.final,
            at: p.at,
          },
          ...(p.personId !== null ? { personId: p.personId } : {}),
          ...(anchor !== undefined ? { groundId: anchor } : {}),
          activation: 1,
          people: p.personId !== null ? [{ personId: p.personId, role: 'from' }] : [],
        },
        at,
      );
      if (!c.ok) return c;
      setColumn(c.value.id, 'legacy_ref', ref);
      addRefs(c.value.id, p.refs);
      if (anchor !== undefined && p.personId !== null) {
        repo.link(c.value.id, anchor, 'concerns', at);
        // Wake what concerns the person: their live commitments, situations, asks.
        const live = db
          .prepare<[string, string], { id: string }>(
            `SELECT id FROM mind_nodes WHERE phase IN ('active', 'waiting') AND type != 'person'
             AND ${aboutPersonSql} LIMIT 200`,
          )
          .all(p.personId, p.personId)
          .map((r) => r.id);
        boost(live, 0.3);
      }
      return ok({ episodeId: c.value.id });
    },

    commit(input, taint) {
      const label = runLabel(taint);
      if (!label.ok) return label;
      const what = input.what.trim();
      if (what === '') return err({ code: 'invalid_input', message: 'what is empty' });
      let due: string | undefined;
      if (input.dueAt !== undefined) {
        const ms = Date.parse(input.dueAt);
        if (Number.isNaN(ms)) return err({ code: 'invalid_input', message: 'dueAt is not a time' });
        due = new Date(ms).toISOString();
      }
      const same = findCommitment(input.personId, what, label.value);
      if (same) {
        if (due !== undefined && same.dueAt !== due && same.status !== 'fulfilled') {
          const r = store.reschedule(same.id, due, taint, { reason: 'promised again with a time' });
          if (!r.ok) return r;
        }
        repo.logEvent(same.id, 'recommitted', { refs: input.refs?.length ?? 0 });
        confirm(same.id);
        addRefs(same.id, input.refs);
        boost([same.id], 0.5);
        return ok({ id: same.id, merged: true });
      }
      const anchor = ensurePerson(input.personId);
      const c = repo.createNode(
        {
          type: 'commitment',
          title: what.slice(0, 120),
          body: what,
          status: 'open',
          origin: 'conversation',
          personId: input.personId,
          groundId: anchor,
          activation: 1,
          people: [{ personId: input.personId, role: 'owed_to' }],
          ...(due !== undefined ? { dueAt: due } : {}),
        },
        taint,
      );
      if (!c.ok) return c;
      addRefs(c.value.id, input.refs);
      return ok({ id: c.value.id, merged: false });
    },

    fulfil(commitmentId, work, taint) {
      const label = runLabel(taint);
      if (!label.ok) return label;
      const c = rawRow(commitmentId);
      if (c?.type !== 'commitment' || !canSee(c.visibility, label.value))
        return notFound(commitmentId);
      const m = checkMove('commitment', c.status, 'fulfilled');
      if (!m.ok) return m;
      // The work is as private as the commitment and the run together.
      const dLabel = joinTaint(c.visibility, label.value);
      if (!dLabel.ok) return dLabel;
      const dTaint = createTaint(dLabel.value);
      const owed: MindNodePerson[] = (c.people ?? [])
        .filter((p) => p.role === 'owed_to')
        .map((p) => ({ personId: p.personId, role: 'owed_to' }));
      if (owed.length === 0 && c.personId) owed.push({ personId: c.personId, role: 'owed_to' });
      let out: Result<{ deliverableId: string }, MindStoreError> = err({
        code: 'invalid_state',
        message: 'not fulfilled',
      });
      try {
        db.transaction(() => {
          const d = repo.createNode(
            {
              type: 'deliverable',
              title: (work.title.trim() || c.title).slice(0, 120),
              body: work.body,
              status: 'ready',
              origin: 'own_thought',
              ...(c.personId ? { personId: c.personId } : {}),
              groundId: c.id,
              activation: 1,
              people: owed,
            },
            dTaint,
          );
          if (!d.ok) throw new FulfilAbort(d.error);
          addRefs(d.value.id, work.refs);
          if (repo.link(d.value.id, c.id, 'fulfils', dTaint).id === '')
            throw new FulfilAbort({
              code: 'taint_empty_intersection',
              message: 'no shared audience',
            });
          const u = repo.updateNode(c.id, { status: 'fulfilled' }, label.value, taint, {
            event: 'status',
            detail: { deliverable: d.value.id },
          });
          if (!u.ok) throw new FulfilAbort(u.error);
          // Situations that were waiting on (or were about) this commitment are over.
          closeConcerned(c.id, taint, 'the commitment it waited on was fulfilled');
          boost([c.id], 0.5);
          out = ok({ deliverableId: d.value.id });
        })();
      } catch (e) {
        if (e instanceof FulfilAbort) return err(e.error);
        throw e;
      }
      return out;
    },

    markDelivered(ids, messageId, taint, opts) {
      const label = runLabel(taint);
      if (!label.ok) return label;
      let failure: MindStoreError | undefined;
      const deliver = (id: string): void => {
        const n = rawRow(id);
        if (!n || !canSee(n.visibility, label.value)) {
          failure = { code: 'not_found', message: `no node ${id}` };
          throw new FulfilAbort(failure);
        }
        if (n.type !== 'deliverable' && n.type !== 'commitment') {
          failure = { code: 'invalid_state', message: `${id} is a ${n.type}, not deliverable` };
          throw new FulfilAbort(failure);
        }
        if (n.status !== 'delivered' && n.phase !== 'closed') {
          const r = move(id, 'delivered', { detail: { message: messageId } }, taint);
          if (!r.ok) throw new FulfilAbort(r.error);
          // The words only, or with pictures: what actually went is kept on the work.
          const moved = rawRow(id);
          if (moved) {
            const u = repo.updateNode(
              id,
              { data: { ...moved.data, pictures: opts?.pictures ?? 0 } },
              label.value,
              taint,
            );
            if (!u.ok) throw new FulfilAbort(u.error);
          }
        }
        addRefs(id, [{ type: 'message', id: messageId }]);
      };
      try {
        db.transaction(() => {
          for (const id of ids) {
            const n = rawRow(id);
            deliver(id);
            if (!n) continue;
            // The other side of each `fulfils` edge goes with it.
            const others =
              n.type === 'deliverable'
                ? db
                    .prepare<[string], { id: string }>(
                      "SELECT to_id AS id FROM mind_edges WHERE kind = 'fulfils' AND from_id = ?",
                    )
                    .all(id)
                : db
                    .prepare<[string], { id: string }>(
                      "SELECT from_id AS id FROM mind_edges WHERE kind = 'fulfils' AND to_id = ?",
                    )
                    .all(id);
            for (const o of others) {
              const on = rawRow(o.id);
              if (!on || on.status === 'delivered' || on.phase === 'closed') continue;
              if (!canSee(on.visibility, label.value)) continue;
              if (on.type === 'commitment' && on.status !== 'fulfilled') continue;
              deliver(o.id);
            }
          }
        })();
      } catch (e) {
        if (e instanceof FulfilAbort) return err(e.error);
        throw e;
      }
      return ok(undefined);
    },

    ask(input, taint) {
      const label = runLabel(taint);
      if (!label.ok) return label;
      const question = input.question.trim();
      if (question === '') return err({ code: 'invalid_input', message: 'question is empty' });
      const pending = select(
        `type = 'ask' AND status IN ('pending', 'asked') AND ${aboutPersonSql}`,
        [input.personId, input.personId],
        label.value,
        'ORDER BY created_at, rowid LIMIT 200',
      ).find((n) => sameMeaning(n.body || n.title, question));
      if (pending) {
        boost([pending.id], 0.3);
        return ok({ id: pending.id, existing: true });
      }
      const anchor = ensurePerson(input.personId);
      const c = repo.createNode(
        {
          type: 'ask',
          title: question.slice(0, 120),
          body: question,
          status: 'pending',
          origin: 'own_thought',
          personId: input.personId,
          groundId: anchor,
          activation: 1,
          data: { why: input.why.slice(0, 500), ...(input.blocks ? { blocks: input.blocks } : {}) },
          people: [{ personId: input.personId, role: 'audience' }],
        },
        taint,
      );
      if (!c.ok) return c;
      const blocked = input.blocks !== undefined ? repo.get(input.blocks, label.value) : undefined;
      if (blocked) {
        repo.link(blocked.id, c.value.id, 'blocked_by', taint);
        // A promise that needs the answer waits for it (the answer opens it again).
        if (
          blocked.type === 'commitment' &&
          (blocked.status === 'open' || blocked.status === 'in_progress')
        )
          move(
            blocked.id,
            'waiting',
            { reason: 'waiting for an answer', detail: { ask: c.value.id } },
            taint,
          );
      }
      return ok({ id: c.value.id, existing: false });
    },

    answer(askId, text, taint) {
      const label = runLabel(taint);
      if (!label.ok) return label;
      const n = rawRow(askId);
      if (n?.type !== 'ask' || !canSee(n.visibility, label.value)) return notFound(askId);
      const m = checkMove('ask', n.status, 'answered');
      if (!m.ok) return m;
      const r = repo.updateNode(
        askId,
        {
          status: 'answered',
          data: { ...n.data, answer: text.slice(0, 2000), answeredAt: nowIso() },
        },
        label.value,
        taint,
        { event: 'status' },
      );
      if (!r.ok) return r;
      // Promises that waited on this answer can move again (unless another question still blocks them).
      const resumed: string[] = [];
      const blocked = db
        .prepare<[string], { id: string }>(
          "SELECT from_id AS id FROM mind_edges WHERE kind = 'blocked_by' AND to_id = ?",
        )
        .all(askId);
      for (const { id } of blocked) {
        const c = rawRow(id);
        if (c?.type !== 'commitment' || c.status !== 'waiting') continue;
        const still = db
          .prepare<[string, string], { n: number }>(
            `SELECT count(*) AS n FROM mind_edges e JOIN mind_nodes a ON a.id = e.to_id
             WHERE e.kind = 'blocked_by' AND e.from_id = ? AND e.to_id != ? AND a.type = 'ask'
               AND a.status IN ('pending', 'asked')`,
          )
          .get(id, askId);
        if ((still?.n ?? 0) > 0) continue;
        const m = move(id, 'open', { reason: 'the answer came', detail: { ask: askId } }, taint);
        if (m.ok) {
          // An answer is a fresh word on it: an old promise it opens is not stale any more.
          confirm(id);
          resumed.push(id);
        }
      }
      return ok({ resumed });
    },

    recordOutcome(o) {
      // Capability nodes are public counters: they hold the tool name, counts and
      // error codes only, never content, so no run's label needs to reach them.
      const tool = o.tool.slice(0, 80);
      const found = db
        .prepare<[string, string]>(
          `SELECT * FROM mind_nodes WHERE type = 'capability'
             AND (legacy_ref = ? OR EXISTS (SELECT 1 FROM json_each(data_json, '$.tools') t WHERE t.value = ?))
           ORDER BY coalesce(legacy_ref, '') LIKE 'tool:%', rowid LIMIT 1`,
        )
        .get(`tool:${tool}`, tool);
      let node = found === undefined ? undefined : mindNodeFromRow(found);
      if (!node) {
        const c = repo.createNode(
          {
            type: 'capability',
            title: tool,
            status: 'available',
            origin: 'builtin',
            data: { tools: [tool], ok: 0, fail: 0, okStreak: 0, failures: [] },
          },
          createTaint(PUBLIC),
        );
        if (!c.ok) return;
        setColumn(c.value.id, 'legacy_ref', `tool:${tool}`);
        node = rawRow(c.value.id);
        if (!node) return;
      }
      const nowMs = deps.clock.nowMs();
      const at = new Date(nowMs).toISOString();
      const data = { ...node.data };
      const num = (v: unknown): number => (typeof v === 'number' ? v : 0);
      let failures = failuresSchema.safeParse(data.failures).data ?? [];
      let next = node.status;
      if (o.ok) {
        data.ok = num(data.ok) + 1;
        data.okStreak = num(data.okStreak) + 1;
        if (node.status === 'degraded' && num(data.okStreak) >= 3) next = 'available';
      } else {
        const code = safeCode(o.code);
        data.fail = num(data.fail) + 1;
        data.okStreak = 0;
        failures = [...failures, { code, at }].slice(-20);
        data.lastError = `failed with ${code}`;
        data.lastErrorAt = at;
        data.lastRunKind = o.runKind.slice(0, 40);
        const recent = failures.filter(
          (f) => f.code === code && nowMs - Date.parse(f.at) <= 7 * DAY,
        ).length;
        // Her own wrong use (bad arguments, a page that would drop items, a refusal) says
        // nothing about whether the ability works: it is kept as an error, never degrades it.
        if (node.status === 'available' && recent >= 2 && !USAGE_CODES.has(code)) next = 'degraded';
      }
      data.failures = failures;
      if (next !== node.status) {
        repo.updateNode(
          node.id,
          { status: next, data },
          node.visibility,
          createTaint(node.visibility),
          {
            event: 'status',
            runId: o.runId,
            reason: next === 'degraded' ? 'the same failure twice in 7 days' : 'working again',
          },
        );
      } else {
        db.prepare('UPDATE mind_nodes SET data_json = ?, updated_at = ? WHERE id = ?').run(
          JSON.stringify(data),
          at,
          node.id,
        );
      }
    },

    repairDegraded() {
      const nowMs = deps.clock.nowMs();
      const rows = db
        .prepare("SELECT id FROM mind_nodes WHERE type = 'capability' AND status = 'degraded'")
        .all() as { id: string }[];
      let repaired = 0;
      for (const { id } of rows) {
        const node = rawRow(id);
        if (!node) continue;
        const failures = failuresSchema.safeParse(node.data.failures).data ?? [];
        const counts = new Map<string, number>();
        for (const f of failures)
          if (!USAGE_CODES.has(f.code) && nowMs - Date.parse(f.at) <= 7 * DAY)
            counts.set(f.code, (counts.get(f.code) ?? 0) + 1);
        if ([...counts.values()].some((n) => n >= 2)) continue;
        repo.updateNode(
          id,
          { status: 'available', data: node.data },
          node.visibility,
          createTaint(node.visibility),
          { event: 'status', reason: 'degraded only by her own wrong use' },
        );
        repaired++;
      }
      return repaired;
    },

    recordGap(g, taint) {
      const label = runLabel(taint);
      if (!label.ok) return label;
      const capability = g.capability.trim().toLowerCase().slice(0, 80);
      if (capability === '') return err({ code: 'invalid_input', message: 'capability is empty' });
      const vis = JSON.stringify(label.value);
      // One gap per capability and compartment: a gap seen in another
      // compartment is not joined (that would hide it from its own).
      const same = select(
        "type = 'gap' AND status IN ('observed', 'raised') AND json_extract(data_json, '$.capability') = ? AND visibility_json = ?",
        [capability, vis],
        label.value,
        'ORDER BY rowid LIMIT 1',
      )[0];
      const detail = g.detail.slice(0, 300);
      if (same) {
        const count = (typeof same.data.count === 'number' ? same.data.count : 1) + 1;
        const details = [...(detailsSchema.safeParse(same.data.details).data ?? []), detail].slice(
          -5,
        );
        const r = repo.updateNode(
          same.id,
          { data: { ...same.data, count, details, lastAt: nowIso() } },
          label.value,
          taint,
          { event: 'observed', ...(g.runId !== undefined ? { runId: g.runId } : {}) },
        );
        if (!r.ok) return r;
        boost([same.id], 0.3);
        return ok({ id: same.id, count });
      }
      const c = repo.createNode(
        {
          type: 'gap',
          title: capability,
          body: detail,
          status: 'observed',
          origin: 'own_thought',
          activation: 0.5,
          data: { capability, count: 1, details: [detail], lastAt: nowIso() },
          ...(g.runId !== undefined ? { runId: g.runId } : {}),
        },
        taint,
      );
      if (!c.ok) return c;
      return ok({ id: c.value.id, count: 1 });
    },

    putCapability(c, taint) {
      const label = runLabel(taint);
      if (!label.ok) return label;
      const key = c.capabilityId.trim().slice(0, 80);
      if (key === '') return err({ code: 'invalid_input', message: 'capabilityId is empty' });
      const tools = [...new Set(c.tools.map((t) => t.slice(0, 80)))];
      const found = db
        .prepare<[string]>(
          `SELECT * FROM mind_nodes WHERE type = 'capability' AND json_extract(data_json, '$.capabilityId') = ?
           ORDER BY rowid LIMIT 1`,
        )
        .get(key);
      if (found === undefined) {
        const r = repo.createNode(
          {
            type: 'capability',
            title: c.name,
            body: c.purpose,
            status: c.status,
            origin: 'builtin',
            data: {
              capabilityId: key,
              version: c.version,
              tools,
              ok: 0,
              fail: 0,
              okStreak: 0,
              failures: [],
            },
          },
          taint,
        );
        if (!r.ok) return r;
        setColumn(r.value.id, 'legacy_ref', `capability:${key}`);
        return ok({ id: r.value.id, created: true });
      }
      const n = mindNodeFromRow(found);
      const r = repo.updateNode(
        n.id,
        {
          title: c.name,
          body: c.purpose,
          status: c.status,
          data: { ...n.data, capabilityId: key, version: c.version, tools },
        },
        n.visibility,
        taint,
      );
      return r.ok ? ok({ id: n.id, created: false }) : r;
    },

    introduce(i, taint) {
      const label = runLabel(taint);
      if (!label.ok) return label;
      const ref = `intro:${i.capabilityId}@${i.version}`;
      const existing = db
        .prepare<[string], { id: string }>('SELECT id FROM mind_nodes WHERE legacy_ref = ?')
        .get(ref);
      if (existing) return ok({ id: existing.id, existing: true });
      const r = repo.createNode(
        {
          type: 'episode',
          title: i.text.trim().slice(0, 120),
          body: i.text,
          status: 'recorded',
          origin: 'builtin',
          activation: 1,
          data: { kind: 'introduction', capabilityId: i.capabilityId, version: i.version },
        },
        taint,
      );
      if (!r.ok) return r;
      setColumn(r.value.id, 'legacy_ref', ref);
      const cap = db
        .prepare<[string], { id: string }>(
          "SELECT id FROM mind_nodes WHERE type = 'capability' AND json_extract(data_json, '$.capabilityId') = ? LIMIT 1",
        )
        .get(i.capabilityId);
      if (cap) {
        setColumn(r.value.id, 'ground_id', cap.id);
        repo.link(r.value.id, cap.id, 'derived_from', taint);
      }
      return ok({ id: r.value.id, existing: false });
    },

    transition(id, to, meta, taint) {
      return move(id, to, meta, taint);
    },

    supersede(newId, oldId, taint, meta = {}) {
      const label = runLabel(taint);
      if (!label.ok) return label;
      if (newId === oldId)
        return err({ code: 'invalid_input', message: 'a node cannot supersede itself' });
      const a = rawRow(newId);
      const b = rawRow(oldId);
      if (!a || !canSee(a.visibility, label.value)) return notFound(newId);
      if (!b || !canSee(b.visibility, label.value)) return notFound(oldId);
      if (a.type !== b.type)
        return err({ code: 'invalid_input', message: `a ${a.type} cannot supersede a ${b.type}` });
      // An edge whose ends share nobody is refused: the old one then stays as it is.
      if (repo.link(newId, oldId, 'supersedes', taint).id === '')
        return err({ code: 'taint_empty_intersection', message: 'no shared audience' });
      if (b.phase === 'closed') return ok(undefined);
      const to = b.type === 'fact' || b.type === 'impression' ? 'superseded' : 'closed';
      const m = move(
        oldId,
        to,
        { reason: 'a newer one replaces it', ...meta, detail: { by: newId } },
        taint,
      );
      return m.ok ? ok(undefined) : m;
    },

    expireSituations(nowMs, { staleHours }) {
      const out = { ended: [] as string[], closed: [] as string[] };
      const staleBefore = nowMs - staleHours * HOUR;
      const rows = db
        .prepare(
          `SELECT * FROM mind_nodes WHERE type = 'situation' AND status IN ('upcoming', 'ongoing', 'ended')
           ORDER BY rowid LIMIT 2000`,
        )
        .all()
        .map(mindNodeFromRow);
      for (const n of rows) {
        // Bookkeeping: each node keeps its own label.
        const own = createTaint(n.visibility);
        const updated = Date.parse(n.updatedAt);
        const to = (status: 'ended' | 'closed', reason: string): void => {
          if (!checkMove('situation', n.status, status).ok) return;
          const r = repo.updateNode(n.id, { status }, n.visibility, own, {
            event: 'status',
            reason,
          });
          if (r.ok) out[status].push(n.id);
        };
        if (n.status === 'ended') {
          if (updated < staleBefore) to('closed', 'ended a while ago');
          continue;
        }
        const validUntil = typeof n.data.validUntil === 'string' ? n.data.validUntil : undefined;
        const endIso = n.endsAt ?? validUntil;
        const end = endIso !== undefined ? Date.parse(endIso) : NaN;
        if (Number.isFinite(end)) {
          if (end <= nowMs) to('ended', 'its time is over');
        } else if (updated < staleBefore) to('closed', 'not said again for a while');
      }
      return out;
    },

    endAwaySituations(personId, atMs) {
      const at = new Date(atMs).toISOString();
      const rows = db
        .prepare<[string, string, string]>(
          `SELECT * FROM mind_nodes WHERE type = 'situation' AND status IN ('upcoming', 'ongoing')
           AND json_extract(data_json, '$.away') = 1 AND created_at < ? AND ${aboutPersonSql} LIMIT 200`,
        )
        .all(at, personId, personId)
        .map(mindNodeFromRow);
      const closed: string[] = [];
      for (const n of rows) {
        const r = repo.updateNode(
          n.id,
          { status: 'closed' },
          n.visibility,
          createTaint(n.visibility),
          {
            event: 'status',
            reason: 'they wrote again',
          },
        );
        if (r.ok) closed.push(n.id);
      }
      return closed;
    },

    markAsked(askId, messageId, taint) {
      const label = runLabel(taint);
      if (!label.ok) return label;
      const n = rawRow(askId);
      if (n?.type !== 'ask' || !canSee(n.visibility, label.value)) return notFound(askId);
      if (n.status === 'asked') return ok(n);
      const m = checkMove('ask', n.status, 'asked');
      if (!m.ok) return m;
      const r = repo.updateNode(
        askId,
        {
          status: 'asked',
          data: { ...n.data, askedAt: nowIso(), askedMessage: messageId.slice(0, 120) },
        },
        label.value,
        taint,
        { event: 'status', reason: 'the question went out' },
      );
      if (!r.ok) return r;
      addRefs(askId, [{ type: 'message', id: messageId }]);
      return r;
    },

    markOffered(ids, messageId, taint) {
      const label = runLabel(taint);
      if (!label.ok) return label;
      for (const id of ids) {
        const n = rawRow(id);
        if (n?.type !== 'deliverable' || !canSee(n.visibility, label.value)) return notFound(id);
        if (n.status !== 'ready') continue;
        const r = repo.updateNode(
          id,
          {
            status: 'offered',
            data: { ...n.data, offeredAt: nowIso(), offeredMessage: messageId.slice(0, 120) },
          },
          label.value,
          taint,
          { event: 'status', reason: 'offered in a short line; the rest on request' },
        );
        if (!r.ok) return r;
        addRefs(id, [{ type: 'message', id: messageId }]);
      }
      return ok(undefined);
    },

    personNow(personId, audience, nowMs): PersonNow {
      const recent = new Date(nowMs - 2 * DAY).toISOString();
      const nodes = select(
        `type IN ('commitment', 'deliverable', 'situation', 'ask', 'fact', 'impression')
         AND ${aboutPersonSql} AND (phase IN ('active', 'waiting') OR (phase = 'done' AND updated_at >= ?))`,
        [personId, personId, recent],
        audience,
        'ORDER BY updated_at DESC, rowid DESC LIMIT 400',
      );
      const ids = new Set(nodes.map((n) => n.id));
      const edges = repo
        .edgesOf([...ids], audience)
        .filter((e) => ids.has(e.fromId) && ids.has(e.toId))
        .map((e) => ({ fromId: e.fromId, toId: e.toId, kind: e.kind }));
      // A node a newer one supersedes is history: the newer one speaks for it.
      const superseded = new Set(
        edges.filter((e) => e.kind === 'supersedes' && e.fromId !== e.toId).map((e) => e.toId),
      );
      const of = (t: MindNodeType): MindNode[] =>
        nodes.filter((n) => n.type === t && !superseded.has(n.id));
      const byCreated = (a: MindNode, b: MindNode): number =>
        a.createdAt.localeCompare(b.createdAt);
      const commitments = of('commitment').sort(byCreated);
      const deliverables = of('deliverable').sort(byCreated);
      const situations = of('situation').sort(byCreated);
      const asks = of('ask').sort(byCreated);
      const facts = of('fact')
        .filter((n) => n.status === 'current')
        .slice(0, 20);
      const impression = of('impression').find((n) => n.status === 'current') ?? null;
      return {
        commitments,
        deliverables,
        situations,
        asks,
        facts,
        impression,
        edges: edges.filter((e) => !superseded.has(e.fromId) && !superseded.has(e.toId)),
        label: joinAll([
          ...commitments,
          ...deliverables,
          ...situations,
          ...asks,
          ...facts,
          ...(impression ? [impression] : []),
        ]),
      };
    },

    selfNow(audience, nowMs): SelfNow {
      // Her own inner life: content items are the owner's work queue (the hub and the content
      // worker carry them); counted here they crowded her curiosities out of "on her mind".
      const focus = select(
        "type IN ('curiosity', 'project', 'habit') AND phase = 'active'",
        [],
        audience,
        'ORDER BY last_touched_at DESC LIMIT 200',
      )
        .map((n) => ({ n, s: activationAt(n, nowMs) + (n.score ?? 0) * 0.5 }))
        .sort((a, b) => b.s - a.s)
        .slice(0, 5)
        .map((x) => x.n);
      const week = new Date(nowMs - 7 * DAY).toISOString();
      const results = select(
        "type = 'result' AND (phase IN ('active', 'waiting') OR created_at >= ?)",
        [week],
        audience,
        'ORDER BY created_at DESC LIMIT 5',
      );
      const gaps = select(
        "type = 'gap' AND phase IN ('active', 'waiting')",
        [],
        audience,
        'ORDER BY updated_at DESC LIMIT 5',
      );
      const capabilities = select(
        "type = 'capability'",
        [],
        audience,
        "ORDER BY CASE status WHEN 'available' THEN 1 ELSE 0 END, title LIMIT 40",
      );
      const introductions = select(
        "type = 'episode' AND status = 'recorded' AND json_extract(data_json, '$.kind') = 'introduction'",
        [],
        audience,
        'ORDER BY created_at LIMIT 10',
      );
      return {
        focus,
        results,
        gaps,
        capabilities,
        introductions,
        label: joinAll([...focus, ...results, ...gaps, ...capabilities, ...introductions]),
      };
    },

    since(audience, sinceMs, personId) {
      const ve = visibilitySql('e.visibility_json', audience);
      const vn = visibilitySql('n.visibility_json', audience);
      const personSql =
        personId !== undefined
          ? `AND (n.person_id = ? OR n.id IN (SELECT node_id FROM mind_node_people WHERE person_id = ?))`
          : '';
      const rows = db
        .prepare<
          unknown[],
          {
            ts: string;
            node_id: string;
            type: string;
            data_json: string;
            ntype: MindNodeType;
            title: string;
            visibility_json: string;
          }
        >(
          `SELECT e.ts, e.node_id, e.type, e.data_json, n.type AS ntype, n.title, e.visibility_json
           FROM mind_events e JOIN mind_nodes n ON n.id = e.node_id
           WHERE e.ts_ms > ? AND ${ve.sql} AND ${vn.sql}
             AND e.type NOT IN ('thought', 'linked', 'score', 'perceived', 'recommitted')
             AND n.type NOT IN ('person', 'episode') ${personSql}
           ORDER BY e.id LIMIT 100`,
        )
        .all(
          sinceMs,
          ...ve.params,
          ...vn.params,
          ...(personId !== undefined ? [personId, personId] : []),
        );
      return rows.map((r): MindEventView => {
        const d = dataSchema.safeParse(safeJson(r.data_json)).data ?? {};
        const prev = dataSchema.safeParse(d.prev).data ?? {};
        const status = typeof d.status === 'string' ? d.status : undefined;
        const prevStatus = typeof prev.status === 'string' ? prev.status : undefined;
        const summary =
          r.type === 'created'
            ? `new ${r.ntype}${status ? ` (${status})` : ''}`
            : status !== undefined
              ? `${r.ntype} ${prevStatus ?? '?'} → ${status}`
              : `${r.ntype} ${r.type}`;
        return {
          ts: r.ts,
          nodeId: r.node_id,
          nodeType: r.ntype,
          title: r.title,
          type: r.type,
          summary,
          visibility: parseJsonColumn(
            visibilitySchema,
            r.visibility_json,
            'mind_events.visibility_json',
          ),
        };
      });
    },

    workingSet(focus, audience, k, nowMs) {
      const dayAgo = new Date(nowMs - DAY).toISOString();
      const pool = new Map<string, MindNode>();
      for (const n of select(
        `type != 'person' AND (phase IN ('active', 'waiting')
           OR (type = 'deliverable' AND delivered_at IS NULL AND phase != 'closed')
           OR (type = 'commitment' AND status = 'fulfilled' AND delivered_at IS NULL))
         AND (type != 'episode' OR created_at >= ?)`,
        [dayAgo],
        audience,
        'ORDER BY activated_at IS NULL, activated_at DESC, updated_at DESC LIMIT 400',
      ))
        pool.set(n.id, n);
      const fWords = contentWords(focus.text);
      if (fWords.size > 0) {
        const q = [...fWords].map((w) => `"${w.replace(/"/g, '')}"*`).join(' OR ');
        const hits = db
          .prepare<[string], { node_id: string }>(
            'SELECT node_id FROM mind_nodes_fts WHERE mind_nodes_fts MATCH ? ORDER BY rank LIMIT 60',
          )
          .all(q)
          .map((h) => h.node_id)
          .filter((id) => !pool.has(id));
        if (hits.length > 0)
          for (const n of select(
            `id IN (${hits.map(() => '?').join(',')}) AND type NOT IN ('person', 'episode') AND phase != 'closed'`,
            hits,
            audience,
          ))
            pool.set(n.id, n);
      }
      const vectorOf = (id: string): Float32Array | undefined => {
        if (!focus.vector || deps.vectorModel === undefined) return undefined;
        const r = db
          .prepare<[string, string], { vector: Buffer }>(
            'SELECT vector FROM mind_node_vectors WHERE node_id = ? AND model = ?',
          )
          .get(id, deps.vectorModel);
        return r ? fromBlob(r.vector) : undefined;
      };
      const scoreOf = (n: MindNode): WorkingItem => {
        const why: string[] = [];
        const act = activationAt(n, nowMs);
        const aFactor = 0.5 + 0.5 * act;
        if (act >= 0.5) why.push('on her mind');
        let overlap = 0;
        const v = focus.vector ? vectorOf(n.id) : undefined;
        if (focus.vector && v) overlap = Math.max(0, cosine(focus.vector, v));
        else if (fWords.size > 0) {
          const nWords = contentWords(`${n.title} ${n.body}`);
          let both = 0;
          for (const w of fWords) if (nWords.has(w)) both++;
          overlap = Math.min(1, both / Math.min(fWords.size, 6));
        }
        if (overlap >= 0.3) why.push('matches the focus');
        const aboutSpeaker =
          focus.personId !== undefined &&
          (n.personId === focus.personId ||
            (n.people ?? []).some((p) => p.personId === focus.personId));
        if (aboutSpeaker) why.push('about the person here');
        const rel = 0.25 + overlap + (aboutSpeaker ? 0.75 : 0);
        let urgency = 1;
        const due = n.dueAt ? Date.parse(n.dueAt) : undefined;
        if (n.type === 'commitment') {
          if (n.status === 'fulfilled') {
            urgency = 1.5;
            why.push('done, not handed over');
          } else if (due !== undefined && due < nowMs) {
            urgency = 2;
            why.push('overdue');
          } else if (due !== undefined && due - nowMs < DAY) {
            urgency = 1.6;
            why.push('due soon');
          } else urgency = 1.2;
        } else if (n.type === 'deliverable' && !n.deliveredAt && n.status === 'offered') {
          urgency = 1;
          why.push('offered, waits for them to want it');
        } else if (n.type === 'deliverable' && !n.deliveredAt) {
          urgency = 1.6;
          why.push('ready to hand over');
        } else if (n.type === 'ask' && n.status === 'pending') urgency = 1.3;
        else if (n.type === 'situation') {
          const ends = n.endsAt ? Date.parse(n.endsAt) : undefined;
          if (n.status === 'ended' || (ends !== undefined && ends < nowMs && nowMs - ends < DAY)) {
            urgency = 1.3;
            why.push('just ended');
          } else urgency = 1.1;
        } else if (n.type === 'gap') urgency = 1.1;
        const grounded =
          n.groundId !== null && n.groundId !== undefined
            ? true
            : (n.people ?? []).length > 0 || n.origin === 'conversation' || n.origin === 'owner';
        const ground = grounded ? 1 : n.origin === 'reading' ? 0.4 : 0.7;
        if (!grounded && n.origin === 'reading') why.push('from reading only');
        return { node: n, score: aFactor * rel * urgency * ground, why };
      };
      const scored = new Map<string, WorkingItem>();
      for (const n of pool.values()) scored.set(n.id, scoreOf(n));
      // One hop of spreading along visible edges, among visible nodes.
      const top = [...scored.values()]
        .sort((a, b) => b.score - a.score)
        .slice(0, Math.max(k * 2, 10));
      const topScore = new Map(top.map((t) => [t.node.id, t.score]));
      const spread = new Map<string, { add: number; from: string }>();
      for (const e of repo.edgesOf([...topScore.keys()], audience)) {
        for (const [src, dst] of [
          [e.fromId, e.toId],
          [e.toId, e.fromId],
        ] as const) {
          const s = topScore.get(src);
          if (s === undefined || src === dst) continue;
          const add = 0.3 * s;
          if ((spread.get(dst)?.add ?? 0) < add) spread.set(dst, { add, from: src });
        }
      }
      for (const [id, { add, from }] of spread) {
        let item = scored.get(id);
        if (!item) {
          const n = repo.get(id, audience);
          if (!n || n.type === 'person' || n.phase === 'closed') continue;
          item = { node: n, score: 0, why: [] };
          scored.set(id, item);
        }
        item.score += add;
        item.why.push(`linked to ${scored.get(from)?.node.title.slice(0, 40) ?? from}`);
      }
      const ranked = [...scored.values()].sort((a, b) => b.score - a.score);
      const items = ranked.slice(0, Math.max(0, k));
      return {
        items,
        leftOut: ranked
          .slice(items.length, items.length + 20)
          .map((i) => ({ id: i.node.id, score: i.score })),
        label: joinAll(items.map((i) => i.node)),
      };
    },
  };
  return store;
}

/** Thrown inside a transaction to roll it back with an expected error. */
class FulfilAbort extends Error {
  constructor(readonly error: MindStoreError) {
    super(error.message);
  }
}

function safeJson(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return undefined;
  }
}

/** The join of the labels of nodes all visible to one audience (never empty for such a set). */
function joinAll(nodes: readonly MindNode[]): Visibility {
  let label: Visibility = PUBLIC;
  for (const n of nodes) {
    const j = joinTaint(label, n.visibility);
    if (j.ok) label = j.value;
  }
  return label;
}

/**
 * Node vectors for relevance: store one, and list nodes whose vector is
 * missing or stale for a model. A maintenance job reads the texts only to
 * embed them; the vectors are read back only through their nodes.
 */
export interface MindNodeVectors {
  put(nodeId: string, model: string, vector: Float32Array, hash: string): void;
  pending(model: string, limit: number): { id: string; text: string; hash: string }[];
}

/** Create the SQLite {@link MindNodeVectors}. */
export function createMindNodeVectors(db: Db, deps: { clock: Clock }): MindNodeVectors {
  return {
    put(nodeId, model, vector, hash) {
      db.prepare(
        `INSERT INTO mind_node_vectors (node_id, model, dims, vector, content_hash, updated_ms) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (node_id, model) DO UPDATE SET dims = excluded.dims, vector = excluded.vector,
           content_hash = excluded.content_hash, updated_ms = excluded.updated_ms`,
      ).run(nodeId, model, vector.length, toBlob(vector), hash, deps.clock.nowMs());
    },
    pending(model, limit) {
      const rows = db
        .prepare<[string], { id: string; title: string; body: string; hash: string | null }>(
          `SELECT n.id, n.title, n.body, v.content_hash AS hash FROM mind_nodes n
           LEFT JOIN mind_node_vectors v ON v.node_id = n.id AND v.model = ?
           WHERE n.type NOT IN ('person', 'episode') AND n.phase != 'closed'
           ORDER BY n.updated_at DESC`,
        )
        .all(model);
      const out: { id: string; text: string; hash: string }[] = [];
      for (const r of rows) {
        const text = `${r.title}\n${r.body}`;
        const hash = embeddingHash(text);
        if (r.hash !== hash) out.push({ id: r.id, text, hash });
        if (out.length >= limit) break;
      }
      return out;
    },
  };
}

/**
 * The owner's moves on her mind from the admin: move a node, answer an ask,
 * decide on something she lacks. Each runs with the node's own label as the
 * taint, so the owner's action neither widens nor narrows who may see it.
 */
export interface MindAdminPorts {
  transition(id: string, to: string, reason?: string): Result<MindNode, MindStoreError>;
  answerAsk(askId: string, text: string): Result<{ resumed: string[] }, MindStoreError>;
  /**
   * Grant (resolved) or decline (wontfix) a gap; also accepts a capability node,
   * which a grant makes available and a decline marks missing.
   */
  decideCapability(
    id: string,
    decision: 'grant' | 'decline',
    note?: string,
  ): Result<MindNode, MindStoreError>;
}

/** Create the {@link MindAdminPorts} over a store. */
export function createMindAdminPorts(store: MindStore): MindAdminPorts {
  const own = (id: string): Result<Taint, MindStoreError> => {
    const label = store.labelOf(id);
    return label === undefined
      ? err({ code: 'not_found', message: `no node ${id}` })
      : ok(createTaint(label));
  };
  return {
    transition(id, to, reason) {
      const t = own(id);
      if (!t.ok) return t;
      return store.transition(
        id,
        to,
        { reason: reason ?? 'the owner moved it', detail: { actor: 'owner' } },
        t.value,
      );
    },
    answerAsk(askId, text) {
      const t = own(askId);
      if (!t.ok) return t;
      return store.answer(askId, text, t.value);
    },
    decideCapability(id, decision, note) {
      const t = own(id);
      if (!t.ok) return t;
      const label = t.value.current();
      if (!label.ok) return label;
      const n = store.get(id, label.value);
      if (!n) return err({ code: 'not_found', message: `no node ${id}` });
      const to =
        n.type === 'gap'
          ? decision === 'grant'
            ? 'resolved'
            : 'wontfix'
          : n.type === 'capability'
            ? decision === 'grant'
              ? 'available'
              : 'missing'
            : undefined;
      if (to === undefined)
        return err({
          code: 'invalid_state',
          message: `${id} is a ${n.type}, not a gap or capability`,
        });
      return store.transition(
        id,
        to,
        {
          reason: `the owner ${decision === 'grant' ? 'granted' : 'declined'} it${note ? `: ${note.slice(0, 200)}` : ''}`,
          detail: { actor: 'owner', decision },
        },
        t.value,
      );
    },
  };
}
