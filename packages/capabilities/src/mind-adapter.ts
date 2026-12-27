import { err, ok, type AppError, type Result } from '@yuki/kernel';
import { PUBLIC, type MindNode, type MindStore } from '@yuki/memory';
import type { CapabilityMind, CapabilityNodeInput, MindNodeView } from './mind-port.js';

const toView = (n: MindNode): MindNodeView => ({
  id: n.id,
  type: n.type,
  title: n.title,
  status: n.status,
  visibility: n.visibility,
  ...('phase' in n ? { phase: (n as { phase?: string | null }).phase ?? null } : {}),
  ...('dueAt' in n ? { dueAt: (n as { dueAt?: string | null }).dueAt ?? null } : {}),
  ...('deliveredAt' in n
    ? { deliveredAt: (n as { deliveredAt?: string | null }).deliveredAt ?? null }
    : {}),
});

const appError = (e: { code: string; message: string }): AppError => ({
  code: e.code,
  message: e.message,
});

/**
 * The capability part of the mind, over the mind store: the shared contract
 * calls go straight through; a capability node is a `capability` node found by
 * `data.capabilityId` (one per module), and an introduction is an `episode`
 * node (`recorded`, linked `derived_from` its capability) that her state shows
 * until it is marked seen.
 */
export function createCapabilityMindAdapter(store: MindStore): CapabilityMind {
  const find = (capabilityId: string): MindNode | undefined =>
    store
      .list(PUBLIC, { types: ['capability'], limit: 500 })
      .find((n) => n.data.capabilityId === capabilityId);

  return {
    recordOutcome: (o, taint) => {
      store.recordOutcome(o, taint);
    },
    recordGap: (g, taint) => {
      const r = store.recordGap(g, taint);
      return r.ok ? r : err(appError(r.error));
    },
    ask: (input, taint) => {
      const r = store.ask(input, taint);
      return r.ok ? r : err(appError(r.error));
    },
    selfNow: (audience, nowMs) => {
      const s = store.selfNow(audience, nowMs);
      return {
        focus: s.focus.map(toView),
        results: s.results.map(toView),
        gaps: s.gaps.map(toView),
        capabilities: s.capabilities.map(toView),
        label: s.label,
      };
    },
    personNow: (personId, audience, nowMs) => {
      const p = store.personNow(personId, audience, nowMs);
      return {
        commitments: p.commitments.map(toView),
        deliverables: p.deliverables.map(toView),
        situations: p.situations.map(toView),
        asks: p.asks.map(toView),
        label: p.label,
      };
    },
    capabilityStatus: (capabilityId) => find(capabilityId)?.status,
    putCapability(c: CapabilityNodeInput, taint): Result<{ nodeId: string }, AppError> {
      const data = {
        capabilityId: c.capabilityId,
        version: c.version,
        tools: c.tools,
        ...(c.lastError !== undefined ? { lastError: c.lastError } : {}),
      };
      const existing = find(c.capabilityId);
      if (!existing) {
        const r = store.createNode(
          {
            type: 'capability',
            title: c.name,
            body: c.purpose,
            status: c.status,
            data,
            origin: 'builtin',
          },
          taint,
        );
        return r.ok ? ok({ nodeId: r.value.id }) : err(appError(r.error));
      }
      const r = store.updateNode(
        existing.id,
        { title: c.name, body: c.purpose, status: c.status, data: { ...existing.data, ...data } },
        PUBLIC,
        taint,
        { reason: `capability ${c.capabilityId} ${c.status}` },
      );
      return r.ok ? ok({ nodeId: existing.id }) : err(appError(r.error));
    },
    introduce(i, taint): Result<{ episodeId: string }, AppError> {
      const r = store.createNode(
        {
          type: 'episode',
          title: `New ability: ${i.capabilityId} (${i.version})`,
          body: i.text,
          status: 'recorded',
          data: { kind: 'introduction', capabilityId: i.capabilityId, version: i.version },
          origin: 'builtin',
        },
        taint,
      );
      if (!r.ok) return err(appError(r.error));
      store.link(r.value.id, i.nodeId, 'derived_from', taint);
      return ok({ episodeId: r.value.id });
    },
  };
}
