import type { PersonId } from '@yuki/kernel';
import { createTaint, privateTo, type MindStore } from '@yuki/memory';

/** The owner's listening session as the mind keeps it (a `situation` node). */
export type ListeningSituation = {
  id: string;
  /** The track key it was last about. */
  key: string;
  artist: string;
  track: string;
  startedAtMs: number;
};

/** What a listening situation says (title, end, details). */
export type ListeningUpdate = {
  title: string;
  endsAt: string;
  data: Record<string, unknown>;
};

/**
 * The part of the mind the music sense writes: the owner's listening as one
 * `situation` with an end, and sparks grounded on the owner. Everything is
 * written private to the owner.
 */
export interface MusicMind {
  /** The owner's open listening situation (after a restart), if any. */
  openSituation(): ListeningSituation | undefined;
  /** Start a listening situation; its id, or undefined when it could not be written. */
  startSituation(u: ListeningUpdate): string | undefined;
  /** The track changed or it goes on: a new title, end and details. */
  updateSituation(id: string, u: ListeningUpdate): void;
  /** The listening stopped. */
  endSituation(id: string): void;
  /** A spark about the owner's music (a new artist, a favourite again), grounded on the owner. */
  spark(s: { text: string; strength: number; ref: string }): string | undefined;
}

/** The sparks entry point of her mind (the slow loop's `spark`), as far as music needs it. */
export type MusicSparkFn = (input: {
  kind: 'music';
  text: string;
  strength: number;
  audience: ReturnType<typeof privateTo>;
  personId: PersonId;
  ref?: string;
  groundId?: string;
}) => string | undefined;

/**
 * The {@link MusicMind} over the mind store. The situation is a node of type
 * `situation` about the owner (`data.source: music`); sparks go through her
 * sparks (`spark`), grounded on the owner's person anchor, so what her mind
 * thinks about it starts from the owner, not from something she read.
 */
export function createMusicMindAdapter(deps: {
  mind: Pick<
    MindStore,
    'list' | 'createNode' | 'updateNode' | 'setEndsAt' | 'transition' | 'ensurePerson'
  >;
  ownerId: PersonId;
  spark: MusicSparkFn | undefined;
}): MusicMind {
  const label = privateTo(deps.ownerId);
  const taint = () => createTaint(label);
  return {
    openSituation() {
      const n = deps.mind
        .list(label, {
          types: ['situation'],
          statuses: ['ongoing'],
          personId: deps.ownerId,
          order: 'created',
          limit: 50,
        })
        .find((x) => x.data.source === 'music');
      if (!n) return undefined;
      const key = typeof n.data.key === 'string' ? n.data.key : '';
      const started = Date.parse(
        typeof n.data.startedAt === 'string' ? n.data.startedAt : n.createdAt,
      );
      const str = (v: unknown) => (typeof v === 'string' ? v : '');
      return {
        id: n.id,
        key,
        artist: str(n.data.artist),
        track: str(n.data.track),
        startedAtMs: Number.isNaN(started) ? 0 : started,
      };
    },
    startSituation(u) {
      const r = deps.mind.createNode(
        {
          type: 'situation',
          title: u.title.slice(0, 200),
          status: 'ongoing',
          // Perceived from the owner's world, like a percept's episode.
          origin: 'conversation',
          personId: deps.ownerId,
          endsAt: u.endsAt,
          groundId: deps.mind.ensurePerson(deps.ownerId),
          data: { ...u.data, source: 'music' },
          people: [{ personId: deps.ownerId, role: 'about' }],
        },
        taint(),
      );
      return r.ok ? r.value.id : undefined;
    },
    updateSituation(id, u) {
      deps.mind.updateNode(
        id,
        { title: u.title.slice(0, 200), data: { ...u.data, source: 'music' } },
        label,
        taint(),
        { reason: 'still listening' },
      );
      deps.mind.setEndsAt(id, u.endsAt, taint(), { reason: 'still listening' });
    },
    endSituation(id) {
      deps.mind.transition(id, 'ended', { reason: 'the music stopped' }, taint());
    },
    spark(s) {
      return deps.spark?.({
        kind: 'music',
        text: s.text,
        strength: s.strength,
        audience: label,
        personId: deps.ownerId,
        ref: s.ref,
        groundId: deps.mind.ensurePerson(deps.ownerId),
      });
    },
  };
}
