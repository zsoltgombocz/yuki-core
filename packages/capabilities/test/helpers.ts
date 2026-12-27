import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createFakeClock, createIdGenerator, createNullLogger, ok, unwrap } from '@yuki/kernel';
import { PUBLIC, createTaint, migrate, openDatabase, type Audience } from '@yuki/memory';
import type { RunKind, ToolContext } from '@yuki/agent';
import {
  createCapabilityRegistry,
  createCapabilityStateStore,
  createMediaRepository,
  createWorkspaceMedia,
  type CapabilityMind,
  type CapabilityNodeInput,
} from '../src/index.js';

export const OWNER = { id: 'discord:1000000000000000001', name: 'Morgan' };
export const TAYLOR = { id: 'discord:222222222222222222', name: 'Taylor' };

/** An in-memory stand-in for the mind store's capability part (tests only). */
export function createStubMind() {
  const nodes = new Map<string, CapabilityNodeInput & { nodeId: string }>();
  const intros: { capabilityId: string; version: string; text: string }[] = [];
  const outcomes: { tool: string; ok: boolean; code?: string; runKind: string }[] = [];
  const gaps = new Map<string, { id: string; count: number; details: string[] }>();
  const asks: { personId: string; question: string; why: string; blocks?: string }[] = [];
  const mind: CapabilityMind = {
    recordOutcome(o) {
      outcomes.push({
        tool: o.tool,
        ok: o.ok,
        runKind: o.runKind,
        ...(o.code !== undefined ? { code: o.code } : {}),
      });
    },
    recordGap(g) {
      const prev = gaps.get(g.capability) ?? {
        id: `gap-${String(gaps.size + 1)}`,
        count: 0,
        details: [],
      };
      prev.count++;
      prev.details.push(g.detail);
      gaps.set(g.capability, prev);
      return ok({ id: prev.id, count: prev.count });
    },
    ask(input) {
      const existing = asks.find((a) => a.question === input.question);
      if (existing) return ok({ id: 'ask-1', existing: true });
      asks.push(input);
      return ok({ id: `ask-${String(asks.length)}`, existing: false });
    },
    selfNow: () => ({ focus: [], results: [], gaps: [], capabilities: [], label: PUBLIC }),
    personNow: () => ({
      commitments: [],
      deliverables: [],
      situations: [],
      asks: [],
      label: PUBLIC,
    }),
    capabilityStatus: (id) => nodes.get(id)?.status,
    putCapability(c) {
      const nodeId = nodes.get(c.capabilityId)?.nodeId ?? `cap-${c.capabilityId}`;
      nodes.set(c.capabilityId, { ...c, nodeId });
      return ok({ nodeId });
    },
    introduce(i) {
      intros.push({ capabilityId: i.capabilityId, version: i.version, text: i.text });
      return ok({ episodeId: `ep-${String(intros.length)}` });
    },
  };
  return { mind, nodes, intros, outcomes, gaps, asks };
}

export function setup(opts: { db?: ReturnType<typeof openDatabase>; start?: string } = {}) {
  const clock = createFakeClock(opts.start ?? '2026-12-27T10:00:00Z');
  const ids = createIdGenerator({ clock });
  const db = opts.db ?? openDatabase(':memory:');
  unwrap(migrate(db, { clock }));
  const stub = createStubMind();
  const state = createCapabilityStateStore(db, { clock });
  const logger = createNullLogger();
  const make = () =>
    createCapabilityRegistry({ mind: stub.mind, state, clock, logger, ownerId: OWNER.id });
  const workspaceDir = mkdtempSync(join(tmpdir(), 'yuki-cap-'));
  const mediaRepo = createMediaRepository(db, { clock, ids });
  const media = createWorkspaceMedia({ workspaceDir, repo: mediaRepo, clock });
  const ctx = (
    audience: Audience,
    extra: Partial<ToolContext> & { runKind?: RunKind } = {},
  ): ToolContext => ({
    runId: 'run-test',
    runKind: 'chat',
    audience,
    taint: createTaint(audience),
    lane: 'lane-1',
    clock,
    signal: new AbortController().signal,
    ...extra,
  });
  return {
    db,
    clock,
    ids,
    stub,
    state,
    make,
    registry: make(),
    workspaceDir,
    mediaRepo,
    media,
    ctx,
    logger,
  };
}
