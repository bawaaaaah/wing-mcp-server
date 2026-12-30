// Where the parts a bridge is made of keep what its tests look at or replace (its identity
// directory's resolver and entries, its listeners), under one name each, so a test of the whole
// bridge does not depend on which part holds it.

import type { GroupedLruMap, MacResolver, ClientIdentity } from "../../../src/plugins/wing/wing-bridge-identity.js";
import type { WingBridgeOsc } from "../../../src/plugins/wing/wing-bridge-osc.js";
import type { ListenerKind } from "../../../src/plugins/wing/wing-bridge-listeners.js";
import type { WingNativeProxy } from "../../../src/plugins/wing/wing-bridge-native.js";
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
  live: { osc: WingBridgeOsc | null; native: WingNativeProxy | null };
  restartListener(kind: ListenerKind, settings: BridgeSettings): Promise<void>;
  stopListener(kind: ListenerKind): Promise<void>;
}

/** What a test puts in a listener's place: only what the bridge calls of it there. */
interface StandIn {
  recheckRoutes(address?: string): unknown;
  getClients?(): object[];
  getStatus?(): object;
}

export interface BridgeInternals extends Pick<DirectoryInternals, "macResolver" | "profileMacAt" | "identify" | "recheckUnknownMacs"> {
  readonly identities: DirectoryInternals["entries"];
  macWarnings(): string[];
  /** The live listeners; a test may put in their place one with only what it uses of them. */
  get osc(): WingBridgeOsc | null;
  set osc(listener: StandIn | null);
  get native(): WingNativeProxy | null;
  set native(listener: StandIn | null);
  /** The OSC listener's restart alone: replaced, the other listeners' stay as they are. */
  restartOsc(settings: BridgeSettings): Promise<void>;
  stopOsc(): Promise<void>;
}

/** The bridge's parts, read (and replaced) through: never a copy. */
export function bridgeInternals(bridge: WingBridge): BridgeInternals {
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
    get osc(): WingBridgeOsc | null {
      return listeners.live.osc;
    },
    set osc(listener: StandIn | null) {
      listeners.live.osc = listener as unknown as WingBridgeOsc | null;
    },
    get native(): WingNativeProxy | null {
      return listeners.live.native;
    },
    set native(listener: StandIn | null) {
      listeners.live.native = listener as unknown as WingNativeProxy | null;
    },
    get restartOsc() {
      return (settings: BridgeSettings) => restart("osc", settings);
    },
    set restartOsc(replacement) {
      listeners.restartListener = (kind, settings) => (kind === "osc" ? replacement(settings) : restart(kind, settings));
    },
    stopOsc: () => listeners.stopListener("osc"),
  };
}
