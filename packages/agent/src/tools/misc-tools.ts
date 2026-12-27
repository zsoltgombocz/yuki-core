import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { z } from 'zod';
import { err, ok, toIsoWithOffset, zonedParts, type Result } from '@yuki/kernel';
import { dataBlock } from '@yuki/context';
import { canSee, effectiveOutreach, privateTo } from '@yuki/memory';
import {
  APPEARANCE_MAX_CHARS,
  PERSONA_TARGET_NAMES,
  personaEditSchema,
  readAppearance,
} from '@yuki/persona';
import { defineTool, toolError, type AnyTool, type ToolFailure } from '../tool.js';
import { resolvePerson, type BuiltinDeps } from './deps.js';

const NOTE_MAX_BYTES = 200_000;
/** The most entries one notes listing shows. */
export const NOTES_LIST_MAX = 200;
/** The most entries a listing walks before it stops (a very large folder). */
const NOTES_WALK_MAX = 5000;
const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

/**
 * Resolve a notes path confined to `notesDir`: no absolute paths, no `..`,
 * and no symlink that leads outside.
 */
export function confineNotePath(notesDir: string, path: string): Result<string, ToolFailure> {
  if (path.includes('\0') || isAbsolute(path) || path.split(/[\\/]/).includes('..')) {
    return err(
      toolError('bad_path', 'paths are relative to your notes folder and may not contain ..'),
    );
  }
  mkdirSync(notesDir, { recursive: true });
  const root = realpathSync(notesDir);
  const target = resolve(root, path);
  if (!target.startsWith(root + sep))
    return err(toolError('bad_path', 'path is outside your notes folder'));
  // walk up to the deepest existing ancestor and check its real location
  let probe = target;
  while (!existsSync(probe)) probe = dirname(probe);
  const real = realpathSync(probe);
  if (real !== root && !real.startsWith(root + sep))
    return err(toolError('bad_path', 'path leads outside your notes folder'));
  return ok(target);
}

/**
 * The files and folders under `dir` (a confined path inside `notesDir`),
 * relative to the notes folder with `/` separators, folders ending in `/`,
 * sorted, at most {@link NOTES_LIST_MAX}. Symbolic links are left out, so a
 * listing never shows names from outside the notes folder.
 */
export function listNotes(notesDir: string, dir: string): { entries: string[]; more: number } {
  const root = realpathSync(notesDir);
  const found: string[] = [];
  const walk = (abs: string): void => {
    if (found.length >= NOTES_WALK_MAX) return;
    const items = readdirSync(abs, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    for (const it of items) {
      if (found.length >= NOTES_WALK_MAX) return;
      const child = join(abs, it.name);
      const rel = relative(root, child).split(sep).join('/');
      if (it.isDirectory()) {
        found.push(`${rel}/`);
        walk(child);
      } else if (it.isFile()) found.push(rel);
    }
  };
  walk(realpathSync(dir));
  found.sort();
  return {
    entries: found.slice(0, NOTES_LIST_MAX),
    more: Math.max(0, found.length - NOTES_LIST_MAX),
  };
}

const listingText = (l: { entries: string[]; more: number }): string =>
  l.entries.length === 0
    ? '(empty)'
    : l.entries.join('\n') + (l.more > 0 ? `\n… and ${String(l.more)} more` : '');

/** notes_list, notes_read, notes_write, send_message, share_later, propose_change, time_now, my_appearance. */
export function miscTools(deps: BuiltinDeps): AnyTool[] {
  return [
    defineTool({
      name: 'notes_list',
      description:
        'List your notes: the files and folders in your notes folder (paths relative to it, folders end in /). Give path to list only one folder. Use it to find a note before notes_read.',
      schema: z.strictObject({ path: z.string().min(1).max(200).optional() }),
      timeoutMs: 5000,
      resultCap: 12_000,
      execute(args) {
        let dir = deps.notesDir;
        if (args.path !== undefined && args.path.replace(/[\\/]+$/, '') !== '') {
          const p = confineNotePath(deps.notesDir, args.path.replace(/[\\/]+$/, ''));
          if (!p.ok) return Promise.resolve(p);
          if (!existsSync(p.value))
            return Promise.resolve(err(toolError('not_found', `no folder ${args.path}`)));
          if (!statSync(p.value).isDirectory())
            return Promise.resolve(
              err(toolError('not_a_folder', `${args.path} is a note; read it with notes_read`)),
            );
          dir = p.value;
        } else mkdirSync(dir, { recursive: true });
        return Promise.resolve(
          ok(
            dataBlock(
              'tool',
              { kind: 'note_list', path: args.path ?? '' },
              listingText(listNotes(deps.notesDir, dir)),
            ),
          ),
        );
      },
    }),

    defineTool({
      name: 'notes_read',
      description:
        'Read one of your notes (path relative to your notes folder). Use notes_list to see which notes you have.',
      schema: z.strictObject({ path: z.string().min(1).max(200) }),
      timeoutMs: 5000,
      resultCap: 20_000,
      execute(args) {
        const p = confineNotePath(deps.notesDir, args.path);
        if (!p.ok) return Promise.resolve(p);
        if (!existsSync(p.value))
          return Promise.resolve(err(toolError('not_found', `no note ${args.path}`)));
        if (statSync(p.value).isDirectory()) {
          // A folder is not a note: say so and show what is in it, so she can
          // pick one instead of failing blindly.
          const listing = listNotes(deps.notesDir, p.value);
          return Promise.resolve(
            err(
              toolError(
                'is_directory',
                `${args.path} is a folder, not a note; read one of the notes in it`,
                { entries: listing.entries, more: listing.more },
              ),
            ),
          );
        }
        return Promise.resolve(
          ok(
            dataBlock(
              'tool',
              { kind: 'note_file', path: args.path },
              readFileSync(p.value, 'utf8'),
            ),
          ),
        );
      },
    }),

    defineTool({
      name: 'notes_write',
      description:
        'Write or append to one of your notes. Notes are public: never put private things in them.',
      schema: z.strictObject({
        path: z.string().min(1).max(200),
        text: z.string().max(NOTE_MAX_BYTES),
        mode: z.enum(['overwrite', 'append']),
      }),
      timeoutMs: 5000,
      resultCap: 300,
      execute(args, ctx) {
        const label = ctx.taint.current();
        if (!label.ok || label.value.kind !== 'public') {
          return Promise.resolve(
            err(
              toolError(
                'private_run',
                'this conversation is private; use remember instead of notes',
              ),
            ),
          );
        }
        const p = confineNotePath(deps.notesDir, args.path);
        if (!p.ok) return Promise.resolve(p);
        mkdirSync(dirname(p.value), { recursive: true });
        if (args.mode === 'append') appendFileSync(p.value, args.text);
        else writeFileSync(p.value, args.text);
        const rel = relative(deps.notesDir, p.value).split(sep).join('/');
        deps.notify({ type: 'notes_write', path: rel, runId: ctx.runId });
        return Promise.resolve(ok(`Saved notes/${rel}.`));
      },
    }),

    defineTool({
      name: 'send_message',
      description:
        'Ask to message someone on your own initiative. It is not sent directly: the orchestrator decides when (quiet hours, active conversations).',
      schema: z.strictObject({
        person: z.string().min(1).describe('Name of the person.'),
        text: z
          .string()
          .min(1)
          .max(2000)
          .describe('What you want to tell them; you will write the final message then.'),
      }),
      timeoutMs: 5000,
      resultCap: 300,
      execute(args, ctx) {
        const p = resolvePerson(deps, ctx, args.person);
        if (!p.ok) return Promise.resolve(p);
        if (
          effectiveOutreach(
            deps.persons.get(p.value.id)?.settings,
            p.value.id,
            deps.config.owner.person_id,
          ) === 'disabled'
        ) {
          return Promise.resolve(
            err(
              toolError(
                'outreach_disabled',
                `${p.value.name} does not want messages you start yourself`,
              ),
            ),
          );
        }
        const label = ctx.taint.current();
        if (!label.ok) return Promise.resolve(err(toolError('taint_error', label.error.message)));
        // The message is written in this run: it may only go to someone allowed to see the run's content.
        if (!canSee(label.value, privateTo(p.value.id))) {
          return Promise.resolve(
            err(
              toolError(
                'visibility',
                `this conversation is private; you cannot pass it on to ${p.value.name}`,
              ),
            ),
          );
        }
        const r = deps.publisher.publish(
          deps.events.make({
            kind: 'proactive_request',
            source: 'internal',
            channel: 'internal:agent',
            addressed: false,
            visibility: privateTo(p.value.id),
            meta: { person: p.value.id, reason: args.text, origin: 'self', draft: args.text },
          }),
        );
        if (!r.ok) return Promise.resolve(err(toolError('publish_failed', r.error.message)));
        return Promise.resolve(
          ok(`Queued a message to ${p.value.name}; the orchestrator decides when it goes out.`),
        );
      },
    }),

    defineTool({
      name: 'share_later',
      description:
        'Keep something you found for a particular person, to share with them later. It is not sent now: ' +
        'when you next reach out to them, it may be what you write about (it expires after a few days).',
      schema: z.strictObject({
        person: z.string().min(1).describe('Name of the person.'),
        item: z.string().min(1).max(500).describe('What you found, in a sentence or two.'),
        why: z.string().min(1).max(300).describe('Why it made you think of them.'),
        url: z.url().max(500).optional(),
      }),
      runKinds: ['slow'],
      timeoutMs: 5000,
      resultCap: 300,
      execute(args, ctx) {
        const pool = deps.sharePool;
        if (!pool) return Promise.resolve(err(toolError('unavailable', 'no share pool here')));
        const p = resolvePerson(deps, ctx, args.person);
        if (!p.ok) return Promise.resolve(p);
        if (
          effectiveOutreach(
            deps.persons.get(p.value.id)?.settings,
            p.value.id,
            deps.config.owner.person_id,
          ) === 'disabled'
        ) {
          return Promise.resolve(
            err(
              toolError(
                'outreach_disabled',
                `${p.value.name} does not want messages you start yourself`,
              ),
            ),
          );
        }
        const label = ctx.taint.current();
        if (!label.ok) return Promise.resolve(err(toolError('taint_error', label.error.message)));
        // It will be told to this person: they must be allowed to see what it was written from.
        if (!canSee(label.value, privateTo(p.value.id))) {
          return Promise.resolve(
            err(
              toolError(
                'visibility',
                `this run read private content; it cannot be shared with ${p.value.name}`,
              ),
            ),
          );
        }
        pool.add({
          personId: p.value.id,
          item: args.item,
          why: args.why,
          ...(args.url !== undefined ? { url: args.url } : {}),
          visibility: label.value,
          runId: ctx.runId,
          days: pool.days,
        });
        return Promise.resolve(
          ok(`Kept for ${p.value.name}; you may share it when you next reach out to them.`),
        );
      },
    }),

    defineTool({
      name: 'propose_change',
      description:
        'Propose an edit to one of your persona files (character, lore, rules, style examples, voice). ' +
        'Give exact edits: "find" is text copied exactly from the file (it must occur once) and "replace" its new text; ' +
        'an empty "find" appends a new paragraph. Nothing changes until the owner applies it.',
      schema: z.strictObject({
        target: z.enum(PERSONA_TARGET_NAMES),
        edits: z.array(personaEditSchema).min(1).max(20),
        reason: z.string().min(1).max(1000),
      }),
      timeoutMs: 5000,
      resultCap: 300,
      execute(args, ctx) {
        const { id } = deps.proposals.create({
          target: args.target,
          diff: JSON.stringify({ edits: args.edits }),
          reason: args.reason,
        });
        deps.notify({ type: 'proposal', id, target: args.target, runId: ctx.runId });
        return Promise.resolve(
          ok(`Proposal ${id} stored. It changes nothing until the owner reviews and applies it.`),
        );
      },
    }),

    defineTool({
      name: 'time_now',
      description: 'The current local date and time.',
      schema: z.strictObject({}),
      timeoutMs: 1000,
      resultCap: 200,
      execute(_args, ctx) {
        const now = ctx.clock.now();
        const tz = deps.config.timezone;
        const p = zonedParts(now, tz);
        return Promise.resolve(
          ok(`${WEEKDAYS[p.weekday] ?? ''} ${toIsoWithOffset(now, tz)} (${tz})`),
        );
      },
    }),

    // Read-only and public: the owner's appearance notes (persona/appearance.md), read
    // from disk on each call, so they stay out of the prompt until they are relevant.
    defineTool({
      name: 'my_appearance',
      description:
        'Your appearance notes: how you look (face, hair, clothes, style). Read them when how you look matters.',
      schema: z.strictObject({}),
      timeoutMs: 2000,
      resultCap: APPEARANCE_MAX_CHARS + 200,
      execute() {
        if (deps.personaDir === undefined)
          return Promise.resolve(err(toolError('not_found', 'you have no appearance notes')));
        const r = readAppearance(deps.personaDir);
        if (!r.ok) return Promise.resolve(err(toolError('unavailable', r.error.message)));
        if (r.value === '')
          return Promise.resolve(err(toolError('not_found', 'you have no appearance notes')));
        return Promise.resolve(ok(r.value));
      },
    }),
  ];
}

/** The notes folder inside the workspace. */
export const notesSubdir = (workspaceDir: string): string => join(workspaceDir, 'notes');
