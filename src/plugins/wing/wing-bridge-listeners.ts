// The bridge's listeners (OSC, native, discovery): where each binds, when a save restarts it, why it
// is not listening. What each one is made of, and does once started, is the bridge's
// (wing-bridge.ts), given as a ListenerWiring.

import dgram from "node:dgram";
import net from "node:net";
import type { BridgeSettings } from "./wing-bridge-settings.js";
import { consoleAddress } from "./wing-console-address.js";
import { errnoCode } from "./wing-error-status.js";
import { errorMessage, type FieldProblem } from "./wing-errors.js";

/** The bridge's three listeners, in the order they are started (one that needs another after it: ListenerSpec.needs). */
export const LISTENER_KINDS = ["osc", "native", "discovery"] as const;
export type ListenerKind = (typeof LISTENER_KINDS)[number];

/** BridgeStatus.listenErrors: one per listener, each shown next to its own port. */
export interface BridgeListenErrors {
  osc: string | null;
  native: string | null;
  discovery: string | null;
}

/**
 * Why a listener could not bind, in the operator's words: the code's meaning first, Node's message
 * (which names the address) after it.
 */
export function listenFailure(what: string, port: number, err: unknown): string {
  return `The ${what} could not listen: ${listenFailureReason(port, err)}.`;
}

/** listenFailure's reason alone (a dry run says it as "would not listen"). */
function listenFailureReason(port: number, err: unknown): string {
  const code = errnoCode(err);
  return (
    code === "EADDRINUSE"
      ? `port ${port} is already in use (by another program, or by this server itself): pick another port`
      : code === "EACCES"
        ? `this server may not use port ${port} (ports under 1024 need administrator rights): pick a port above 1024`
        : code === "EADDRNOTAVAIL"
          ? "the bridge's interface address is not one of this machine's: check the bridge interface"
          : errorMessage(err)
  );
}

/** Where a listener binds: its protocol, port (as configured: 0 is any) and interface address. */
interface ListenerEndpoint {
  protocol: "tcp" | "udp";
  port: number;
  host: string;
}

function sameEndpoint(a: ListenerEndpoint, b: ListenerEndpoint): boolean {
  return a.protocol === b.protocol && a.port === b.port && a.host === b.host;
}

/** Binds a throwaway socket on `port` and closes it at once: null when it could bind, the error otherwise. */
async function probeBind(protocol: "tcp" | "udp", port: number, host: string): Promise<unknown> {
  if (protocol === "tcp") {
    const server = net.createServer();
    return new Promise<unknown>((resolve) => {
      server.once("error", (err) => resolve(err));
      server.listen({ port, host, exclusive: true }, () => server.close(() => resolve(null)));
    });
  }
  const socket = dgram.createSocket({ type: "udp4", reuseAddr: false });
  return new Promise<unknown>((resolve) => {
    socket.once("error", (err) => {
      socket.close();
      resolve(err);
    });
    socket.bind({ port, address: host, exclusive: true }, () => socket.close(() => resolve(null)));
  });
}

/** What sets one listener apart from the others, read from the settings. */
interface ListenerSpec {
  /** The setting its port is typed in, for a refusal to name. */
  field: string;
  /** Its name in the operator's words. */
  what: string;
  /** A listen failure's start in the server's log, the port following. */
  logged: string;
  /** What the listener is: a save that changes it restarts the listener. */
  key(s: BridgeSettings): string;
  /** Where it binds, null while it is off. */
  endpoint(s: BridgeSettings): ListenerEndpoint | null;
  /** Why it is not even tried under `s` although it is on, whatever the port: its listen error (`logged`: the log's line). Null: it is tried. */
  refused(s: BridgeSettings): { error: string; logged: string } | null;
  /** The listener it is of no use without: started after it, restarted with it, not started while it does not listen (then `error`). */
  needs?: { readonly kind: ListenerKind; readonly error: string };
}

function nativeRefused(s: BridgeSettings): ReturnType<ListenerSpec["refused"]> {
  // Never bound: at startup the HTTP server is not listening yet, and the bridge would take its port.
  return s.nativeRefusal
    ? {
        error: `The native bridge was not started: ${s.nativeRefusal.replace(/^bridgeNativePort: /, "")}`,
        logged: `native bridge not started on port ${s.nativePort}: it is this server's own HTTP port`,
      }
    : null;
}

/** The interface it binds: empty is every one, as 0.0.0.0 is, so retyping one as the other restarts nothing. */
const boundTo = (s: BridgeSettings): string => s.bindAddress || "0.0.0.0";

/**
 * Only what a key holds makes another listener: the rest (safes, protection, routing) applies in place.
 * Every console host in a key goes through consoleAddress: "WING.local" retyped as "wing.local" is
 * the same console and restarts nothing (its tablets stay connected).
 */
const LISTENERS: Readonly<Record<ListenerKind, ListenerSpec>> = {
  osc: {
    field: "bridgeOscPort",
    what: "OSC bridge",
    logged: "OSC bridge could not listen on port",
    key: (s) => JSON.stringify([s.enabled && s.osc, s.oscPort, boundTo(s), consoleAddress(s.consoleHost, s.consoleOscPort)]),
    endpoint: (s) => (s.enabled && s.osc ? { protocol: "udp", port: s.oscPort, host: boundTo(s) } : null),
    refused: () => null,
  },
  native: {
    field: "bridgeNativePort",
    what: "native bridge",
    logged: "native bridge could not listen on port",
    key: (s) => JSON.stringify([s.enabled && s.native, s.nativePort, boundTo(s), consoleAddress(s.consoleHost, s.consoleNativePort), s.nativeRefusal ?? null]),
    endpoint: (s) => (s.enabled && s.native && s.consoleHost ? { protocol: "tcp", port: s.nativePort, host: boundTo(s) } : null),
    refused: nativeRefused,
  },
  discovery: {
    field: "bridgeNativePort",
    what: "discovery responder (UDP)",
    logged: "discovery could not listen on UDP",
    key: (s) => JSON.stringify([s.enabled && s.native && s.discovery, s.nativePort, consoleAddress(s.consoleHost, s.consoleDiscoveryPort), s.name, s.advertiseHost, s.serialMode]),
    endpoint: (s) => (s.enabled && s.native && s.discovery && s.consoleHost ? { protocol: "udp", port: s.nativePort, host: "0.0.0.0" } : null),
    refused: () => null,
    // It announces the native port: not while the native listener is not listening (refused as this
    // server's own HTTP port, or failed to bind), whose listen error says why.
    needs: { kind: "native", error: "Discovery is not answered, so tablets do not list the bridge: it announces the native bridge, which is not listening." },
  },
};

/** What `kind`'s listener is under `s` (ListenerSpec.key), and whether it runs: for the test that show mode asks before a key changes. */
export const listenerKey = (kind: ListenerKind, s: BridgeSettings): string => LISTENERS[kind].key(s);
export const listenerRuns = (kind: ListenerKind, s: BridgeSettings): boolean => LISTENERS[kind].endpoint(s) !== null;

/** What each kind's listener is (WingBridgeOsc, WingNativeProxy, WingDiscoveryResponder in the bridge). */
export type ListenerTypes = Record<ListenerKind, { start(): Promise<void> }>;

/** How one kind of listener is made and let go, and what goes with it. */
export interface ListenerWiring<T> {
  /** A listener for these settings, not started. */
  create(settings: BridgeSettings): T;
  stop(listener: T): Promise<void>;
  /** It listens now. A failure here counts as one to listen. */
  started?(listener: T): void | Promise<void>;
  /** It is about to be stopped, or was not listening. */
  stopping?(): void;
  /** A save left it running: what it shows of the settings is retyped. */
  kept?(listener: T, settings: BridgeSettings): void;
}

/**
 * Starts and stops the bridge's listeners as its settings change: one save after another (`chain`), a
 * listener only when its key changed or it failed to listen. Says, for each, why it is not listening
 * although it should; `probe` tries a save's ports without saving.
 */
export class BridgeListeners<L extends ListenerTypes> {
  /** The listeners listening. */
  private readonly live: { [K in ListenerKind]: L[K] | null } = { osc: null, native: null, discovery: null };
  /** What each was last started as (ListenerSpec.key); empty: never, or closed. */
  private readonly keys: Record<ListenerKind, string> = { osc: "", native: "", discovery: "" };
  private readonly listenErrors: BridgeListenErrors = { osc: null, native: null, discovery: null };
  /**
   * Where each listener was last started (live or failed: its listen error then says why), null while
   * it is off or was not tried: a dry run only tries what a save changes against these (probe).
   */
  private readonly endpoints: Record<ListenerKind, ListenerEndpoint | null> = { osc: null, native: null, discovery: null };
  /** Serializes listener restarts (and dry runs): two quick config saves must not race to bind the same port. */
  private chain: Promise<void> = Promise.resolve();

  constructor(private readonly wiring: { readonly [K in ListenerKind]: ListenerWiring<L[K]> }) {}

  /** One listener, null while it is not listening. */
  get<K extends ListenerKind>(kind: K): L[K] | null {
    return this.live[kind];
  }

  /** Why each listener is not listening although it should (see BridgeStatus.listenErrors). */
  get errors(): Readonly<BridgeListenErrors> {
    return this.listenErrors;
  }

  /** The listen errors in one line, OSC first; null when every listener that should listen does. */
  errorSummary(): string | null {
    const errors = LISTENER_KINDS.map((kind) => this.listenErrors[kind]).filter((e) => e !== null);
    return errors.length > 0 ? errors.join(" ") : null;
  }

  /** Restarts the listeners `next` changes, or that failed to listen. Resolves once that is done; never rejects. */
  apply(next: BridgeSettings): Promise<void> {
    const changed = { osc: this.takeKey("osc", next), native: this.takeKey("native", next), discovery: this.takeKey("discovery", next) };
    // Which listeners this save restarts, told in the queue by its first step: every one of them is
    // stopped before any starts, so one may take a port another gives up (the OSC and native ports
    // swapped with discovery on), as the dry run counts on (probe).
    // A listener that failed to bind is tried again at the next save, its settings unchanged or not
    // (the port may have been freed meanwhile); one refused (nativeRefusal) only says so again. Its
    // listen error is read in the queue, not here: a restart queued ahead (an earlier save) may clear
    // it first, and two quick saves would otherwise restart the listener twice.
    const restart = { osc: false, native: false, discovery: false };
    void this.enqueue(async () => {
      for (const kind of LISTENER_KINDS) {
        const needs = LISTENERS[kind].needs?.kind;
        restart[kind] = changed[kind] || this.listenErrors[kind] !== null || (needs !== undefined && restart[needs]);
      }
      await Promise.all(LISTENER_KINDS.filter((kind) => restart[kind]).map((kind) => this.stopListener(kind)));
    });
    for (const kind of LISTENER_KINDS) {
      void this.enqueue(async () => {
        if (restart[kind]) {
          await this.restartListener(kind, next);
        } else {
          // Behind a restart still running, it retypes the listener that restart starts.
          this.keepListener(kind, next);
        }
      });
    }
    return this.chain;
  }

  /**
   * Whether `next`'s listeners could bind (a dry run), judged only on what the save changes: a listener
   * whose endpoint (protocol, port, interface) is the one it was last started on is not tried (live,
   * the save restarts it as is; failed, its listen error already says why, and refusing every other
   * change for it would leave the dashboard no way out). A changed one is tried on a throwaway socket,
   * closed at once: its port on its interface, or, when the port is one the save frees first (held by a
   * live listener of the same protocol, this one or another, that does not keep it: the save stops all
   * it restarts before starting any), port 0 on the new interface (it exists on this machine). Run in the restart queue: a restart still running has its
   * listeners as they will be, never half-stopped. Null when all could; otherwise why the first could
   * not, and its setting.
   */
  probe(next: BridgeSettings): Promise<FieldProblem | null> {
    return this.enqueue(() => this.probeChanged(next));
  }

  /** Stops every listener once what is queued is done; the next apply() starts them anew. Never rejects. */
  close(): Promise<void> {
    for (const kind of LISTENER_KINDS) {
      this.keys[kind] = "";
    }
    void this.enqueue(async () => {
      for (const kind of LISTENER_KINDS) {
        await this.stopListener(kind);
      }
      for (const kind of LISTENER_KINDS) {
        this.endpoints[kind] = null;
      }
    });
    return this.chain;
  }

  /** Runs `step` once every one queued before it is done, whether it failed or not. */
  private enqueue<T>(step: () => Promise<T>): Promise<T> {
    const run = this.chain.then(step);
    this.chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /** Whether `next` makes another listener of this kind than the last save did; it is the last save's from now. */
  private takeKey(kind: ListenerKind, next: BridgeSettings): boolean {
    const key = LISTENERS[kind].key(next);
    const changed = key !== this.keys[kind];
    this.keys[kind] = key;
    return changed;
  }

  private async restartListener<K extends ListenerKind>(kind: K, settings: BridgeSettings): Promise<void> {
    await this.stopListener(kind);
    this.listenErrors[kind] = null;
    this.endpoints[kind] = null;
    const spec = LISTENERS[kind];
    const endpoint = spec.endpoint(settings);
    if (!endpoint) {
      return;
    }
    const why = this.notStarted(kind, settings);
    if (why !== null) {
      this.listenErrors[kind] = why;
      return;
    }
    const wiring = this.wiring[kind];
    const listener = wiring.create(settings);
    this.endpoints[kind] = endpoint;
    try {
      await listener.start();
      this.live[kind] = listener;
      await wiring.started?.(listener);
    } catch (err) {
      await wiring.stop(listener).catch(() => undefined);
      this.listenErrors[kind] = listenFailure(spec.what, endpoint.port, err);
      console.error(`[wing-bridge] ${spec.logged} ${endpoint.port}: ${errorMessage(err)}`);
    }
  }

  /** Why a listener that is on is not even tried, as its listen error; null: it is. */
  private notStarted(kind: ListenerKind, settings: BridgeSettings): string | null {
    const refusal = LISTENERS[kind].refused(settings);
    if (refusal) {
      console.error(`[wing-bridge] ${refusal.logged}`);
      return refusal.error;
    }
    const { needs } = LISTENERS[kind];
    return needs && this.live[needs.kind] === null ? needs.error : null;
  }

  private async stopListener<K extends ListenerKind>(kind: K): Promise<void> {
    const listener = this.live[kind];
    this.live[kind] = null;
    this.wiring[kind].stopping?.();
    if (listener) {
      await this.wiring[kind].stop(listener);
    }
  }

  private keepListener<K extends ListenerKind>(kind: K, settings: BridgeSettings): void {
    const listener = this.live[kind];
    if (listener) {
      this.wiring[kind].kept?.(listener, settings);
    }
  }

  private async probeChanged(next: BridgeSettings): Promise<FieldProblem | null> {
    const checks = LISTENER_KINDS.flatMap((kind) => {
      const endpoint = LISTENERS[kind].endpoint(next);
      // Refused, the native listener is not tried, nor the responder that would announce it.
      const needs = LISTENERS[kind].needs?.kind;
      const refused = LISTENERS[kind].refused(next) ?? (needs && LISTENERS[needs].refused(next));
      return endpoint && !refused ? [{ kind, endpoint }] : [];
    });
    // The endpoints the save frees before binding any: each live listener's, unless it is started there again.
    const freedEndpoints = LISTENER_KINDS.flatMap((kind) => {
      const held = this.live[kind] ? this.endpoints[kind] : null;
      const again = checks.find((check) => check.kind === kind)?.endpoint;
      return held && !(again && sameEndpoint(held, again)) ? [held] : [];
    });
    for (const { kind, endpoint: wanted } of checks) {
      const current = this.endpoints[kind];
      if (current && sameEndpoint(current, wanted)) {
        continue;
      }
      const onPort = freedEndpoints.filter((e) => e.protocol === wanted.protocol && e.port === wanted.port);
      const freed = onPort.find((e) => e.host === wanted.host) ?? onPort[0] ?? null;
      if (freed && freed.host === wanted.host) {
        continue;
      }
      // Freed on another interface: only that the new interface is one of this machine's is tried.
      const err = await probeBind(wanted.protocol, freed ? 0 : wanted.port, wanted.host);
      if (err) {
        const { field, what } = LISTENERS[kind];
        return { field, message: `the ${what} would not listen: ${listenFailureReason(wanted.port, err)}.` };
      }
    }
    return null;
  }
}
