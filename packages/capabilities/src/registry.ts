import { createHash } from 'node:crypto';
import type { Clock, Logger, PersonId } from '@yuki/kernel';
import { PUBLIC, createTaint, type Audience } from '@yuki/memory';
import type { AnyTool, RunKind, ToolContext, ToolOutcome } from '@yuki/agent';
import {
  capabilityManifestSchema,
  type CapabilityManifest,
  type CapabilityModule,
  type CapabilityStatus,
  type LaneKind,
} from './manifest.js';
import type { CapabilityMind } from './mind-port.js';
import type { CapabilityStateStore } from './state-store.js';
import { errorText } from './error-text.js';

/** A gap seen this many times while it blocks a commitment becomes a question to the owner. */
export const GAP_ASK_AFTER = 2;

/** What a made-up tool name is recorded as (capability `tool:unknown`). */
export const UNKNOWN_TOOL = 'unknown';

/** A stable short hash of a made-up tool name, for the internal logs only. */
export function unknownToolHash(name: string): string {
  return createHash('sha256').update(name).digest('hex').slice(0, 12);
}

/**
 * Codes that mean "I cannot do this here" rather than "it went wrong this
 * time": a tool that does not exist or is not offered, or a request the tool's
 * schema cannot take.
 */
export const GAP_CODES: ReadonlySet<string> = new Set([
  'unknown_tool',
  'not_available',
  'invalid_arguments',
]);

/** What a lane cannot do, for her "abilities" line. */
export type Ability = {
  id: string;
  name: string;
  status: CapabilityStatus;
  /** Why it is not offered here (absent: it is). */
  notHere?: 'lane' | 'run' | 'private' | 'missing';
};

/** What the tool choice knows about a conversation turn. */
export type TurnTools = {
  /**
   * The owner's own turn (or a message she starts to the owner alone). False: another
   * person's turn, without the tools that answer only the owner. Absent: not known, all offered.
   */
  ownerTurn?: boolean;
};

/** The capability registry. */
export interface CapabilityRegistry {
  /**
   * Install a module. A new module, or a new version of one, gets its
   * capability node and one introduction episode; a restart with the same
   * version introduces nothing again.
   */
  install(m: CapabilityModule): void;
  /** Every installed manifest, in install order. */
  list(): CapabilityManifest[];
  /** Every tool of every installed module (for the tool registry). */
  allTools(): AnyTool[];
  /**
   * The tools a run may be offered: the same set everywhere except for safety
   * (code only in trusted lanes) and privacy (public writes not in private runs);
   * a conversation turn gets the focused set (no background-only tools), tools
   * that answer only the owner are left out of another person's turn, and tools for
   * asking the owner out of the owner's own turn.
   */
  toolsFor(lane: LaneKind, runKind: RunKind, audience?: Audience, turn?: TurnTools): AnyTool[];
  /** Every capability with whether this lane and run can use it (her "abilities" line). */
  abilities(lane: LaneKind, runKind: RunKind, audience?: Audience, turn?: TurnTools): Ability[];
  /** The capability a tool belongs to. */
  capabilityOf(tool: string): CapabilityManifest | undefined;
  /** Current status of a capability. */
  status(id: string): CapabilityStatus;
  /** The tool registry's outcome listener: the mind's counts and status, gaps and asks. */
  onOutcome(outcome: ToolOutcome, ctx: ToolContext): void;
}

/** Dependencies of {@link createCapabilityRegistry}. */
export type CapabilityRegistryDeps = {
  mind: CapabilityMind;
  state: CapabilityStateStore;
  clock: Clock;
  logger: Logger;
  /** The owner: a gap that blocks a commitment becomes a question to them. */
  ownerId: PersonId;
};

const hashOf = (m: CapabilityManifest): string =>
  createHash('sha256').update(JSON.stringify(m)).digest('hex').slice(0, 16);

/** Create the {@link CapabilityRegistry}. */
export function createCapabilityRegistry(deps: CapabilityRegistryDeps): CapabilityRegistry {
  const modules = new Map<string, CapabilityModule>();
  const toolOwner = new Map<string, string>();
  // Capability bookkeeping carries only tool names and codes, nothing said by
  // anyone, so it is written public whatever run it came from.
  const bookkeeping = () => createTaint(PUBLIC);

  /** A status as the mind keeps it, narrowed to the registry's three. */
  const asStatus = (s: string | undefined): CapabilityStatus | undefined =>
    s === 'available' || s === 'degraded' || s === 'missing' ? s : undefined;

  /**
   * The status: `missing` for a module not configured, else the mind's capability node
   * (degraded and recovered only by the mind store's recordOutcome).
   */
  const statusOf = (id: string): CapabilityStatus => {
    const m = modules.get(id);
    if (m?.manifest.status === 'missing') return 'missing';
    const live = m?.liveStatus?.();
    if (m) mirrorLive(m, live);
    if (live !== undefined) return live;
    return asStatus(deps.mind.capabilityStatus(id)) ?? 'available';
  };

  /** Modules whose live status is mirrored on their capability node now. */
  const liveShown = new Set<string>();
  /**
   * A live status (a spending cap reached) is written on the capability node when it
   * starts and taken back when it ends, so the monitor shows it too.
   */
  const mirrorLive = (m: CapabilityModule, live: CapabilityStatus | undefined): void => {
    const id = m.manifest.id;
    if (live === undefined && !liveShown.has(id)) return;
    if (live !== undefined && liveShown.has(id)) return;
    const status = live ?? 'available';
    const put = deps.mind.putCapability(
      nodeInput(m.manifest, status, live !== undefined ? 'stopped by its spending cap' : undefined),
      bookkeeping(),
    );
    if (!put.ok) return;
    if (live !== undefined) liveShown.add(id);
    else liveShown.delete(id);
  };

  const nodeInput = (m: CapabilityManifest, status: CapabilityStatus, lastError?: string) => ({
    capabilityId: m.id,
    name: m.name,
    purpose: m.purpose,
    version: m.version,
    tools: [...m.tools],
    status,
    ...(lastError !== undefined ? { lastError } : {}),
  });

  const sync = (m: CapabilityManifest): void => {
    const hash = hashOf(m);
    const prev = deps.state.get(m.id);
    if (prev?.manifestHash === hash && prev.nodeId !== null) return;
    // A new version starts available; the same version keeps what the mind holds,
    // except that a module once missing and now set up becomes available.
    const kept =
      prev?.version === m.version
        ? (asStatus(deps.mind.capabilityStatus(m.id)) ?? prev.status)
        : 'available';
    const status: CapabilityStatus =
      m.status === 'missing' ? 'missing' : kept === 'missing' ? 'available' : kept;
    const put = deps.mind.putCapability(nodeInput(m, status), bookkeeping());
    if (!put.ok) {
      // Not recorded: the next start tries again.
      deps.logger.warn({ capability: m.id, code: put.error.code }, 'capability node not written');
      return;
    }
    let introduced = prev?.introducedVersion ?? null;
    if (introduced !== m.version) {
      const intro = deps.mind.introduce(
        { capabilityId: m.id, nodeId: put.value.nodeId, version: m.version, text: m.introduction },
        bookkeeping(),
      );
      if (intro.ok) introduced = m.version;
      else
        deps.logger.warn(
          { capability: m.id, code: intro.error.code },
          'capability introduction not written',
        );
    }
    deps.state.put({
      id: m.id,
      version: m.version,
      manifestHash: hash,
      nodeId: put.value.nodeId,
      introducedVersion: introduced,
      status,
      lastCode: prev?.version === m.version ? prev.lastCode : null,
    });
    deps.logger.info(
      {
        capability: m.id,
        version: m.version,
        introduced: introduced === m.version && prev?.introducedVersion !== m.version,
      },
      'capability installed',
    );
  };

  const runAllows = (t: AnyTool, runKind: RunKind): boolean =>
    !t.runKinds || t.runKinds.includes(runKind);

  const laneAllows = (m: CapabilityManifest, lane: LaneKind): boolean => {
    if (m.lanes?.deny?.includes(lane) === true) return false;
    if (m.lanes?.allow && !m.lanes.allow.includes(lane)) return false;
    return true;
  };

  /** A tool this kind of run is not offered: its run kinds, or background-only in a conversation. */
  const notForRun = (m: CapabilityManifest, t: AnyTool, runKind: RunKind): boolean =>
    !runAllows(t, runKind) ||
    (runKind !== 'slow' && (m.backgroundOnlyTools ?? []).includes(t.name));

  const offered = (
    mod: CapabilityModule,
    lane: LaneKind,
    runKind: RunKind,
    audience: Audience | undefined,
    turn: TurnTools | undefined,
  ): AnyTool[] => {
    if (statusOf(mod.manifest.id) === 'missing' || !laneAllows(mod.manifest, lane)) return [];
    const publicOnly = new Set(mod.manifest.publicOnlyTools ?? []);
    const notThisTurn = new Set(
      runKind === 'slow' || turn?.ownerTurn === undefined
        ? []
        : turn.ownerTurn
          ? (mod.manifest.othersTurnTools ?? [])
          : (mod.manifest.ownerTurnTools ?? []),
    );
    return mod.tools.filter(
      (t) =>
        !notForRun(mod.manifest, t, runKind) &&
        !(audience?.kind === 'private' && publicOnly.has(t.name)) &&
        !notThisTurn.has(t.name),
    );
  };

  const gap = (outcome: ToolOutcome, ctx: ToolContext, capabilityId: string | undefined): void => {
    const code = outcome.code ?? 'failed';
    const capability = capabilityId ?? `tool:${outcome.tool}`;
    // The detail is built by code: names, codes and schema paths only.
    const detail =
      code === 'invalid_arguments' && outcome.badPaths && outcome.badPaths.length > 0
        ? `${errorText(outcome.tool, code)}: ${outcome.badPaths.slice(0, 5).join(', ')}`
        : errorText(outcome.tool, code);
    const g = deps.mind.recordGap({ capability, detail, runId: ctx.runId }, bookkeeping());
    if (!g.ok) {
      deps.logger.warn({ capability, code: g.error.code }, 'gap not recorded');
      return;
    }
    if (g.value.count < GAP_ASK_AFTER || ctx.commitmentId === undefined) return;
    // A gap that keeps blocking a commitment: ask the owner instead of retrying.
    // The ask carries the run's label (the commitment may be private).
    const name =
      capabilityId !== undefined
        ? (modules.get(capabilityId)?.manifest.name ?? capabilityId)
        : outcome.tool === UNKNOWN_TOOL
          ? 'a tool I do not have'
          : outcome.tool;
    const a = deps.mind.ask(
      {
        personId: deps.ownerId,
        question: `I'd need ${name} to do this (${detail}). Can you help?`,
        why: `it keeps blocking something I promised (${String(g.value.count)} times)`,
        blocks: ctx.commitmentId,
      },
      ctx.taint,
    );
    if (!a.ok) deps.logger.warn({ capability, code: a.error.code }, 'gap ask not recorded');
  };

  return {
    install(m) {
      const parsed = capabilityManifestSchema.safeParse(m.manifest);
      if (!parsed.success)
        throw new Error(`invalid capability manifest ${m.manifest.id}: ${parsed.error.message}`);
      const id = m.manifest.id;
      const names = m.tools.map((t) => t.name);
      const declared = new Set(m.manifest.tools);
      if (names.length !== declared.size || names.some((n) => !declared.has(n)))
        throw new Error(`capability ${id}: its tools do not match its manifest`);
      const prev = modules.get(id);
      for (const n of names) {
        const owner = toolOwner.get(n);
        if (owner !== undefined && owner !== id)
          throw new Error(`tool ${n} belongs to capability ${owner} already`);
      }
      if (prev) for (const t of prev.tools) toolOwner.delete(t.name);
      for (const n of names) toolOwner.set(n, id);
      modules.set(id, m);
      sync(m.manifest);
    },
    list: () => [...modules.values()].map((m) => m.manifest),
    allTools: () => [...modules.values()].flatMap((m) => m.tools),
    toolsFor: (lane, runKind, audience, turn) =>
      [...modules.values()].flatMap((m) => offered(m, lane, runKind, audience, turn)),
    abilities(lane, runKind, audience, turn) {
      return [...modules.values()].map((mod) => {
        const m = mod.manifest;
        const status = statusOf(m.id);
        const base = { id: m.id, name: m.name, status };
        if (status === 'missing') return { ...base, notHere: 'missing' as const };
        if (!laneAllows(m, lane)) return { ...base, notHere: 'lane' as const };
        if (mod.tools.every((t) => notForRun(m, t, runKind)))
          return { ...base, notHere: 'run' as const };
        if (offered(mod, lane, runKind, audience, turn).length === 0)
          return { ...base, notHere: 'private' as const };
        return base;
      });
    },
    capabilityOf: (tool) => {
      const id = toolOwner.get(tool);
      return id !== undefined ? modules.get(id)?.manifest : undefined;
    },
    status: statusOf,
    onOutcome(raw, ctx) {
      // A tool name the model made up is its own text: it never becomes a node
      // (capability and gap nodes are public). Only names from the registry are kept.
      const real = raw.known || toolOwner.has(raw.tool);
      if (!real)
        deps.logger.info(
          { run_id: ctx.runId, tool_hash: unknownToolHash(raw.tool) },
          'call of an unknown tool',
        );
      const outcome: ToolOutcome = real ? raw : { ...raw, tool: UNKNOWN_TOOL };
      const capabilityId = toolOwner.get(outcome.tool);
      deps.mind.recordOutcome(
        {
          tool: outcome.tool,
          ok: outcome.ok,
          ...(outcome.code !== undefined ? { code: outcome.code } : {}),
          runId: ctx.runId,
          runKind: ctx.runKind,
        },
        bookkeeping(),
      );
      if (!outcome.known || (outcome.code !== undefined && GAP_CODES.has(outcome.code))) {
        gap(outcome, ctx, outcome.known ? capabilityId : undefined);
        return;
      }
      if (capabilityId === undefined) return;
      // Counters for display only: whether the ability is failing is decided by the mind
      // store's recordOutcome above (the same failure twice in seven days), nowhere else.
      deps.state.recordOutcome({
        capabilityId,
        tool: outcome.tool,
        ok: outcome.ok,
        ...(outcome.code !== undefined ? { code: outcome.code } : {}),
        runId: ctx.runId,
        runKind: ctx.runKind,
      });
    },
  };
}
