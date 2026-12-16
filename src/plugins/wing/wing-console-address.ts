// How a console's address is compared and keyed. The stored config keeps what the operator typed;
// only comparisons and keys go through here. Two layers:
//
// - consoleHost / consoleAddress (keys: a client to reopen, a bridge listener or lane to restart, a
//   show-mode gate, "is this host new" before the format checks): the host trimmed and lower-cased,
//   nothing more. DNS is case-insensitive, so "WING.local" and "wing.local" are one console; any other
//   difference may reach another socket or be refused where the other is not ("::ffff:127.0.0.1" is
//   an IPv6 address to a udp4 socket, "127.1" is refused by hostFormatProblem, "wing." and "wing" go
//   through different resolver searches), so it is another key: a change reconnects, a new spelling
//   meets the format checks.
// - resolverSpelling (canonicalHost in wing-config.ts, the sync clash rules; matching a discovery
//   reply): every spelling a resolver reads as one address is one host (trailing dot, brackets, IPv6
//   compressed form, IPv4-mapped and legacy IPv4). canonicalHost then also reads every spelling of
//   this machine as one: right for a clash (fail closed), never for a key.

import net from "node:net";
import { domainToASCII } from "node:url";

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
  if (host.endsWith(".") && net.isIP(host.slice(0, -1))) {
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
  if (net.isIPv6(name)) {
    try {
      name = new URL(`http://[${name}]`).hostname.replace(/^\[(.*)\]$/, "$1");
    } catch {
      // keep it as typed
    }
  }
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

/** A console's "host:port" as compared and keyed (peer keys, endpoint keys, the show-mode gates). */
export function consoleAddress(host: string, port: number): string {
  return `${consoleHost(host)}:${port}`;
}

/** A console's "host:port" as shown (a status, a notice): the host as the operator typed it, trimmed. */
export function consoleLabel(host: string, port: number): string {
  return `${host.trim()}:${port}`;
}
