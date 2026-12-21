import { join } from 'node:path';
import {
  createIdGenerator,
  formatHhMm,
  localDayKey,
  startOfLocalDay,
  type Clock,
  type Config,
} from '@yuki/kernel';
import { createJobRepository, createLlmCallRepository, openDatabase } from '@yuki/memory';
import { BACKUP_JOB, MIND_JOB, type BackupState } from '@yuki/slowloop';

/** Dependencies of {@link statusCommand}. */
export type StatusDeps = {
  clock: Clock;
  out: (line: string) => void;
  /** The installed core version, if known. */
  version: string | undefined;
  /** The systemd state of the daemon (`active`, `failed`, …); undefined where systemd is not asked. */
  serviceState: () => string | undefined;
  /** Database file (tests); default `{data_dir}/yuki.db`. */
  dbFile?: string;
};

/** What `yukictl status` reports (also its `--json` document). */
export type StatusReport = {
  version: string | null;
  service: string | null;
  mode: string;
  spend: { today: number; limit: number; innerLife: number };
  lastMessage: { user: string | null; yuki: string | null };
  mind: { enabled: boolean; ticksToday: number; openCuriosities: number };
  backup: {
    lastRunAt: string | null;
    targets: { name: string; ok: boolean | null; at: string | null; error: string | null }[];
  };
  embeddings: { enabled: boolean; vectors: number };
  features: { presence: boolean; web: boolean; groupChannels: number };
};

/**
 * `yukictl status`: one short look at the installation, read-only. The
 * version and service state, the mode, today's spend against the budget, when
 * someone last wrote and she last replied, the mind, the last backup per
 * target and which optional features are on. No message or memory content.
 */
export function statusCommand(config: Config, opts: { json: boolean }, deps: StatusDeps): number {
  const db = openDatabase(deps.dbFile ?? join(config.paths.data_dir, 'yuki.db'));
  try {
    const tz = config.timezone;
    const now = deps.clock.now();
    const jobs = createJobRepository(db, { clock: deps.clock });
    const calls = createLlmCallRepository(db, { clock: deps.clock, ids: createIdGenerator(deps) });
    const spend = calls.spendSince(startOfLocalDay(now, tz).getTime());
    const orch = (jobs.get('orchestrator')?.state ?? {}) as { mode?: string };
    const mind = (jobs.get(MIND_JOB)?.state ?? {}) as { day?: string; ticks?: number };
    const today = localDayKey(now, tz);
    const last = db
      .prepare<[], { role: string; ts: string | null }>(
        "SELECT role, max(ts) AS ts FROM messages WHERE role IN ('user', 'yuki') GROUP BY role",
      )
      .all();
    const openCuriosities =
      db
        .prepare<[], { n: number }>(
          "SELECT count(*) AS n FROM mind_nodes WHERE type = 'curiosity' AND status = 'open'",
        )
        .get()?.n ?? 0;
    const vectors =
      db
        .prepare<[string], { n: number }>('SELECT count(*) AS n FROM embeddings WHERE model = ?')
        .get(config.embeddings.model)?.n ?? 0;
    const backup = (jobs.get(BACKUP_JOB)?.state ?? {}) as Partial<BackupState>;
    const report: StatusReport = {
      version: deps.version ?? null,
      service: deps.serviceState() ?? null,
      mode: orch.mode ?? config.orchestrator.default_mode,
      spend: {
        today: spend.total,
        limit: config.llm.budget.daily_usd,
        innerLife: spend.innerLife,
      },
      lastMessage: {
        user: last.find((r) => r.role === 'user')?.ts ?? null,
        yuki: last.find((r) => r.role === 'yuki')?.ts ?? null,
      },
      mind: {
        enabled: config.mind.enabled,
        ticksToday: mind.day === today ? (mind.ticks ?? 0) : 0,
        openCuriosities,
      },
      backup: {
        lastRunAt: backup.lastRunAt ?? null,
        targets: config.slowloop.backup.targets.map((t) => {
          const b = backup.targets?.[t.name];
          return {
            name: t.name,
            ok: b ? b.ok : null,
            at: b?.at ?? null,
            error: b?.error ?? null,
          };
        }),
      },
      embeddings: { enabled: config.embeddings.enabled, vectors },
      features: {
        presence: config.discord.enabled && config.discord.presence.enabled,
        web: config.web.enabled,
        groupChannels: config.discord.channels.filter((c) => c.conversation.mode === 'group')
          .length,
      },
    };
    if (opts.json) {
      deps.out(JSON.stringify(report));
      return 0;
    }
    const when = (iso: string | null): string => {
      if (iso === null) return 'never';
      const d = new Date(iso);
      const day = localDayKey(d, tz);
      return day === today ? formatHhMm(d, tz) : `${day} ${formatHhMm(d, tz)}`;
    };
    const usd = (n: number): string => `$${n.toFixed(2)}`;
    deps.out(
      `yuki-core ${report.version ?? '?'}${report.service !== null ? ` · service ${report.service}` : ''} · mode ${report.mode}`,
    );
    deps.out(
      `spend today ${usd(report.spend.today)} of ${usd(report.spend.limit)} (inner life ${usd(report.spend.innerLife)})`,
    );
    deps.out(
      `last message to her ${when(report.lastMessage.user)} · her last message ${when(report.lastMessage.yuki)}`,
    );
    deps.out(
      report.mind.enabled
        ? `mind on · ${String(report.mind.ticksToday)} ticks today · ${String(report.mind.openCuriosities)} open curiosities`
        : 'mind off',
    );
    deps.out(`backup ${when(report.backup.lastRunAt)}`);
    for (const t of report.backup.targets)
      deps.out(
        `  ${t.name}: ${t.ok === null ? 'never' : t.ok ? `ok ${when(t.at)}` : `FAILED ${when(t.at)}: ${t.error ?? ''}`}`,
      );
    deps.out(
      `semantic recall ${report.embeddings.enabled ? `on (${String(report.embeddings.vectors)} vectors)` : 'off'} · presence ${report.features.presence ? 'on' : 'off'} · web ${report.features.web ? 'on' : 'off'} · group channels ${String(report.features.groupChannels)}`,
    );
    return 0;
  } finally {
    db.close();
  }
}
