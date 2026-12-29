// How a console's address is compared and keyed. The stored config keeps what the operator typed;
// only comparisons and keys go through here. The server and the dashboard both read hosts here, so
// what one takes as the same console, the other does. Two layers:
//
// - consoleHost, and consoleAddress in wing-console-address.ts (keys: a client to reopen, a bridge
//   listener or lane to restart, a show-mode gate, "is this host new" before the format checks): the
//   host trimmed and lower-cased, nothing more. DNS is case-insensitive, so "WING.local" and
//   "wing.local" are one console; any other difference may reach another socket or be refused where
//   the other is not ("::ffff:127.0.0.1" is an IPv6 address to a udp4 socket, "127.1" is refused by
//   hostFormatProblem, "wing." and "wing" go through different resolver searches), so it is another
//   key: a change reconnects, a new spelling meets the format checks.
// - resolverSpelling (canonicalHost, the sync clash rules; matching a discovery reply): every
//   spelling a resolver reads as one address is one host (trailing dot, brackets, IPv6 compressed
//   form, IPv4-mapped and legacy IPv4). canonicalHost then also reads every spelling of this machine
//   as one: right for a clash (fail closed), never for a key.
//
// No Node here: the IP and punycode readings below stand in for net.isIP and url.domainToASCII, which
// test/shared/console-host.test.ts checks them against.

/** The one browser-and-Node global this file needs, declared here: shared/ is typed with neither's types. */
declare const URL: new (url: string) => { hostname: string };

/** What the URL below holds until a name is set: still there, the setter refused it. */
const NO_HOST = "unset.invalid";

/** `host` in punycode, "" when it is no host: what Node's url.domainToASCII gives (the same URL host setter). */
function domainToASCII(host: string): string {
  const url = new URL(`ws://${NO_HOST}`);
  url.hostname = host;
  return url.hostname === NO_HOST ? "" : url.hostname;
}

/** An IPv6 address (no zone, no brackets) in its one compressed form, null when `host` is none. */
function compressedIPv6(host: string): string | null {
  if (!host.includes(":") || !/^[0-9a-f:.]+$/i.test(host)) {
    return null;
  }
  try {
    return new URL(`http://[${host}]`).hostname.slice(1, -1);
  } catch {
    return null;
  }
}

/** A dotted quad, each part 0 to 255 without leading zeros, as net.isIPv4 reads one. */
function isIPv4(host: string): boolean {
  return /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\.(?!$)|$)){4}$/.test(host);
}

/** An IPv4 or IPv6 address, a zone ("fe80::1%eth0") allowed: net.isIP. */
export function isIP(host: string): boolean {
  return isIPv4(host) || compressedIPv6(host.replace(/%[0-9A-Za-z.:-]+$/, "")) !== null;
}

/**
 * What a host field is made of once trimmed: "[fe80::1]" loses its brackets, "10.0.0.2." its dot,
 * and a non-ASCII name goes through punycode (what a resolver wants). Anything it cannot convert
 * is returned as typed (`peerHostFormatProblem` then says so).
 */
export function normalizePeerHost(raw: string): string {
  let host = raw.trim();
  if (/^\[[^\]]*\]$/.test(host)) {
    host = host.slice(1, -1);
  }
  if (host.endsWith(".") && isIP(host.slice(0, -1))) {
    host = host.slice(0, -1);
  }
  if (/[^\x00-\x7f]/.test(host) && !/\s/.test(host)) {
    host = domainToASCII(host) || host;
  }
  return host;
}

/**
 * The dotted quad a resolver reads `name` as when it is one of the legacy IPv4 spellings inet_aton
 * takes (what getaddrinfo, so Node's sockets, accept): one to four parts, each decimal, octal (a
 * leading 0) or hex (0x), the last one filling the bytes left ("127.1", "0x7f.1", "0x7f000001",
 * "0177.0.0.1"). Null when it is not one (a name, or a part out of range: "256.1", "08.1").
 */
function legacyIPv4(name: string): string | null {
  const parts = name.split(".");
  if (parts.length > 4) {
    return null;
  }
  const values: number[] = [];
  for (const raw of parts) {
    // Leading zeros mean nothing to inet_aton ("0000000000000177" is octal 177, "0x0000007f" is 0x7f):
    // dropped first, so the length limit below reads the digits that count.
    const part = /^0x/i.test(raw) ? raw.replace(/^(0x)0+(?=[0-9a-f])/i, "$1") : raw.replace(/^0+(?=[0-7])/, "0");
    // At most 12 characters: any valid part fits (0x + 8 hex digits, 12 octal digits), and parseInt stays exact.
    if (part.length > 12) {
      return null;
    }
    let value: number;
    if (/^0x[0-9a-f]+$/i.test(part)) {
      value = parseInt(part.slice(2), 16);
    } else if (/^0[0-7]*$/.test(part)) {
      value = parseInt(part, 8);
    } else if (/^[1-9][0-9]*$/.test(part)) {
      value = parseInt(part, 10);
    } else {
      return null;
    }
    values.push(value);
  }
  const last = values.pop() as number;
  if (values.some((v) => v > 255) || last >= 256 ** (4 - values.length)) {
    return null;
  }
  const address = values.reduce((sum, v, i) => sum + v * 256 ** (3 - i), 0) + last;
  return [24, 16, 8, 0].map((shift) => Math.floor(address / 2 ** shift) % 256).join(".");
}

/**
 * A host as a resolver reads it, for the clash rules and for matching an address seen on the wire
 * ("" stays ""): normalised like peerHost (trimmed, punycode, no brackets), lower-cased, no trailing
 * dot, an IPv6 address in its one compressed form, "::ffff:a.b.c.d" (as URL spells it, ::ffff:7f00:1,
 * too) as "a.b.c.d", and a legacy IPv4 spelling ("127.1", "0x7f.1") as its dotted quad. Idempotent.
 * Never a key (see the header): two spellings it merges may still open different sockets.
 */
export function resolverSpelling(host: string): string {
  let name = normalizePeerHost(host).toLowerCase().replace(/\.$/, "").replace(/^\[(.*)\]$/, "$1");
  // An address with a zone has no such form: kept as typed.
  name = compressedIPv6(name) ?? name;
  // URL turns "::ffff:127.0.0.1" into "::ffff:7f00:1": the mapped form of an IPv4 address, too.
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(name);
  if (mapped) {
    const hi = parseInt(mapped[1] as string, 16);
    const lo = parseInt(mapped[2] as string, 16);
    name = `${Math.floor(hi / 256)}.${hi % 256}.${Math.floor(lo / 256)}.${lo % 256}`;
  }
  return legacyIPv4(name) ?? name;
}

/**
 * A console host as compared and keyed ("" stays ""): trimmed and lower-cased (DNS is case-insensitive),
 * nothing else, so a host retyped in another case is the same console and every other spelling is
 * another one (see the header). Idempotent.
 */
export function consoleHost(host: string): string {
  return host.trim().toLowerCase();
}

/**
 * Stands for 127.0.0.1 and its aliases (localhost, ::1) and the unspecified addresses (0.0.0.0, ::),
 * which reach the same sockets; not a possible hostname (it has a space). Another address of 127/8
 * (127.0.0.2) is kept as it is by canonicalHost, but isLoopbackHost takes it as this machine, and the
 * console comparisons go by that (see sameConsoleHost).
 */
const LOOPBACK = "<this machine>";

/**
 * resolverSpelling's reading of a host (normalised like peerHost, lower-cased, no trailing dot, one
 * IPv6 and one IPv4 spelling) with every spelling of this machine (LOCAL_HOSTS, "0:0:0:0:0:0:0:1" and
 * "localhost.localdomain" included) as one. The wider of the two layers (see the header): a
 * clash check fails closed, so it merges what may resolve alike; a key (consoleAddress, trimmed and
 * lower-cased only) does not, since a different spelling may reach another socket.
 */
export function canonicalHost(host: string): string {
  const name = resolverSpelling(host);
  return LOCAL_HOSTS.has(name) || name.endsWith(".localhost") ? LOOPBACK : name;
}

const LOCAL_HOSTS = new Set([
  "localhost",
  "localhost.localdomain",
  "localhost6",
  "localhost6.localdomain6",
  "ip6-localhost",
  "ip6-loopback",
  "127.0.0.1",
  "::1",
  "0.0.0.0",
  "::",
]);

/** `host` is this machine by loopback alone: canonicalHost's LOOPBACK, or any address of 127/8 (each octet 0..255). */
export function isLoopbackHost(host: string): boolean {
  const name = canonicalHost(host);
  return name === LOOPBACK || (isIPv4(name) && name.startsWith("127."));
}

/**
 * Two hosts are one console as a clash check reads them: one canonicalHost, or both this machine.
 * `isThisMachine`: what this machine is besides loopback, where that is known (the server knows its
 * interfaces and name; the dashboard does not). An empty host is no console, so never the same one.
 */
export function sameConsoleHost(a: string, b: string, isThisMachine: (host: string) => boolean = isLoopbackHost): boolean {
  const name = canonicalHost(a);
  return name !== "" && (name === canonicalHost(b) || (isThisMachine(a) && isThisMachine(b)));
}
