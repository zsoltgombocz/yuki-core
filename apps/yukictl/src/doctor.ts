import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { unknownToolMentions } from '@yuki/agent';
import { containsSecret, isLoopbackHost, type Config } from '@yuki/kernel';
import { PERSONA_TARGETS } from '@yuki/persona';
import { backupPingResultSchema, type BackupPingResult } from './backup.js';

/** The operating system as the doctor sees it (injected for tests). */
export interface DoctorSystem {
  uid(): number;
  /** Run a command, optionally as another user (`runuser -u`). */
  exec(
    cmd: string,
    args: readonly string[],
    opts?: { asUser?: string; input?: string; timeoutMs?: number },
  ): {
    code: number;
    stdout: string;
    stderr: string;
  };
  readFile(path: string): string | undefined;
}

/**
 * One check result. A warning (`warn: true`) never fails the run (`ok` stays
 * true): it reports something the owner decides about.
 */
export type DoctorResult = { name: string; ok: boolean; warn?: boolean; detail?: string };

/** `yukictl heartbeats --json`, as far as the doctor reads it. */
const heartbeatBalanceJson = z.object({
  total: z.number(),
  dominant: z.object({ kind: z.string(), percent: z.number() }).nullable(),
});

/** Names of agent programs worth reporting when they run as root on the same host. */
const AGENT_RE =
  /\b(hermes|claude|codex|aider|openhands|goose|openclaw|cline|gemini-cli|cursor-agent|ollama|auto-?gpt|crewai|langgraph)\b/i;
/** Interpreters an agent usually runs in. */
const INTERPRETER_RE = /^(\S*\/)?(node|python3?(\.\d+)?|deno|bun)\b/;
/** Users of this installation (never reported as co-hosted). */
const YUKI_USERS = new Set(['yuki', 'yuki-sh', 'yuki-browser', 'root']);

/**
 * Other local users who can become root without a password, and agent-like
 * processes running as root. Any of them can read
 * `/etc/yuki/env`: reported for the owner to decide, never a failure.
 */
export function coHosted(sys: DoctorSystem): { sudoers: string[]; agents: string[] } {
  const passwd = sys.exec('getent', ['passwd']);
  const users = passwd.stdout
    .split('\n')
    .map((l) => l.split(':'))
    .filter((f) => f.length >= 7)
    .filter(([name, , uid, , , , shell]) => {
      if (name === undefined || YUKI_USERS.has(name)) return false;
      // uid-0 aliases are listed separately; here: other users who can log in.
      const login = shell !== undefined && !/(nologin|false|sync)$/.test(shell);
      return login && Number(uid) > 0;
    })
    .map(([name]) => name ?? '');
  const sudoers = users.filter((u) => {
    const r = sys.exec('sudo', ['-n', '-l', '-U', u]);
    return r.code === 0 && r.stdout.includes('NOPASSWD');
  });
  const uid0 = passwd.stdout
    .split('\n')
    .map((l) => l.split(':'))
    .filter((f) => f[2] === '0' && f[0] !== 'root')
    .map((f) => f[0] ?? '');
  const ps = sys.exec('ps', ['-eo', 'user=,pid=,args=']);
  const agents = ps.stdout
    .split('\n')
    .map((l) => /^\s*(\S+)\s+(\d+)\s+(.*)$/.exec(l))
    .filter((m): m is RegExpExecArray => m !== null)
    .filter((m) => m[1] === 'root')
    .filter((m) => {
      const args = m[3] ?? '';
      if (args.startsWith('[') || args.includes('/opt/yuki-core/')) return false;
      return AGENT_RE.test(args) || INTERPRETER_RE.test(args);
    })
    .map((m) => `pid ${m[2] ?? '?'}: ${(m[3] ?? '').slice(0, 80)}`)
    .slice(0, 10);
  return { sudoers: [...new Set([...uid0.map((u) => `${u} (uid 0)`), ...sudoers])], agents };
}

/** The real system: `spawnSync`, `runuser` for other users. */
export const realSystem: DoctorSystem = {
  uid: () => process.getuid?.() ?? -1,
  exec(cmd, args, opts = {}) {
    const [c, a] =
      opts.asUser !== undefined
        ? ['runuser', ['-u', opts.asUser, '--', cmd, ...args]]
        : [cmd, [...args]];
    const r = spawnSync(c, a, {
      encoding: 'utf8',
      timeout: opts.timeoutMs ?? 20_000,
      ...(opts.input !== undefined ? { input: opts.input } : {}),
    });
    return { code: r.status ?? -1, stdout: r.stdout, stderr: r.stderr };
  },
  readFile(path) {
    try {
      return readFileSync(path, 'utf8');
    } catch {
      return undefined;
    }
  },
};

/** The variables a command of the shell runner may see, plus bash's own. */
const ALLOWED_ENV = new Set(['PATH', 'HOME', 'LANG', 'TZ', 'USER', 'PWD', 'SHLVL', '_', 'OLDPWD']);

/** A Python one-liner that sends one JSON line to a Unix socket and prints the answer. */
export function socketCall(socket: string, request: unknown): string {
  return [
    'import socket, sys',
    `s = socket.socket(socket.AF_UNIX); s.settimeout(60); s.connect(${JSON.stringify(socket)})`,
    // A JSON string literal is a valid Python string literal for this ASCII request.
    `s.sendall(${JSON.stringify(`${JSON.stringify(request)}\n`)}.encode())`,
    'buf = b""',
    'while not buf.endswith(b"\\n"):',
    '    c = s.recv(65536)',
    '    if not c: break',
    '    buf += c',
    'sys.stdout.write(buf.decode())',
  ].join('\n');
}

const connectOnly = (socket: string): string =>
  `import socket; s = socket.socket(socket.AF_UNIX); s.settimeout(5); s.connect(${JSON.stringify(socket)})`;

/**
 * `yukictl doctor`: every machine-checkable item of the installation
 * checklist (README.md, Security model): users and groups, owners and modes, what
 * `yuki-sh` and `yuki-browser` cannot read or reach, the runner's uid and
 * environment, the egress rules, restic and whether each restic target answers, the user-namespace setting for
 * Chromium, the services, secrets out of the config, the persona and
 * presets outside the code tree and read-only to `yuki`. Run as root. Warnings
 * (other passwordless sudoers, root-run agents) never fail the run. Live
 * behaviour (replies, activity log, the prompt-injection test) stays manual.
 */
export function runDoctor(config: Config, sys: DoctorSystem): DoctorResult[] {
  const out: DoctorResult[] = [];
  const warn = (name: string, f: () => true | string): void => {
    try {
      const r = f();
      out.push(r === true ? { name, ok: true } : { name, ok: true, warn: true, detail: r });
    } catch (e) {
      out.push({ name, ok: true, warn: true, detail: e instanceof Error ? e.message : String(e) });
    }
  };
  const check = (name: string, f: () => true | string): void => {
    try {
      const r = f();
      out.push(r === true ? { name, ok: true } : { name, ok: false, detail: r });
    } catch (e) {
      out.push({ name, ok: false, detail: e instanceof Error ? e.message : String(e) });
    }
  };
  if (sys.uid() !== 0)
    return [{ name: 'running as root', ok: false, detail: 'run: sudo yukictl doctor' }];
  const cfgPath = '/etc/yuki/config.yaml';
  const data = config.paths.data_dir;
  const ws = config.paths.workspace_dir;
  const shd = config.tools.shell.socket;
  const browserd = config.tools.browser.socket;
  const persona = config.paths.persona_dir;
  const sessions = config.paths.sessions_dir;
  const as = (user: string, cmd: string, args: readonly string[], timeoutMs?: number) =>
    sys.exec(cmd, args, { asUser: user, ...(timeoutMs !== undefined ? { timeoutMs } : {}) });

  // Users and groups.
  const groupsOf = (u: string): string[] | undefined => {
    const r = sys.exec('id', ['-nG', u]);
    return r.code === 0 ? r.stdout.trim().split(/\s+/) : undefined;
  };
  check('users yuki, yuki-sh, yuki-browser exist', () => {
    const missing = ['yuki', 'yuki-sh', 'yuki-browser'].filter((u) => groupsOf(u) === undefined);
    return missing.length === 0 || `missing: ${missing.join(', ')}`;
  });
  check('yuki is in yukiws and yukibr; yuki-sh and yuki-browser are not in yuki', () => {
    const y = groupsOf('yuki') ?? [];
    const sh = groupsOf('yuki-sh') ?? [];
    const br = groupsOf('yuki-browser') ?? [];
    if (!y.includes('yukiws') || !y.includes('yukibr')) return `yuki groups: ${y.join(' ')}`;
    if (sh.includes('yuki') || br.includes('yuki')) return 'a sandbox user is in group yuki';
    if (br.includes('yukiws')) return 'yuki-browser must not be in yukiws';
    return true;
  });

  // Owners and modes.
  const modes: [string, string][] = [
    ['/etc/yuki', 'root:yuki 750'],
    ['/etc/yuki/env', 'root:root 600'],
    [cfgPath, 'root:yuki 640'],
    [data, 'yuki:yuki 700'],
    [ws, 'yuki-sh:yukiws 2770'],
    [shd, 'yuki-sh:yukiws 660'],
    [browserd, 'yuki-browser:yukibr 660'],
    [persona, 'root:root 755'],
    [sessions, 'root:root 755'],
  ];
  for (const [path, want] of modes) {
    check(`${path} is ${want}`, () => {
      const r = sys.exec('stat', ['-c', '%U:%G %a', path]);
      if (r.code !== 0) return 'missing';
      return r.stdout.trim() === want || `is ${r.stdout.trim()}`;
    });
  }
  check(
    '/opt/yuki-core is not writable by yuki',
    () => as('yuki', 'test', ['-w', '/opt/yuki-core']).code !== 0 || 'writable',
  );

  // Persona and presets: outside the code tree, readable but not writable by yuki.
  check(
    'persona and presets are outside the code tree',
    () =>
      ![persona, sessions].some((d) => d === '/opt/yuki-core' || d.startsWith('/opt/yuki-core/')) ||
      `move paths.persona_dir / sessions_dir to /etc/yuki (now ${persona}, ${sessions})`,
  );
  check(
    'yuki can read the persona',
    () => as('yuki', 'test', ['-r', `${persona}/character.md`]).code === 0 || 'not readable',
  );
  check('yuki cannot write the persona or the presets', () => {
    const files = sys.exec('find', [persona, sessions, '-maxdepth', '1']);
    const paths = files.stdout.split('\n').filter((l) => l !== '');
    const writable = paths.filter((p) => as('yuki', 'test', ['-w', p]).code === 0);
    return writable.length === 0 || `writable: ${writable.join(', ')}`;
  });

  check('the persona names only tools that exist', () => {
    const files = Object.fromEntries(
      Object.values(PERSONA_TARGETS).flatMap((f) => {
        const text = sys.readFile(join(persona, f));
        return text === undefined ? [] : [[f, text] as const];
      }),
    );
    const unknown = unknownToolMentions(files);
    return (
      unknown.length === 0 ||
      `unknown: ${unknown.map((u) => `${u.name} (${u.file}:${String(u.line)})`).join(', ')}`
    );
  });

  // What the sandbox users cannot read or reach.
  for (const u of ['yuki-sh', 'yuki-browser']) {
    check(`${u} cannot read the config`, () => as(u, 'cat', [cfgPath]).code !== 0 || 'readable');
    check(`${u} cannot read ${data}`, () => as(u, 'ls', [data]).code !== 0 || 'readable');
    check(
      `${u} cannot read /etc/yuki/env`,
      () => as(u, 'cat', ['/etc/yuki/env']).code !== 0 || 'readable',
    );
    check(
      `${u} cannot read the persona`,
      () => as(u, 'cat', [`${persona}/character.md`]).code !== 0 || 'readable',
    );
  }
  check(
    'shd socket: yuki can connect',
    () => as('yuki', 'python3', ['-c', connectOnly(shd)]).code === 0 || 'cannot connect',
  );
  check(
    'shd socket: yuki-browser cannot connect',
    () => as('yuki-browser', 'python3', ['-c', connectOnly(shd)]).code !== 0 || 'connected',
  );
  check(
    'browserd socket: yuki can connect',
    () => as('yuki', 'python3', ['-c', connectOnly(browserd)]).code === 0 || 'cannot connect',
  );
  check(
    'browserd socket: yuki-sh cannot connect',
    () => as('yuki-sh', 'python3', ['-c', connectOnly(browserd)]).code !== 0 || 'connected',
  );

  // The runner: uid and environment of a real command.
  check('shell runner runs commands as yuki-sh with only the allowed environment', () => {
    const r = as(
      'yuki',
      'python3',
      ['-c', socketCall(shd, { id: 'doctor', command: 'id -un; env', timeout_ms: 10_000 })],
      30_000,
    );
    if (r.code !== 0) return `no answer: ${r.stderr.trim().slice(0, 120)}`;
    const answer = JSON.parse(r.stdout) as { stdout?: string; error?: { code: string } };
    if (answer.error) return `runner error ${answer.error.code}`;
    const lines = (answer.stdout ?? '').split('\n');
    if (lines[0] !== 'yuki-sh') return `ran as ${lines[0] ?? '?'}`;
    const extra = lines
      .slice(1)
      .filter((l) => l.includes('='))
      .map((l) => l.slice(0, l.indexOf('=')))
      .filter((k) => !ALLOWED_ENV.has(k));
    return extra.length === 0 || `unexpected variables: ${extra.join(', ')}`;
  });

  // Egress rules, for both sandbox users.
  for (const u of ['yuki-sh', 'yuki-browser']) {
    for (const target of ['http://10.0.0.1', 'http://100.100.100.100']) {
      check(
        `${u}: ${target} is rejected`,
        () =>
          as(u, 'curl', ['-s', '-o', '/dev/null', '-m', '5', target], 15_000).code !== 0 ||
          'reachable',
      );
    }
    check(
      `${u}: DNS resolves`,
      () => as(u, 'getent', ['hosts', 'example.com']).code === 0 || 'no answer',
    );
    check(
      `${u}: a public URL works`,
      () =>
        as(u, 'curl', ['-sf', '-o', '/dev/null', '-m', '15', 'https://example.com'], 25_000)
          .code === 0 || 'failed',
    );
  }

  // The admin plane: with the web platform on, no Yuki uid reaches the API or
  // the web port, nor reads the web's data; root can (the positive control).
  if (config.web.enabled) {
    const api = config.observability.api;
    const tcp = (host: string, port: number): string =>
      `import socket; socket.create_connection((${JSON.stringify(host)}, ${String(port)}), 5)`;
    const ports: [string, string, number][] = [
      ['API', api.host, api.port],
      ['web', config.web.bind, config.web.port],
    ];
    for (const [name, host, port] of ports) {
      check(
        `${name} port ${String(port)} answers root (control for the checks below)`,
        () => sys.exec('python3', ['-c', tcp(host, port)]).code === 0 || 'not listening',
      );
      for (const u of ['yuki', 'yuki-sh', 'yuki-browser'])
        check(
          `${u} cannot connect to the ${name} port ${String(port)}`,
          () => as(u, 'python3', ['-c', tcp(host, port)]).code !== 0 || 'connected',
        );
    }
    for (const u of ['yuki', 'yuki-sh', 'yuki-browser'])
      check(
        `${u} cannot read ${config.web.data_dir}`,
        () => as(u, 'ls', [config.web.data_dir]).code !== 0 || 'readable',
      );
    check('/etc/yuki/web.env is root:root 0600', () => {
      const r = sys.exec('stat', ['-c', '%U:%G %a', '/etc/yuki/web.env']);
      return r.stdout.trim() === 'root:root 600' || r.stdout.trim() || 'missing';
    });
    // Admin requests: root's results and history, and the processor's triggers.
    check(`${config.web.admin_dir} is root:root 755`, () => {
      const r = sys.exec('stat', ['-c', '%U:%G %a', config.web.admin_dir]);
      return r.stdout.trim() === 'root:root 755' || r.stdout.trim() || 'missing';
    });
    for (const unit of ['yuki-admin.path', 'yuki-admin.timer'])
      check(`${unit} is active`, () => {
        const r = sys.exec('systemctl', ['is-active', unit]);
        return r.stdout.trim() === 'active' || r.stdout.trim() || 'inactive';
      });
    check('yuki-web is active', () => {
      const r = sys.exec('systemctl', ['is-active', 'yuki-web']);
      return r.stdout.trim() === 'active' || r.stdout.trim() || 'inactive';
    });
    check('yuki-web accepts this yuki-core contract', () => {
      const r = sys.exec('curl', [
        '-sf',
        '-m',
        '5',
        `http://${config.web.bind.includes(':') ? `[${config.web.bind}]` : config.web.bind}:${String(config.web.port)}/healthz`,
      ]);
      if (r.code !== 0) return 'no answer from /healthz';
      try {
        const h = JSON.parse(r.stdout) as {
          compatible?: unknown;
          supports?: unknown;
          coreContract?: unknown;
        };
        return (
          h.compatible === true ||
          `yuki-core contract ${String(h.coreContract)}, yuki-web supports ${String(h.supports)}: update yuki-web`
        );
      } catch {
        return '/healthz did not answer JSON';
      }
    });
  }

  // restic and Chromium's sandbox.
  check(
    'restic is on the PATH of yuki',
    () => as('yuki', 'sh', ['-c', 'command -v restic']).code === 0 || 'not found',
  );
  // Each restic target answers a read-only command, run as yuki with the daemon's env file.
  for (const t of config.slowloop.backup.targets) {
    const name = `restic target ${t.name} answers`;
    const r = resticPing(config, sys, t.name, cfgPath);
    if (r.kind === 'ok') out.push({ name, ok: true });
    else if (r.kind === 'failed') out.push({ name, ok: false, detail: r.detail });
    else out.push({ name, ok: true, warn: true, detail: r.detail });
  }
  check('user namespaces available for Chromium', () => {
    const clone = sys.readFile('/proc/sys/kernel/unprivileged_userns_clone')?.trim();
    if (clone === '0') return 'kernel.unprivileged_userns_clone=0';
    const restricted = sys
      .readFile('/proc/sys/kernel/apparmor_restrict_unprivileged_userns')
      ?.trim();
    if (restricted !== '1') return true;
    const profiles = sys.readFile('/sys/kernel/security/apparmor/profiles') ?? '';
    return (
      profiles.includes('yuki-browserd-chromium') ||
      'restricted and the yuki-browserd-chromium AppArmor profile is not loaded'
    );
  });

  // Services.
  for (const unit of ['yuki-egress', 'yuki-shd', 'yuki-browserd', 'yuki-core']) {
    check(`${unit} is active`, () => {
      const r = sys.exec('systemctl', ['is-active', unit]);
      return r.stdout.trim() === 'active' || r.stdout.trim() || 'inactive';
    });
  }

  // Config hygiene.
  check('no secret in the config file', () => {
    const text = sys.readFile(cfgPath);
    if (text === undefined) return 'cannot read the config';
    return (
      !containsSecret(text) || 'a secret-looking value is in the config: move it to /etc/yuki/env'
    );
  });
  check('/etc/yuki/env sets every variable the config names', () => {
    const env = sys.readFile('/etc/yuki/env') ?? '';
    const set = new Set(
      env
        .split('\n')
        .map((l) => /^\s*([A-Z_][A-Z0-9_]*)\s*=\s*\S/.exec(l)?.[1])
        .filter((x): x is string => x !== undefined),
    );
    const needed = [
      ...(config.discord.enabled ? [config.discord.token_env] : []),
      ...(config.llm.provider === 'openrouter' ? [config.llm.api_key_env] : []),
      ...(config.tools.web_search.provider !== 'none' ? [config.tools.web_search.api_key_env] : []),
      ...(config.voice.tts.enabled && config.voice.tts.provider === 'dashscope'
        ? [config.voice.tts.dashscope.api_key_env]
        : []),
      ...((config.voice.stt.enabled && config.voice.stt.provider === 'deepgram') ||
      (config.voice.tts.enabled && config.voice.tts.provider === 'deepgram')
        ? [config.voice.stt.deepgram.api_key_env]
        : []),
      ...(config.observability.api.enabled || config.web.enabled
        ? [config.observability.api.token_env]
        : []),
      ...config.slowloop.backup.targets.flatMap((t) => [
        t.password_env,
        ...(t.credentials_env ? [t.credentials_env] : []),
      ]),
    ];
    const missing = [...new Set(needed)].filter((n) => !set.has(n));
    return missing.length === 0 || `missing or empty: ${missing.join(', ')}`;
  });
  check('observability API is off or not public', () => {
    const api = config.observability.api;
    return (
      !api.enabled || (api.host !== '0.0.0.0' && api.host !== '::') || `listens on ${api.host}`
    );
  });
  // Any single IP is allowed; plain HTTP with a bearer token belongs on loopback.
  warn('observability API listens on loopback', () => {
    const api = config.observability.api;
    return (
      !(api.enabled || config.web.enabled) ||
      isLoopbackHost(api.host) ||
      `listens on ${api.host}: plain HTTP with a bearer token; expose it through a VPN, a TLS proxy or an SSH tunnel instead`
    );
  });
  // The heartbeat balance: one kind (e.g. a promise that cannot move) taking most of the day.
  warn('heartbeat kinds are balanced over the last 24 hours', () => {
    const r = as('yuki', process.execPath, [
      fileURLToPath(new URL('./main.js', import.meta.url)),
      'heartbeats',
      '--json',
      '--config',
      cfgPath,
    ]);
    if (r.code !== 0) return 'could not read the heartbeat log';
    const b = heartbeatBalanceJson.safeParse(JSON.parse(r.stdout.trim().split('\n').at(-1) ?? ''));
    if (!b.success) return 'could not read the heartbeat log';
    const d = b.data.dominant;
    return (
      d === null ||
      `${d.kind} took ${String(d.percent)}% of the last ${String(b.data.total)} heartbeats${d.kind === 'promise' ? ': see sudo yukictl promise list' : ''}`
    );
  });
  // A shared host (README.md, Running next to other services): who else could read the secrets.
  const co = coHosted(sys);
  warn(
    'no other user has passwordless sudo',
    () =>
      co.sudoers.length === 0 ||
      `${co.sudoers.join(', ')}: any agent running as them can read /etc/yuki/env (owner decides)`,
  );
  warn(
    'no agent-like process runs as root',
    () =>
      co.agents.length === 0 ||
      `${co.agents.join('; ')}: a root process can read /etc/yuki/env (owner decides)`,
  );
  return out;
}

/** Time limit of the restic check, the ping's own 15 s plus starting the unit. */
const PING_UNIT_TIMEOUT_MS = 45_000;

/**
 * Whether one restic target answers: `yukictl backup ping <target> --json`
 * as yuki in a transient unit that loads `/etc/yuki/env` like the daemon's,
 * so the secrets reach restic through the environment only (never a command
 * line, never this output). When the environment cannot be had here, the
 * answer is a warning that says so rather than a failure.
 */
export function resticPing(
  config: Config,
  sys: DoctorSystem,
  target: string,
  cfgPath: string,
): { kind: 'ok' } | { kind: 'failed' | 'unknown'; detail: string } {
  if (sys.readFile('/etc/yuki/env') === undefined)
    return {
      kind: 'unknown',
      detail: '/etc/yuki/env cannot be read here: the target secrets are not available to check',
    };
  const r = sys.exec(
    'systemd-run',
    [
      '--wait',
      '--pipe',
      '--quiet',
      '--collect',
      '--uid=yuki',
      '--gid=yuki',
      '-p',
      'EnvironmentFile=/etc/yuki/env',
      '-p',
      `WorkingDirectory=${config.paths.data_dir}`,
      '-p',
      'RuntimeMaxSec=40',
      process.execPath,
      fileURLToPath(new URL('./main.js', import.meta.url)),
      'backup',
      'ping',
      target,
      '--json',
      '--config',
      cfgPath,
    ],
    { timeoutMs: PING_UNIT_TIMEOUT_MS },
  );
  let parsed: BackupPingResult | undefined;
  try {
    const p = backupPingResultSchema.safeParse(
      JSON.parse(r.stdout.trim().split('\n').at(-1) ?? ''),
    );
    parsed = p.success ? p.data : undefined;
  } catch {
    parsed = undefined;
  }
  if (parsed === undefined)
    return {
      kind: 'unknown',
      detail: 'could not run the check as yuki with /etc/yuki/env (systemd-run gave no answer)',
    };
  if (parsed.ok) return { kind: 'ok' };
  const reason = parsed.message.replace(/\s+/g, ' ').slice(0, 160);
  if (parsed.code === 'no_password' || parsed.code === 'restic_missing')
    return { kind: 'unknown', detail: `${parsed.code}: ${reason}` };
  return { kind: 'failed', detail: `${parsed.code}: ${reason}` };
}

/**
 * Render results: one line each, green ✓ / red ✗ / yellow ! on a terminal.
 * `quiet` leaves out the passed checks (failures, warnings and the summary stay).
 */
export function formatDoctor(
  results: readonly DoctorResult[],
  color: boolean,
  quiet = false,
): string[] {
  const g = (s: string) => (color ? `\u001b[32m${s}\u001b[0m` : s);
  const r = (s: string) => (color ? `\u001b[31m${s}\u001b[0m` : s);
  const y = (s: string) => (color ? `\u001b[33m${s}\u001b[0m` : s);
  const shown = quiet ? results.filter((x) => !x.ok || x.warn === true) : results;
  const lines = shown.map((x) =>
    x.warn === true
      ? `${y('!')} ${x.name}${x.detail ? `: ${x.detail}` : ''}`
      : x.ok
        ? `${g('✓')} ${x.name}`
        : `${r('✗')} ${x.name}${x.detail ? `: ${x.detail}` : ''}`,
  );
  const failed = results.filter((x) => !x.ok).length;
  const warned = results.filter((x) => x.warn === true).length;
  const warnText = warned > 0 ? y(`, ${String(warned)} warning(s) for you to decide`) : '';
  lines.push(
    (failed === 0
      ? g(`all ${String(results.length)} checks passed`)
      : r(`${String(failed)} of ${String(results.length)} checks failed`)) + warnText,
  );
  return lines;
}
