// A console's "host:port" on the server, compared or shown. How a host is read (consoleHost for a key,
// resolverSpelling and canonicalHost for a clash) is in shared/console-host.ts, the dashboard's too.

import { consoleHost } from "#shared/console-host.js";

export { consoleHost, normalizePeerHost, resolverSpelling } from "#shared/console-host.js";

/** A console's "host:port" as compared and keyed (peer keys, endpoint keys, the show-mode gates). */
export function consoleAddress(host: string, port: number): string {
  return `${consoleHost(host)}:${port}`;
}

/** A console's "host:port" as shown (a status, a notice): the host as the operator typed it, trimmed. */
export function consoleLabel(host: string, port: number): string {
  return `${host.trim()}:${port}`;
}
