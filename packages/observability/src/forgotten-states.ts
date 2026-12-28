import type { Db } from '@yuki/memory';

/** What replaces the text of a State block that named a node since forgotten. */
export const FORGOTTEN_STATE_TEXT = '[redacted: this State named something that was forgotten]';

/**
 * The node id a State item points at (`<node>@<time>` for an event); abilities lines and
 * the "last time here" line point at none.
 */
function nodeIdOf(itemId: string): string | undefined {
  if (itemId.startsWith('abilities:') || itemId.startsWith('missed:')) return undefined;
  const at = itemId.indexOf('@');
  return at > 0 ? itemId.slice(0, at) : itemId;
}

/**
 * State blocks are kept as the model saw them, in run traces. When a node
 * they listed has since been removed (forgotten), the block's text still
 * quotes it: such a block is handed out with its text replaced (its ids and
 * scores stay, they carry no content).
 */
export function redactForgottenStates<T extends { text: string; items: readonly { id: string }[] }>(
  db: Db,
  blocks: readonly T[],
): T[] {
  const exists = db.prepare<[string], { one: number }>(
    'SELECT 1 AS one FROM mind_nodes WHERE id = ?',
  );
  const known = new Map<string, boolean>();
  const live = (id: string): boolean => {
    let v = known.get(id);
    if (v === undefined) {
      v = exists.get(id) !== undefined;
      known.set(id, v);
    }
    return v;
  };
  return blocks.map((b) =>
    b.items.some((i) => {
      const id = nodeIdOf(i.id);
      return id !== undefined && !live(id);
    })
      ? { ...b, text: FORGOTTEN_STATE_TEXT }
      : b,
  );
}
