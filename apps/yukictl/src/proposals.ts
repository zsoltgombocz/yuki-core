import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createIdGenerator, createSystemClock, type Config } from '@yuki/kernel';
import { createProposalRepository, openDatabase } from '@yuki/memory';
import {
  PERSONA_TARGETS,
  applyPersonaEdits,
  parseProposalBody,
  type PersonaTarget,
} from '@yuki/persona';

const isTarget = (t: string): t is PersonaTarget => Object.hasOwn(PERSONA_TARGETS, t);

/**
 * `yukictl proposals list | show <id> | reject <id…>` and the two steps of
 * `apply`. Yuki's proposals are never applied automatically: the
 * owner reads them here and applies one with `sudo yukictl proposals apply
 * <id>`. The persona files are root-owned, so the server's wrapper runs
 * `render` as yuki (the new file goes to `{data_dir}/proposals/<id>.new`),
 * shows the owner the exact diff, installs it as root after a yes, then runs
 * `mark-applied` as yuki. Locally (development) `apply` does all of it.
 */
export function proposalsCommand(config: Config, args: string[], out: (l: string) => void): number {
  const [sub, ...ids] = args;
  const clock = createSystemClock();
  const db = openDatabase(join(config.paths.data_dir, 'yuki.db'));
  try {
    const proposals = createProposalRepository(db, { clock, ids: createIdGenerator({ clock }) });
    const render = (id: string): { target: PersonaTarget; text: string } | string => {
      const p = proposals.get(id);
      if (!p) return `${id}: no such proposal`;
      if (p.status !== 'open') return `${id}: already ${p.status}`;
      if (!isTarget(p.target)) return `${id}: unknown target ${p.target}`;
      const edits = parseProposalBody(p.diff);
      if (!edits.ok) return `${id}: ${edits.error.message}`;
      const file = join(config.paths.persona_dir, PERSONA_TARGETS[p.target]);
      let current = '';
      try {
        current = readFileSync(file, 'utf8');
      } catch {
        // A missing optional file (lore, voice) starts empty.
      }
      const next = applyPersonaEdits(current, edits.value);
      if (!next.ok) return `${id}: ${next.error.message}`;
      return { target: p.target, text: next.value };
    };

    if (sub === 'list') {
      const open = proposals.list('open');
      if (open.length === 0) out('no open proposals');
      for (const p of open) {
        const edits = parseProposalBody(p.diff);
        const n = edits.ok ? `${String(edits.value.length)} edit(s)` : 'free text';
        out(
          `${p.id}  ${p.target}  ${n}  (${p.ts.slice(0, 16).replace('T', ' ')})  ${p.reason ?? ''}`,
        );
      }
      return 0;
    }
    if (sub === 'show' && ids[0] !== undefined) {
      const p = proposals.get(ids[0]);
      if (!p) {
        out(`${ids[0]}: no such proposal`);
        return 1;
      }
      out(`${p.id}  ${p.target}  ${p.status}  ${p.ts}`);
      out(`reason: ${p.reason ?? ''}`);
      const edits = parseProposalBody(p.diff);
      if (!edits.ok) out(p.diff);
      else
        edits.value.forEach((e, i) => {
          out(`--- edit ${String(i + 1)}${e.find === '' ? ' (append)' : ''}`);
          if (e.find !== '') out(`- ${e.find.split('\n').join('\n- ')}`);
          out(`+ ${e.replace.split('\n').join('\n+ ')}`);
        });
      return 0;
    }
    if (sub === 'render' && ids[0] !== undefined) {
      const r = render(ids[0]);
      if (typeof r === 'string') {
        out(r);
        return 1;
      }
      const dir = join(config.paths.data_dir, 'proposals');
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      writeFileSync(join(dir, `${ids[0]}.new`), r.text, { mode: 0o600 });
      out(r.target);
      return 0;
    }
    if (sub === 'mark-applied' && ids[0] !== undefined) {
      if (!proposals.decide(ids[0], 'applied')) {
        out(`${ids[0]}: not open`);
        return 1;
      }
      out(`${ids[0]}: applied`);
      return 0;
    }
    if (sub === 'apply' && ids[0] !== undefined) {
      // Development: the persona folder is the owner's own checkout.
      const r = render(ids[0]);
      if (typeof r === 'string') {
        out(r);
        return 1;
      }
      writeFileSync(join(config.paths.persona_dir, PERSONA_TARGETS[r.target]), r.text);
      proposals.decide(ids[0], 'applied');
      out(`${ids[0]}: applied to ${PERSONA_TARGETS[r.target]}; restart Yuki to load it`);
      return 0;
    }
    if (sub === 'reject' && ids.length > 0) {
      let failed = 0;
      for (const id of ids) {
        if (proposals.decide(id, 'rejected')) out(`${id}: rejected`);
        else {
          out(`${id}: not open`);
          failed++;
        }
      }
      return failed > 0 ? 1 : 0;
    }
    out('usage: yukictl proposals list | show <id> | apply <id> | reject <id…>');
    return 2;
  } finally {
    db.close();
  }
}
