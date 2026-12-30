// Where the parts a bridge is made of keep what its tests look at or replace (its identity
// directory's resolver and entries, its listeners), under one name each, so a test of the whole
// bridge does not depend on which part holds it.

import type { GroupedLruMap, MacResolver, ClientIdentity } from "../../../src/plugins/wing/wing-bridge-identity.js";
import type { ListenerKind } from "../../../src/plugins/wing/wing-bridge-listeners.js";
import type { BridgeSettings, WingBridge } from "../../../src/plugins/wing/wing-bridge.js";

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

/** BridgeListeners' own. */
interface ListenersInternals {
  live: Record<ListenerKind, unknown>;
  restartListener(kind: ListenerKind, settings: BridgeSettings): Promise<void>;
  stopListener(kind: ListenerKind): Promise<void>;
}

/** The bridge's parts, read (and replaced) through: never a copy. The caller names what it uses of them (`as unknown as`). */
export function bridgeInternals(bridge: WingBridge): object {
  const own = bridge as unknown as { identities: DirectoryInternals; listeners: ListenersInternals };
  const { identities: directory, listeners } = own;
  const restart = listeners.restartListener.bind(listeners);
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
      return listeners.live.osc;
    },
    set osc(listener) {
      listeners.live.osc = listener;
    },
    get native() {
      return listeners.live.native;
    },
    set native(listener) {
      listeners.live.native = listener;
    },
    /** The OSC listener's restart alone: replaced, the other listeners' stay as they are. */
    get restartOsc() {
      return (settings: BridgeSettings) => restart("osc", settings);
    },
    set restartOsc(replacement) {
      listeners.restartListener = (kind, settings) => (kind === "osc" ? replacement(settings) : restart(kind, settings));
    },
    stopOsc: () => listeners.stopListener("osc"),
  };
}
