import dns from "node:dns";
import net from "node:net";

/**
 * Which source addresses may speak for the console on the OSC socket.
 *
 * It is bound on every interface and used to accept a datagram from anyone: a host on the same LAN
 * could inject a fake "OK" ack for a write or poison the state cache with invented values. OSC has
 * no request ids or authentication to lean on, so the source address is the one thing to check —
 * and a reliable one here, since every datagram it expects answers a request this server sent, and
 * so comes back through the same NAT mapping with the console's address. (The meter socket checks a
 * random report id instead; see wing-meter-client.ts.)
 */
export type ConsoleSources = ReadonlySet<string> | null;

/** "::ffff:192.168.1.50" and "192.168.1.50" are the same IPv4 sender. */
export function normalizeAddress(address: string): string {
  return address.startsWith("::ffff:") ? address.slice("::ffff:".length) : address;
}

/**
 * The console's IPv4 addresses (the socket is udp4). `null` — no filtering — when a hostname does
 * not resolve right now: being unable to resolve must not make the server deaf to a console that
 * is answering. The warning says so.
 */
export async function resolveConsoleSources(host: string): Promise<ConsoleSources> {
  if (!host) {
    return null;
  }
  if (net.isIP(host)) {
    return new Set([normalizeAddress(host)]);
  }
  try {
    const addresses = await dns.promises.lookup(host, { all: true, family: 4 });
    return new Set(addresses.map((entry) => normalizeAddress(entry.address)));
  } catch (err) {
    console.warn(`[wing] could not resolve ${host}; accepting UDP from any source until it does:`, err);
    return null;
  }
}

export function isFromConsole(sources: ConsoleSources, address: string | undefined): boolean {
  if (sources === null) {
    return true;
  }
  return address !== undefined && sources.has(normalizeAddress(address));
}

/** Logs the first datagram dropped from each foreign source, so a NAT/multi-homing setup is diagnosable. */
export function createDropReporter(label: string, host: string): (address: string | undefined) => void {
  const reported = new Set<string>();
  return (address) => {
    const key = address ?? "unknown";
    if (reported.has(key) || reported.size >= 20) {
      return;
    }
    reported.add(key);
    console.warn(`[${label}] ignoring UDP from ${key}: not the console (${host})`);
  };
}

/**
 * Like `createDropReporter`, for datagrams from the console's own address but not its OSC port (only
 * with `oscStrictSourcePort`). Its own budget, one slot per address (not per port), so port noise cannot use up the slots that report a
 * foreign address; the line names the port that was expected.
 */
export function createPortDropReporter(label: string, host: string, expectedPort: number): (address: string | undefined, port: number) => void {
  const reported = new Set<string>();
  return (address, port) => {
    const key = address ?? "unknown";
    if (reported.has(key) || reported.size >= 20) {
      return;
    }
    reported.add(key);
    console.warn(
      `[${label}] ignoring UDP from ${key}:${port}: the console (${host}) answers from OSC port ${expectedPort} (oscStrictSourcePort / WING_OSC_STRICT_SOURCE_PORT is on; turn it off if this console answers from another port)`,
    );
  };
}
