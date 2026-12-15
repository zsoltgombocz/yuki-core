import { isIP } from 'node:net';

type V4Range = [base: number, bits: number, why: string];

const V4_BLOCKED: V4Range[] = [
  [ipv4('0.0.0.0'), 8, 'this network'],
  [ipv4('10.0.0.0'), 8, 'private'],
  [ipv4('100.64.0.0'), 10, 'CGNAT / Tailscale'],
  [ipv4('127.0.0.0'), 8, 'loopback'],
  [ipv4('169.254.0.0'), 16, 'link-local / cloud metadata'],
  [ipv4('172.16.0.0'), 12, 'private'],
  [ipv4('192.0.0.0'), 24, 'IETF protocol assignments'],
  [ipv4('192.0.2.0'), 24, 'documentation'],
  [ipv4('192.168.0.0'), 16, 'private'],
  [ipv4('198.18.0.0'), 15, 'benchmarking'],
  [ipv4('198.51.100.0'), 24, 'documentation'],
  [ipv4('203.0.113.0'), 24, 'documentation'],
  [ipv4('224.0.0.0'), 4, 'multicast'],
  [ipv4('240.0.0.0'), 4, 'reserved'],
];

function ipv4(s: string): number {
  return s.split('.').reduce((acc, o) => acc * 256 + Number(o), 0);
}

function v4Blocked(addr: string): string | undefined {
  const n = ipv4(addr);
  for (const [base, bits, why] of V4_BLOCKED) {
    const size = 2 ** (32 - bits);
    if (n >= base && n < base + size) return why;
  }
  return undefined;
}

/** Expand an IPv6 address into 8 groups of 16 bits. */
function v6Groups(addr: string): number[] | undefined {
  let s = addr.toLowerCase().split('%')[0] ?? '';
  // embedded IPv4 tail
  const v4 = /(\d+\.\d+\.\d+\.\d+)$/.exec(s);
  if (v4?.[1]) {
    const n = ipv4(v4[1]);
    s = s.slice(0, -v4[1].length) + `${(n >>> 16).toString(16)}:${(n & 0xffff).toString(16)}`;
  }
  const [head = '', tail] = s.split('::');
  const h = head === '' ? [] : head.split(':');
  const t = tail === undefined || tail === '' ? [] : tail.split(':');
  const fill = tail === undefined ? 0 : 8 - h.length - t.length;
  if (fill < 0) return undefined;
  const groups = [...h, ...Array<string>(fill).fill('0'), ...t].map((g) => parseInt(g, 16));
  return groups.length === 8 && groups.every((g) => Number.isInteger(g) && g >= 0 && g <= 0xffff)
    ? groups
    : undefined;
}

function v6Blocked(addr: string): string | undefined {
  const g = v6Groups(addr);
  if (!g) return 'unparseable IPv6';
  const [a = 0, b = 0, c = 0, d = 0, e = 0, f = 0, g6 = 0, h = 0] = g;
  const embedded = (): string =>
    `${String(g6 >>> 8)}.${String(g6 & 255)}.${String(h >>> 8)}.${String(h & 255)}`;
  if (g.every((x) => x === 0)) return 'unspecified';
  if (a === 0 && b === 0 && c === 0 && d === 0 && e === 0 && f === 0 && g6 === 0 && h === 1)
    return 'loopback';
  // IPv4-mapped ::ffff:a.b.c.d and IPv4-compatible ::a.b.c.d
  if (a === 0 && b === 0 && c === 0 && d === 0 && e === 0 && (f === 0xffff || f === 0)) {
    const why = v4Blocked(embedded());
    return why === undefined ? undefined : `IPv4-mapped ${why}`;
  }
  // NAT64 64:ff9b::/96
  if (a === 0x64 && b === 0xff9b && c === 0 && d === 0 && e === 0 && f === 0) {
    const why = v4Blocked(embedded());
    return why === undefined ? undefined : `NAT64 ${why}`;
  }
  if ((a & 0xfe00) === 0xfc00) return 'unique local';
  if ((a & 0xffc0) === 0xfe80) return 'link-local';
  if ((a & 0xff00) === 0xff00) return 'multicast';
  if (a === 0x2001 && b === 0x0db8) return 'documentation';
  return undefined;
}

/**
 * Why an address must not be contacted, or `undefined` when it
 * is a public unicast address. Covers private, loopback, link-local, CGNAT
 * (Tailscale) and cloud metadata ranges, including IPv4-mapped IPv6.
 */
export function blockedAddressReason(addr: string): string | undefined {
  const kind = isIP(addr);
  if (kind === 4) return v4Blocked(addr);
  if (kind === 6) return v6Blocked(addr);
  return 'not an IP address';
}
