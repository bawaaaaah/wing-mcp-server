// How a console's address is compared and keyed: a host name is case-insensitive (DNS), so
// "WING.local" and "wing.local" are one console. The stored config keeps what the operator typed;
// only comparisons and keys go through here (the sync clash rules go further: see canonicalHost in
// wing-config.ts, which also reads every spelling of this machine as one).

/** A console host as compared: trimmed and lower-cased ("" stays ""). */
export function consoleHost(host: string): string {
  return host.trim().toLowerCase();
}

/** A console's "host:port" as compared and keyed (peer keys, endpoint keys, the show-mode gates). */
export function consoleAddress(host: string, port: number): string {
  return `${consoleHost(host)}:${port}`;
}
