import type { OscArgument } from "osc";
import { TimerSet } from "../../core/timer-set.js";
import { buildClientPolicy, buildGlobalPolicy, buildSafeRules, policyFromRules, type ClientPolicy, type InsertKind, type SafeRules, type StripSources } from "./wing-bridge-safes.js";
import { WingBridgeMeters } from "./wing-bridge-meters.js";
import { emptyBridgeSafes, type BridgeConsole, type BridgeProfile, type BridgeSafes } from "./wing-config.js";
import { errorMessage } from "./wing-errors.js";
import type { WingMeterClient } from "./wing-meter-client.js";
import type { WingBranchResult, WingGetResult, WingParamChange, WingSubscriptionHandle } from "./wing-osc-client.js";
import type { WingStateCache } from "./wing-state-cache.js";

/** Backoff for reading a console's safe strips' input patches again while some are unknown. */
const SOURCES_RETRY_MIN_MS = 1000;
const SOURCES_RETRY_MAX_MS = 30_000;

/**
 * A console that sent nothing to the server's OSC client for this long is reported unreachable: two
 * heartbeats (7 s apart) missed, as the plugin's own health check counts it.
 */
export const BRIDGE_OSC_ANSWER_WITHIN_MS = 15_000;

/** A side's OSC reachability: see BridgeConsoleStatus.oscReachable and oscLastAnswerAt. */
export interface OscReachability {
  oscReachable: "reachable" | "unreachable" | "unknown";
  oscLastAnswerAt: number | null;
}

/** A console push, as the OSC client emits it. */
export interface ConsolePush {
  address: string;
  args: OscArgument[];
}

/** What a side uses of the OSC client it reads its console through (WingOscClient is one). */
export interface BridgeSideClient {
  get(path: string): Promise<WingGetResult | WingBranchResult>;
  subscribe(): WingSubscriptionHandle;
  getLastActivityAt(): number | null;
  on(event: "push", listener: (msg: ConsolePush) => void): unknown;
  off(event: "push", listener: (msg: ConsolePush) => void): unknown;
}

/** The OSC reachability of a side, at `now` (Date.now()). Exported for its unit test. */
export function oscReachability(side: { readonly client: Pick<BridgeSideClient, "getLastActivityAt"> | null; readonly clientSince: number }, now: number): OscReachability {
  if (!side.client) {
    return { oscReachable: "unknown", oscLastAnswerAt: null };
  }
  const last = side.client.getLastActivityAt();
  if (last !== null && now - last <= BRIDGE_OSC_ANSWER_WITHIN_MS) {
    return { oscReachable: "reachable", oscLastAnswerAt: last };
  }
  return { oscReachable: now - side.clientSince < BRIDGE_OSC_ANSWER_WITHIN_MS ? "unknown" : "unreachable", oscLastAnswerAt: last };
}

/** A strip whose inserted FX an allow-list may set (INSERTS_GIVEN). */
export interface InsertStrip {
  kind: InsertKind;
  index: number;
}

/** What the rules of every side are built from: the bridge settings that bear on safes. */
export interface SideRuleSettings {
  safes: BridgeSafes;
  safesMode: "blacklist" | "whitelist";
  safesScope: "mix" | "full";
  protectGlobal: boolean;
  profiles: readonly BridgeProfile[];
}

/** What a console's side asks of the bridge it belongs to: the settings in force, and where to report. */
export interface BridgeSideHost {
  /** True once the bridge has settings (before its first configure, nothing is read). */
  configured(): boolean;
  /** The bridge is on: retries are only worth running then. */
  enabled(): boolean;
  /** Some device is routed to console B, so B's patches and FX are worth reading. */
  usesB(): boolean;
  /** Channels/auxes made safe globally or by a profile. */
  safeStrips(kind: "ch" | "aux"): number[];
  /** The strips an allow-list gives the inserted FX of. */
  insertStrips(): InsertStrip[];
  /** What a side read changed: every side's rules are built again. */
  rulesChanged(): void;
  /** The bridge's lastError. */
  noteError(message: string): void;
  /** A push the side's OSC client heard. */
  onPush(consoleId: BridgeConsole, msg: ConsolePush): void;
  /** A subscription change of the side's own subscription (console B only, see `subscribes`). */
  onChange(consoleId: BridgeConsole, change: WingParamChange): void;
}

/** How a side is built: console A reads its state cache first; console B keeps a subscription of its own. */
export interface BridgeSideOptions {
  /** The state cache mirroring this console, or null (it mirrors console A only). */
  cache: Pick<WingStateCache, "get"> | null;
  /** Keep a subscription on the attached client (console A's changes come from the plugin's instead). */
  subscribes: boolean;
}

/**
 * One console's side of the bridge: the OSC client the bridge reads it through, what its safe
 * strips are patched from and which FX its mix strips hold (both differ between consoles), the
 * policies built from them, and the meter fan-out for its tablets.
 */
export class BridgeConsoleSide implements Disposable {
  private current: BridgeSideClient | null = null;
  /** When `client` was attached (Date.now()): a client that never answered is unreachable only after a while. */
  private attachedAt = 0;
  private subscription: WingSubscriptionHandle | null = null;
  private readonly sources = new Map<string, StripSources>();
  private readonly inserts = new Map<string, number[]>();
  private insertGeneration = 0;
  private resolveGeneration = 0;
  private safeRules: SafeRules;
  private global: ClientPolicy;
  /** Profiles routed to this console only. */
  private readonly profilePolicies = new Map<string, ClientPolicy>();
  readonly meters = new WingBridgeMeters();
  private ioSizesReading: Promise<void> | null = null;
  /** Reading the safe strips' input patches again after some could not be read (the console not answering yet). */
  private sourcesRetry: NodeJS.Timeout | null = null;
  /** The patch-read retry (sourcesRetry): cleared with it. */
  private readonly timers = new TimerSet();
  private sourcesRetryMs = SOURCES_RETRY_MIN_MS;

  private readonly onPush = (msg: ConsolePush): void => this.host.onPush(this.id, msg);
  private readonly onChange = (change: WingParamChange): void => this.host.onChange(this.id, change);

  constructor(
    readonly id: BridgeConsole,
    private readonly host: BridgeSideHost,
    private readonly options: BridgeSideOptions,
  ) {
    this.safeRules = buildSafeRules(emptyBridgeSafes(), () => undefined);
    this.global = policyFromRules(this.safeRules);
    this.meters.onNeedIoSizes = (meterClient) => {
      this.ioSizesReading ??= this.readIoSizes(meterClient).finally(() => (this.ioSizesReading = null));
    };
  }

  /** The OSC client the bridge reads this console through, or null. */
  get client(): BridgeSideClient | null {
    return this.current;
  }

  /** When `client` was attached (Date.now()). */
  get clientSince(): number {
    return this.attachedAt;
  }

  get rules(): SafeRules {
    return this.safeRules;
  }

  /** The policy of devices no profile matches, on this console. */
  get globalPolicy(): ClientPolicy {
    return this.global;
  }

  /** The policy of a profile routed to this console; undefined when none is built for it. */
  profilePolicy(profileId: string): ClientPolicy | undefined {
    return this.profilePolicies.get(profileId);
  }

  /** Every pattern the native proxy must walk for this console's policies, without repeats. */
  walkTargets(): string[] {
    return [...new Set([this.global, ...this.profilePolicies.values()].flatMap((policy) => policy.walkPatterns()))];
  }

  safesState(safeCount: number): "none" | "resolving" | "ready" {
    return safeCount === 0 ? "none" : this.safeRules.sourcesReady ? "ready" : "resolving";
  }

  reachability(now: number): OscReachability {
    return oscReachability(this, now);
  }

  /** A new OSC client (or none) for this console: what was read from the previous one is forgotten, then read again. */
  attach(client: BridgeSideClient | null): void {
    if (this.current === client) {
      return;
    }
    if (this.current) {
      this.current.off("push", this.onPush);
      this.subscription?.off("change", this.onChange);
      this.subscription?.close();
      this.subscription = null;
    }
    this.current = client;
    this.forgetConsoleState();
    if (client) {
      client.on("push", this.onPush);
      if (this.options.subscribes) {
        try {
          this.subscription = client.subscribe();
          this.subscription.on("change", this.onChange);
        } catch (err) {
          this.host.noteError(`could not subscribe to console ${this.id}: ${errorMessage(err)}`);
        }
      }
      void this.resolveSources();
      void this.resolveInserts();
    }
  }

  /**
   * The client changed (gone, or another console behind it): what was read from the previous one
   * must not land now, nor its retry fire, and its patches and FX slots say nothing about the new one
   * (all of /io/in protected, no FX writable, until they are read from it).
   */
  private forgetConsoleState(): void {
    this.attachedAt = Date.now();
    this.resolveGeneration += 1;
    this.insertGeneration += 1;
    this.clearSourcesRetry();
    // A new client starts afresh: the backoff earned by the previous one says nothing about it.
    this.sourcesRetryMs = SOURCES_RETRY_MIN_MS;
    this.sources.clear();
    this.inserts.clear();
    this.host.rulesChanged();
  }

  /** Builds this console's rules and policies from its own input patches and inserted FX. */
  rebuild(s: SideRuleSettings): void {
    const opts = { protectGlobal: s.protectGlobal, mode: s.safesMode, scope: s.safesScope };
    const lookup = (kind: "ch" | "aux", index: number) => this.sources.get(`${kind}:${index}`);
    const inserts = (kind: InsertKind, index: number) => this.inserts.get(`${kind}:${index}`);
    this.safeRules = s.safesMode === "blacklist" ? buildSafeRules(s.safes, lookup, opts) : buildSafeRules(emptyBridgeSafes(), lookup, opts);
    this.global = buildGlobalPolicy(s.safes, lookup, opts, inserts);
    this.profilePolicies.clear();
    for (const profile of s.profiles) {
      if (profile.console !== this.id) {
        continue;
      }
      this.profilePolicies.set(profile.id, buildClientPolicy(profile, this.global, lookup, opts, inserts));
    }
  }

  /** This console is used by some device: A always, B once a device is routed there. */
  private inUse(): boolean {
    return this.id === "A" || this.host.usesB();
  }

  /**
   * Reads which FX slot each insert of those strips (insertStrips) holds — the state cache first (console A),
   * then the console itself. A strip that cannot be read keeps no FX writable rather than guessing.
   */
  async resolveInserts(): Promise<void> {
    const generation = ++this.insertGeneration;
    const resolved = new Map<string, number[]>();
    if (this.inUse()) {
      for (const { kind, index } of this.host.insertStrips()) {
        const slots: number[] = [];
        let known = true;
        // An aux has no post-insert: asked for, it would never be known.
        for (const insert of kind === "aux" ? ["preins"] : ["preins", "postins"]) {
          const path = `/${kind}/${index}/${insert}/ins`;
          // The state cache mirrors console A only.
          let value = this.options.cache?.get(path)?.value;
          if (value === undefined && this.current) {
            try {
              const result = await this.current.get(path);
              if (result.kind === "leaf") {
                value = result.value;
              }
            } catch {
              // Unknown: no FX writable for this strip.
            }
          }
          if (value === undefined) {
            known = false;
          }
          const slot = /^FX(\d+)$/i.exec(String(value ?? ""));
          if (slot) {
            slots.push(Number(slot[1]));
          }
        }
        if (generation !== this.insertGeneration) {
          return;
        }
        if (known) {
          resolved.set(`${kind}:${index}`, slots);
        }
      }
    }
    if (generation !== this.insertGeneration) {
      return;
    }
    this.inserts.clear();
    for (const [key, value] of resolved) {
      this.inserts.set(key, value);
    }
    this.host.rulesChanged();
  }

  /**
   * Reads the input patch of every safe channel/aux: from the state cache when it holds it (console
   * A), otherwise from the console. A strip that cannot be read stays unknown, which keeps all of
   * `/io/in` protected rather than guessing.
   */
  async resolveSources(): Promise<void> {
    if (!this.host.configured()) {
      return;
    }
    const generation = ++this.resolveGeneration;
    const wanted = this.inUse() ? (["ch", "aux"] as const).flatMap((kind) => this.host.safeStrips(kind).map((index) => ({ kind, index }))) : [];
    const resolved = new Map<string, StripSources>();
    for (const { kind, index } of wanted) {
      const sources = await this.readSources(kind, index);
      if (generation !== this.resolveGeneration) {
        return;
      }
      if (sources) {
        resolved.set(`${kind}:${index}`, sources);
      }
    }
    this.sources.clear();
    for (const [key, value] of resolved) {
      this.sources.set(key, value);
    }
    this.host.rulesChanged();
    // The console booted after the server, or did not answer a read (a timeout): its whole /io/in
    // stays refused until every patch is known, so ask again (backing off) rather than wait for a
    // re-patch. Console A as console B. Only while the bridge is on and the console's client is
    // there: off (or closed, or the client gone), nothing would use what the retries read.
    if (resolved.size < wanted.length && this.inUse() && this.current && this.host.enabled()) {
      this.scheduleSourcesRetry();
    } else {
      this.clearSourcesRetry();
      this.sourcesRetryMs = SOURCES_RETRY_MIN_MS;
    }
  }

  /** A link to this console just opened: patches it did not give earlier may come now. */
  retryUnresolvedSources(): void {
    if (this.safeRules.sourcesReady) {
      return;
    }
    this.clearSourcesRetry();
    void this.resolveSources();
  }

  private scheduleSourcesRetry(): void {
    if (this.sourcesRetry) {
      return;
    }
    const delay = this.sourcesRetryMs;
    this.sourcesRetryMs = Math.min(delay * 2, SOURCES_RETRY_MAX_MS);
    this.sourcesRetry = this.timers.timeout(() => {
      this.sourcesRetry = null;
      if (!this.host.enabled()) {
        this.sourcesRetryMs = SOURCES_RETRY_MIN_MS;
        return;
      }
      void this.resolveSources();
    }, delay);
  }

  private clearSourcesRetry(): void {
    this.timers.clear(this.sourcesRetry);
    this.sourcesRetry = null;
  }

  /**
   * The retries given up (the bridge turned off, or closed): the backoff they earned goes too, so
   * turned back on they start again from the shortest delay.
   */
  cancelSourcesRetry(): void {
    this.clearSourcesRetry();
    this.sourcesRetryMs = SOURCES_RETRY_MIN_MS;
  }

  /** A patch read still running (or a retry due) must not land, nor schedule another: the bridge is closing. */
  abandonSourceReads(): void {
    this.resolveGeneration += 1;
    this.cancelSourcesRetry();
  }

  /** The bridge closed: its meter fan-out stops, and no retry is left behind. */
  close(): void {
    this.meters.close();
    this.clearSourcesRetry();
    // Whatever else of the side's own is pending: none outlives the bridge.
    this.timers.clearAll();
  }

  /** close(), for a side held by `using`. */
  [Symbol.dispose](): void {
    this.close();
  }

  private async readSources(kind: "ch" | "aux", index: number): Promise<StripSources | undefined> {
    const base = `/${kind}/${index}/in/conn`;
    const values: Record<string, number | string> = {};
    for (const leaf of ["grp", "in", "altgrp", "altin"]) {
      // The state cache mirrors console A only.
      const cached = this.options.cache?.get(`${base}/${leaf}`);
      if (cached) {
        values[leaf] = cached.value;
        continue;
      }
      if (!this.current) {
        return undefined;
      }
      try {
        const result = await this.current.get(`${base}/${leaf}`);
        if (result.kind !== "leaf") {
          return undefined;
        }
        values[leaf] = result.value;
      } catch {
        return undefined;
      }
    }
    const ref = (group: number | string | undefined, input: number | string | undefined) => {
      const g = String(group ?? "");
      const n = Number(input);
      return !g || g === "OFF" || !Number.isInteger(n) ? null : { group: g, index: n };
    };
    return { main: ref(values.grp, values.in), alt: ref(values.altgrp, values.altin) };
  }

  /**
   * Reads how many inputs/outputs each I/O group has (`/io/in`, `/io/out`, in the console's order),
   * from this console: a tablet's `source`/`output` meters are that long, and are held back until
   * it is known.
   */
  private async readIoSizes(meterClient: WingMeterClient): Promise<void> {
    const client = this.current;
    if (!client) {
      return;
    }
    try {
      const sizesOf = async (direction: "in" | "out"): Promise<number[]> => {
        const groups = await client.get(`/io/${direction}`);
        if (groups.kind !== "branch") {
          throw new Error(`/io/${direction} is not a branch`);
        }
        const sizes: number[] = [];
        for (const group of groups.children) {
          const entries = await client.get(`/io/${direction}/${group}`);
          sizes.push(entries.kind === "branch" ? entries.children.length : 0);
        }
        return sizes;
      };
      meterClient.setIoSizes({ source: await sizesOf("in"), output: await sizesOf("out") });
    } catch (err) {
      this.host.noteError(`could not read console ${this.id}'s I/O group sizes for tablet meters: ${errorMessage(err)}`);
    }
  }
}
