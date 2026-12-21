import { execFile } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { loadConfig, unwrap, type Config } from '@yuki/kernel';
import { describe, expect, it } from 'vitest';
import { formatDoctor, runDoctor, socketCall, type DoctorSystem } from '../src/doctor.js';

const root = resolve(import.meta.dirname, '../../..');
const base = unwrap(loadConfig(join(root, 'config/dev.yaml'), { env: {} })).config;
const config: Config = {
  ...base,
  paths: {
    ...base.paths,
    data_dir: '/var/lib/yuki',
    workspace_dir: '/srv/yuki-workspace',
    persona_dir: '/etc/yuki/persona',
    sessions_dir: '/etc/yuki/sessions',
  },
  tools: {
    ...base.tools,
    shell: { ...base.tools.shell, socket: '/run/yuki-shd/shd.sock' },
    browser: { ...base.tools.browser, socket: '/run/yuki-browserd/browserd.sock' },
  },
};

type Broken = Partial<{
  configReadableBy: string;
  egressOpen: string;
  envLeak: boolean;
  runnerUser: string;
  socketMode: string;
  restricted: boolean;
  profileLoaded: boolean;
  inactive: string;
  secretInConfig: boolean;
  personaWritable: boolean;
  personaUnreadable: boolean;
  coHost: boolean;
  personaUnknownTool: boolean;
  /** Admin plane (web platform on): a Yuki uid that can connect, a readable web data dir, an old yuki-web. */
  adminOpen: string;
  webDataReadable: string;
  webIncompatible: boolean;
  /** Admin requests: the results/history dir's owner and mode. */
  adminDirMode: string;
  /** The heartbeat log as `yukictl heartbeats --json` reports it: one kind dominating. */
  heartbeatsDominant: boolean;
}>;

/** A shared host: another agent user with passwordless sudo, a uid-0 alias, a root-run agent. */
const PASSWD = [
  'root:x:0:0:root:/root:/bin/bash',
  'toor:x:0:0::/root:/bin/bash',
  'daemon:x:1:1:daemon:/usr/sbin:/usr/sbin/nologin',
  'admin:x:1000:1000::/home/admin:/bin/bash',
  'hermes:x:1001:1001::/home/hermes:/bin/bash',
  'yuki:x:998:998::/nonexistent:/usr/sbin/nologin',
].join('\n');
const PS = [
  'root 1 /sbin/init',
  'root 2 [kthreadd]',
  'root 812 /usr/bin/node /home/hermes/gateway/index.js',
  'root 900 /usr/bin/node /opt/yuki-core/apps/yukictl/dist/main.js doctor',
  'yuki 901 /usr/bin/node /opt/yuki-core/apps/daemon/dist/main.js',
].join('\n');

/** A healthy host, with the faults a test asks for. */
function host(broken: Broken = {}, uid = 0): DoctorSystem {
  const modes: Record<string, string> = {
    '/etc/yuki': 'root:yuki 750',
    '/etc/yuki/env': 'root:root 600',
    '/etc/yuki/config.yaml': 'root:yuki 640',
    '/var/lib/yuki': 'yuki:yuki 700',
    '/srv/yuki-workspace': 'yuki-sh:yukiws 2770',
    '/run/yuki-shd/shd.sock': broken.socketMode ?? 'yuki-sh:yukiws 660',
    '/run/yuki-browserd/browserd.sock': 'yuki-browser:yukibr 660',
    '/etc/yuki/persona': 'root:root 755',
    '/etc/yuki/sessions': 'root:root 755',
    '/etc/yuki/web.env': 'root:root 600',
    '/var/lib/yuki-admin': broken.adminDirMode ?? 'root:root 755',
  };
  const groups: Record<string, string> = {
    yuki: 'yuki yukiws yukibr',
    'yuki-sh': 'yuki-sh yukiws',
    'yuki-browser': 'yuki-browser yukibr',
  };
  const ok = { code: 0, stdout: '', stderr: '' };
  const no = { code: 1, stdout: '', stderr: 'denied' };
  return {
    uid: () => uid,
    exec(cmd, args, opts = {}) {
      const u = opts.asUser;
      if (cmd === 'id')
        return groups[args[1] ?? ''] ? { ...ok, stdout: `${groups[args[1] ?? ''] ?? ''}\n` } : no;
      if (cmd === 'stat') return { ...ok, stdout: `${modes[args[2] ?? ''] ?? '?'}\n` };
      if (cmd === 'test') {
        if (args[0] === '-r') return broken.personaUnreadable === true ? no : ok;
        return broken.personaWritable === true && (args[1] ?? '').endsWith('character.md')
          ? ok
          : no;
      }
      if (cmd === 'find')
        return {
          ...ok,
          stdout: '/etc/yuki/persona\n/etc/yuki/persona/character.md\n/etc/yuki/sessions\n',
        };
      if (cmd === 'getent' && args[0] === 'passwd')
        return {
          ...ok,
          stdout: broken.coHost === true ? PASSWD : 'root:x:0:0:root:/root:/bin/bash',
        };
      if (cmd === 'sudo')
        return args[3] === 'hermes'
          ? { ...ok, stdout: 'User hermes may run:\n    (ALL) NOPASSWD: ALL\n' }
          : { ...ok, stdout: `User ${args[3] ?? ''} may run:\n    (ALL : ALL) ALL\n` };
      if (args.includes('heartbeats'))
        return u === 'yuki'
          ? {
              ...ok,
              stdout: JSON.stringify({
                total: 14,
                counts: { promise: 12, roam: 0, inner: 0, rest: 2 },
                dominant:
                  broken.heartbeatsDominant === true ? { kind: 'promise', percent: 86 } : null,
              }),
            }
          : no;
      if (cmd === 'ps') return { ...ok, stdout: broken.coHost === true ? PS : 'root 1 /sbin/init' };
      if (cmd === 'cat' || cmd === 'ls') {
        if (args[0] === '/var/lib/yuki-web') return u === broken.webDataReadable ? ok : no;
        return u === broken.configReadableBy && args[0] === '/etc/yuki/config.yaml' ? ok : no;
      }
      if (cmd === 'python3') {
        const code = args[1] ?? '';
        // TCP to the API or web port: root reaches it, Yuki's uids are rejected by nftables.
        if (code.includes('create_connection'))
          return u === undefined || u === broken.adminOpen ? ok : no;
        if (code.includes('id -un')) {
          const env = [
            'PATH=/usr/bin',
            'HOME=/home/yuki-sh',
            'LANG=C.UTF-8',
            'TZ=UTC',
            'USER=yuki-sh',
            'PWD=/srv',
            'SHLVL=1',
            '_=/usr/bin/env',
          ];
          if (broken.envLeak === true) env.push('OPENROUTER_API_KEY=sk-x');
          return {
            ...ok,
            stdout: JSON.stringify({
              id: 'doctor',
              stdout: [broken.runnerUser ?? 'yuki-sh', ...env].join('\n'),
            }),
          };
        }
        const shdSocket = code.includes('shd.sock');
        if (u === 'yuki') return ok;
        if (shdSocket && u === 'yuki-browser') return no;
        if (!shdSocket && u === 'yuki-sh') return no;
        return ok;
      }
      if (cmd === 'curl') {
        const target = args.at(-1) ?? '';
        if (target.endsWith('/healthz'))
          return {
            ...ok,
            stdout: JSON.stringify({
              ok: true,
              version: '0.1.0',
              coreContract: '2.3.0',
              supports: broken.webIncompatible === true ? '^3.0.0' : '^2.3.0',
              compatible: broken.webIncompatible !== true,
            }),
          };
        if (target.startsWith('https://')) return ok;
        return u === broken.egressOpen ? ok : { code: 7, stdout: '', stderr: '' };
      }
      if (cmd === 'getent' || cmd === 'sh') return ok;
      if (cmd === 'systemctl')
        return { ...ok, stdout: args[1] === broken.inactive ? 'failed\n' : 'active\n' };
      return no;
    },
    readFile(path) {
      if (path === '/proc/sys/kernel/apparmor_restrict_unprivileged_userns')
        return broken.restricted === true ? '1\n' : '0\n';
      if (path === '/sys/kernel/security/apparmor/profiles')
        return broken.profileLoaded === true ? 'yuki-browserd-chromium (unconfined)\n' : '';
      if (path === '/etc/yuki/config.yaml')
        return broken.secretInConfig === true
          ? 'key: sk-or-v1-abcdefghijklmnopqrstuvwx\n'
          : 'timezone: UTC\n';
      if (path === '/etc/yuki/persona/rules.md')
        return broken.personaUnknownTool === true
          ? '1. I record promises with `promise_tracker`.\n'
          : '1. I schedule reminders with `schedule_once`.\n';
      if (path === '/etc/yuki/env')
        return 'DISCORD_BOT_TOKEN=x\nOPENROUTER_API_KEY=y\nWEB_SEARCH_API_KEY=z\nYUKI_API_TOKEN=t\n';
      return undefined;
    },
  };
}

const failed = (sys: DoctorSystem) => runDoctor(config, sys).filter((r) => !r.ok);

describe('yukictl doctor', () => {
  it('a healthy host passes every check', () => {
    const results = runDoctor(config, host());
    expect(results.filter((r) => !r.ok)).toEqual([]);
    expect(results.filter((r) => r.warn === true)).toEqual([]);
    expect(results.length).toBeGreaterThan(30);
    expect(formatDoctor(results, false).at(-1)).toMatch(/^all \d+ checks passed$/);
    expect(formatDoctor(results, false, true)).toEqual([
      expect.stringMatching(/^all \d+ checks passed$/),
    ]);
  });

  it.each([
    [{ configReadableBy: 'yuki-sh' }, 'yuki-sh cannot read the config'],
    [
      { egressOpen: 'yuki-browser' },
      'yuki-browser: http://10.0.0.1 is rejected|yuki-browser: http://100.100.100.100 is rejected',
    ],
    [{ envLeak: true }, 'shell runner runs commands as yuki-sh with only the allowed environment'],
    [
      { runnerUser: 'yuki' },
      'shell runner runs commands as yuki-sh with only the allowed environment',
    ],
    [{ socketMode: 'yuki-sh:yukiws 666' }, '/run/yuki-shd/shd.sock is yuki-sh:yukiws 660'],
    [{ restricted: true }, 'user namespaces available for Chromium'],
    [{ inactive: 'yuki-browserd' }, 'yuki-browserd is active'],
    [{ secretInConfig: true }, 'no secret in the config file'],
    [{ personaWritable: true }, 'yuki cannot write the persona or the presets'],
    [{ personaUnreadable: true }, 'yuki can read the persona'],
    [{ personaUnknownTool: true }, 'the persona names only tools that exist'],
  ] as [Broken, string][])('reports %o as a failure of "%s"', (broken, name) => {
    expect(failed(host(broken)).map((r) => r.name)).toEqual(name.split('|'));
  });

  it('with the web platform on: the admin plane canary, its control, web.env and the contract pair', () => {
    const web = { ...config, web: { ...config.web, enabled: true } };
    const results = runDoctor(web, host());
    expect(results.filter((r) => !r.ok)).toEqual([]);
    const names = results.map((r) => r.name);
    for (const n of [
      'API port 8787 answers root (control for the checks below)',
      'yuki cannot connect to the API port 8787',
      'yuki-sh cannot connect to the web port 8790',
      'yuki-browser cannot read /var/lib/yuki-web',
      '/etc/yuki/web.env is root:root 0600',
      '/var/lib/yuki-admin is root:root 755',
      'yuki-admin.path is active',
      'yuki-admin.timer is active',
      'yuki-web accepts this yuki-core contract',
    ])
      expect(names).toContain(n);
    const bad = (b: Broken) =>
      runDoctor(web, host(b))
        .filter((r) => !r.ok)
        .map((r) => r.name);
    expect(bad({ adminOpen: 'yuki' })).toEqual([
      'yuki cannot connect to the API port 8787',
      'yuki cannot connect to the web port 8790',
    ]);
    expect(bad({ webDataReadable: 'yuki-sh' })).toEqual(['yuki-sh cannot read /var/lib/yuki-web']);
    expect(bad({ webIncompatible: true })).toEqual(['yuki-web accepts this yuki-core contract']);
    expect(bad({ adminDirMode: 'yuki-web:yuki-web 755' })).toEqual([
      '/var/lib/yuki-admin is root:root 755',
    ]);
    // Off: none of these checks run.
    expect(runDoctor(config, host()).map((r) => r.name)).not.toContain('yuki-web is active');
  });

  it('a persona inside the code tree fails', () => {
    const inOpt = { ...config, paths: { ...config.paths, persona_dir: '/opt/yuki-core/persona' } };
    expect(
      runDoctor(inOpt, host())
        .filter((r) => !r.ok)
        .map((r) => r.name),
    ).toContain('persona and presets are outside the code tree');
  });

  it('warns, without failing, when one kind of heartbeat dominates the last day', () => {
    const results = runDoctor(config, host({ heartbeatsDominant: true }));
    expect(results.filter((r) => !r.ok)).toEqual([]);
    expect(results.filter((r) => r.warn === true)).toEqual([
      {
        name: 'heartbeat kinds are balanced over the last 24 hours',
        ok: true,
        warn: true,
        detail: 'promise took 86% of the last 14 heartbeats: see sudo yukictl promise list',
      },
    ]);
  });

  it('a shared host gets warnings, not failures: passwordless sudoers and root-run agents', () => {
    const results = runDoctor(config, host({ coHost: true }));
    expect(results.filter((r) => !r.ok)).toEqual([]);
    const warnings = results.filter((r) => r.warn === true);
    expect(warnings.map((w) => w.name)).toEqual([
      'no other user has passwordless sudo',
      'no agent-like process runs as root',
    ]);
    expect(warnings[0]?.detail).toBe(
      'toor (uid 0), hermes: any agent running as them can read /etc/yuki/env (owner decides)',
    );
    expect(warnings[1]?.detail).toContain('pid 812: /usr/bin/node /home/hermes/gateway/index.js');
    expect(warnings[1]?.detail).not.toContain('/opt/yuki-core');
    expect(warnings[1]?.detail).not.toContain('kthreadd');
    const lines = formatDoctor(results, false);
    expect(lines).toContain(
      '! no other user has passwordless sudo: toor (uid 0), hermes: any agent running as them can read /etc/yuki/env (owner decides)',
    );
    expect(lines.at(-1)).toMatch(/^all \d+ checks passed, 2 warning\(s\) for you to decide$/);
  });

  describe('restic targets', () => {
    const withTargets: Config = {
      ...config,
      slowloop: {
        ...config.slowloop,
        backup: {
          ...config.slowloop.backup,
          targets: [
            { name: 'homelab', repository: 'rest:http://100.64.1.2:8000/yuki/', password_env: 'P' },
          ],
        },
      },
    };
    /** The healthy host, with `backup ping` answering as given (or the env file unreadable). */
    const pinging = (answer: object | string | undefined, envReadable = true) => {
      const base = host();
      const calls: { cmd: string; args: readonly string[] }[] = [];
      const sys: DoctorSystem = {
        ...base,
        exec(cmd, args, opts) {
          if (cmd === 'systemd-run') {
            calls.push({ cmd, args });
            if (answer === undefined) return { code: 1, stdout: '', stderr: 'Failed to start' };
            return {
              code: 0,
              stdout: typeof answer === 'string' ? answer : `${JSON.stringify(answer)}\n`,
              stderr: '',
            };
          }
          return base.exec(cmd, args, opts);
        },
        readFile: (path) =>
          path === '/etc/yuki/env' && !envReadable
            ? undefined
            : path === '/etc/yuki/env'
              ? `${base.readFile(path) ?? ''}P=secret-password\n`
              : base.readFile(path),
      };
      return { sys, calls };
    };
    const named = (sys: DoctorSystem) =>
      runDoctor(withTargets, sys).find((r) => r.name === 'restic target homelab answers');

    it('passes when the target answers; runs as yuki with the env file, no secret on the command line', () => {
      const { sys, calls } = pinging({ target: 'homelab', ok: true });
      expect(named(sys)).toEqual({ name: 'restic target homelab answers', ok: true });
      const args = calls[0]?.args ?? [];
      expect(args).toEqual(
        expect.arrayContaining(['--uid=yuki', 'EnvironmentFile=/etc/yuki/env', 'ping', 'homelab']),
      );
      expect(args.join(' ')).not.toContain('secret-password');
    });

    it('fails with the code and a short reason when it does not answer', () => {
      const { sys } = pinging({
        target: 'homelab',
        ok: false,
        code: 'unreachable',
        message: 'Fatal: unable to open config file: dial tcp 100.64.1.2:8000: i/o timeout',
      });
      expect(named(sys)).toEqual({
        name: 'restic target homelab answers',
        ok: false,
        detail:
          'unreachable: Fatal: unable to open config file: dial tcp 100.64.1.2:8000: i/o timeout',
      });
      const { sys: missing } = pinging({
        target: 'homelab',
        ok: false,
        code: 'not_initialized',
        message: 'Is there a repository at the following location?',
      });
      expect(named(missing)).toMatchObject({
        ok: false,
        detail: expect.stringMatching(/^not_initialized: /),
      });
    });

    it('warns instead of failing when the environment is not available to the doctor', () => {
      expect(named(pinging(undefined, false).sys)).toMatchObject({
        ok: true,
        warn: true,
        detail: expect.stringContaining('/etc/yuki/env cannot be read here'),
      });
      expect(named(pinging(undefined).sys)).toMatchObject({
        ok: true,
        warn: true,
        detail: expect.stringContaining('could not run the check as yuki'),
      });
      expect(named(pinging('not json').sys)).toMatchObject({ ok: true, warn: true });
      expect(
        named(
          pinging({ target: 'homelab', ok: false, code: 'no_password', message: 'P is not set' })
            .sys,
        ),
      ).toEqual({
        name: 'restic target homelab answers',
        ok: true,
        warn: true,
        detail: 'no_password: P is not set',
      });
    });
  });

  it('the AppArmor profile satisfies the userns check on Ubuntu 24.04+', () => {
    expect(failed(host({ restricted: true, profileLoaded: true }))).toEqual([]);
  });

  it('refuses to run without root', () => {
    const r = runDoctor(config, host({}, 1000));
    expect(r).toEqual([{ name: 'running as root', ok: false, detail: 'run: sudo yukictl doctor' }]);
    expect(formatDoctor(r, false).at(-1)).toBe('1 of 1 checks failed');
  });

  it('its socket client is valid Python that sends one JSON line and prints the answer', async () => {
    const path = join(mkdtempSync(join(tmpdir(), 'doc-')), 's.sock');
    const server = createServer((sock) => {
      let buf = '';
      sock.on('data', (c) => {
        buf += c.toString();
        if (buf.endsWith('\n')) sock.end(`${JSON.stringify({ got: JSON.parse(buf) })}\n`);
      });
    });
    await new Promise<void>((r) => {
      server.listen(path, () => {
        r();
      });
    });
    // Async: a blocking spawn would stop this process's test server from answering.
    const run = await new Promise<{ status: number; stdout: string }>((done) => {
      execFile(
        'python3',
        ['-c', socketCall(path, { id: 'd', command: 'id -un; env "x"' })],
        (e, stdout) => {
          done({ status: e ? 1 : 0, stdout });
        },
      );
    });
    server.close();
    expect(run.status).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual({ got: { id: 'd', command: 'id -un; env "x"' } });
  });
});
