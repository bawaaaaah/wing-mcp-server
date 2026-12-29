// Where the parts a bridge is made of keep what its tests look at or replace (its identity
// directory's resolver and entries, its listeners), under one name each, so a test of the whole
// bridge does not depend on which part holds it.

import type { GroupedLruMap, MacResolver, ClientIdentity } from "../../../src/plugins/wing/wing-bridge-identity.js";
import type { WingBridge } from "../../../src/plugins/wing/wing-bridge.js";

type Client = { address: string; userAgent?: string };

/** BridgeIdentityDirectory's own. */
interface DirectoryInternals {
  macResolver: MacResolver;
  entries: GroupedLruMap<string, unknown>;
  profileMacAt: Map<string, unknown>;
  identify(client: Client): ClientIdentity | null;
  recheckUnknownMacs(): void;
  warnings(): string[];
}

/** The bridge's parts, read (and replaced) through: never a copy. The caller names what it uses of them (`as unknown as`). */
export function bridgeInternals(bridge: WingBridge): object {
  const own = bridge as unknown as { identities: DirectoryInternals; osc: unknown; native: unknown };
  const directory = own.identities;
  return {
    get macResolver() {
      return directory.macResolver;
    },
    set macResolver(resolver) {
      directory.macResolver = resolver;
    },
    get identities() {
      return directory.entries;
    },
    get profileMacAt() {
      return directory.profileMacAt;
    },
    identify: (client: Client) => directory.identify(client),
    recheckUnknownMacs: () => directory.recheckUnknownMacs(),
    macWarnings: () => directory.warnings(),
    get osc() {
      return own.osc;
    },
    set osc(listener) {
      own.osc = listener;
    },
    get native() {
      return own.native;
    },
    set native(listener) {
      own.native = listener;
    },
  };
}
