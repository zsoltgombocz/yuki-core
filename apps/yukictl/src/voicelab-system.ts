import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import type { Config } from '@yuki/kernel';
import { z } from 'zod';
import { readPersonaSet, type VoicelabJobState, type VoicelabSystem } from './admin.js';
import { loadVariants } from './voicelab/spec.js';

/** The transient unit a web voicelab run goes in. */
export const VOICELAB_UNIT = 'yuki-voicelab';

const stateSchema = z.union([
  z.object({ status: z.literal('running') }),
  z.object({
    status: z.literal('done'),
    turns: z.number().int(),
    estimate: z.object({ calls: z.number().int(), usd: z.number(), unpriced: z.array(z.string()) }),
    run: z
      .string()
      .regex(/^[0-9TZ-]+$/)
      .optional(),
    costUsd: z.number().optional(),
  }),
  z.object({ status: z.literal('failed'), code: z.string(), message: z.string() }),
]);

/**
 * The server side of web voicelab runs (root): jobs live in yuki's data dir
 * (`voicelab-jobs/<request id>`, owned by yuki), run as yuki with the env file
 * through `systemd-run` (estimates wait, runs go in the `yuki-voicelab`
 * unit), and a finished run's report, key and metrics are copied to
 * `<admin_dir>/voicelab/<request id>/`, readable only by root and the web's
 * group: they hold private DM content.
 */
export function realVoicelabSystem(input: {
  config: Config;
  configFile: string;
  cli: string;
  variantsFile: string;
}): VoicelabSystem {
  const { config } = input;
  const jobsDir = join(config.paths.data_dir, 'voicelab-jobs');
  const run = (cmd: string, args: readonly string[], timeout = 120_000) =>
    spawnSync(cmd, args, { encoding: 'utf8', timeout }).status ?? -1;
  const asYuki = (jobDir: string, wait: boolean): readonly string[] => [
    ...(wait ? ['--pipe', '--wait'] : [`--unit=${VOICELAB_UNIT}`]),
    '--collect',
    '--quiet',
    '--uid=yuki',
    '--gid=yuki',
    '-p',
    'EnvironmentFile=/etc/yuki/env',
    '-p',
    `WorkingDirectory=${config.paths.data_dir}`,
    '/usr/bin/node',
    input.cli,
    'voicelab',
    'job',
    '--request',
    join(jobDir, 'request.json'),
    '--out',
    jobDir,
    '--variants',
    input.variantsFile,
    '--config',
    input.configFile,
  ];
  const self: VoicelabSystem = {
    variants: () => {
      const v = loadVariants(input.variantsFile);
      return v.ok ? v.value.map((x) => ({ id: x.id, model: x.model })) : [];
    },
    jobDir: (id) => join(jobsDir, id),
    prepare: (id, request, persona) => {
      mkdirSync(jobsDir, { recursive: true, mode: 0o700 });
      const dir = join(jobsDir, id);
      mkdirSync(dir, { mode: 0o700 });
      let personaDir: string | undefined;
      if (persona && persona.length > 0) {
        // The live set with the given files over it, for this run only.
        personaDir = join(dir, 'persona');
        mkdirSync(personaDir, { mode: 0o700 });
        for (const [name, text] of readPersonaSet(config.paths.persona_dir))
          writeFileSync(join(personaDir, name), text, { mode: 0o600 });
        for (const f of persona)
          writeFileSync(join(personaDir, f.name), f.content, { mode: 0o600 });
      }
      writeFileSync(
        join(dir, 'request.json'),
        `${JSON.stringify({ ...request, ...(personaDir !== undefined ? { personaDir } : {}) }, null, 2)}\n`,
        { mode: 0o600 },
      );
      run('chown', ['yuki:yuki', jobsDir]);
      run('chown', ['-R', 'yuki:yuki', dir]);
      return dir;
    },
    estimate: (jobDir) => {
      run('systemd-run', asYuki(jobDir, true), 300_000);
      return self.read(jobDir);
    },
    start: (jobDir) => run('systemd-run', asYuki(jobDir, false)) === 0,
    running: () => run('systemctl', ['is-active', '--quiet', VOICELAB_UNIT]) === 0,
    read: (jobDir): VoicelabJobState | undefined => {
      try {
        const r = stateSchema.safeParse(JSON.parse(readFileSync(join(jobDir, 'job.json'), 'utf8')));
        return r.success ? r.data : undefined;
      } catch {
        return undefined;
      }
    },
    publish: (id, runName) => {
      const src = join(config.paths.data_dir, 'voicelab', runName);
      if (!existsSync(join(src, 'report.json')) || !existsSync(join(src, 'key.json'))) return false;
      const gid = spawnSync('id', ['-g', 'yuki-web'], { encoding: 'utf8' });
      if (gid.status !== 0) return false;
      const dst = join(config.web.admin_dir, 'voicelab', id);
      mkdirSync(dst, { recursive: true, mode: 0o750 });
      for (const f of ['report.json', 'key.json', 'metrics.json']) {
        if (!existsSync(join(src, f))) continue;
        copyFileSync(join(src, f), join(dst, f));
        chmodSync(join(dst, f), 0o640);
      }
      chmodSync(dst, 0o750);
      return run('chown', ['-R', `root:${gid.stdout.trim()}`, dst]) === 0;
    },
  };
  return self;
}
