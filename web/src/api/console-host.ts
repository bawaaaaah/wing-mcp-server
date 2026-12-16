// The server's console host comparison (consoleHost in src/plugins/wing/wing-console-address.ts),
// copied: the dashboard does not import from the server's sources. test/web/console-host.test.ts
// checks both agree on a table of spellings; change them together.

/**
 * A console host as the server compares and keys it ("" stays ""): trimmed and lower-cased (DNS is
 * case-insensitive), nothing else. "WING-B.local" and " wing-b.local " are one console; "wing-b."
 * or "[::1]" are other spellings the server treats as another console.
 */
export function consoleHost(host: string): string {
  return host.trim().toLowerCase();
}
