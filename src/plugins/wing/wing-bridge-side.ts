import { isDeepStrictEqual } from "node:util";
import type { OscArgument } from "osc";
import { TimerSet } from "../../core/timer-set.js";
import { buildClientPolicy, buildGlobalPolicy, buildSafeRules, policyFromRules, type ClientPolicy, type InsertKind, type SafeRules, type StripSources } from "./wing-bridge-safes.js";
import { WingBridgeMeters } from "./wing-bridge-meters.js";
import { emptyBridgeSafes, type BridgeConsole, type BridgeProfile, type BridgeSafes } from "./wing-config.js";
import { errorMessage } from "./wing-errors.js";
import type { WingMeterClient } from "./wing-meter-client.js";
import type { WingBranchResult, WingGetResult, WingParamChange, WingSubscriptionHandle } from "./wing-osc-client.js";
import type { WingStateCache } from "./wing-state-cache.js";

/** Backoff for reading a console's input patches or inserts again while some are unknown. */
const RETRY_MIN_MS = 1000;
const RETRY_MAX_MS = 30_000;
/** How long the inserts are left to settle once one changed, before they are read again. */
const INSERTS_SETTLE_MS = 50;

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

/** The two inserts a strip may have. */
export type InsertNode = "preins" | "postins";

/** The inserts of a strip. An aux has no post-insert: asked for, it would never be known. */
function insertNodes({ kind }: InsertStrip): readonly InsertNode[] {
  return kind === "aux" ? ["preins"] : ["preins", "postins"];
}

function insertKey(kind: InsertKind, index: number, node: InsertNode): string {
  return `/${kind}/${index}/${node}`;
}

/** The FX slot an insert's value names ("FX7"), null for none ("NONE", or anything else). */
function insertedSlot(value: number | string): number | null {
  const slot = /^FX(\d+)$/i.exec(String(value));
  return slot ? Number(slot[1]) : null;
}

/** An insert as the console pushed it: which one, and what it now holds. */
export interface InsertPush {
  kind: InsertKind;
  index: number;
  node: InsertNode;
  value: number | string;
}

/** Insert pushes heard, the last of each insert and of each FX slot: what they take away from inserts read before them. */
class InsertPushes {
  /** What each insert pushed holds. */
  private readonly slotOf = new Map<string, number | null>();
  /** The insert each FX slot pushed went to. */
  private readonly insertOf = new Map<number, string>();

  constructor(...pushes: InsertPush[]) {
    for (const push of pushes) {
      this.note(push);
    }
  }

  get empty(): boolean {
    return this.slotOf.size === 0;
  }

  note({ kind, index, node, value }: InsertPush): void {
    const key = insertKey(kind, index, node);
    const slot = insertedSlot(value);
    this.slotOf.set(key, slot);
    if (slot !== null) {
      this.insertOf.set(slot, key);
    }
  }

  /** The inserts among those no push contradicts: none is added, only a read gives one. */
  keptOf(inserts: ReadonlyMap<string, number>): ReadonlyMap<string, number> {
    return new Map([...inserts].filter(([key, slot]) => (this.slotOf.get(key) ?? slot) === slot && this.slotOf.get(key) !== null && (this.insertOf.get(slot) ?? key) === key));
  }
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

/** Reads again what a console did not give, later and later, while the bridge is on. */
class ReadRetry {
  private timer: NodeJS.Timeout | null = null;
  private delay = RETRY_MIN_MS;

  constructor(
    private readonly timers: TimerSet,
    private readonly of: { readonly enabled: () => boolean; readonly read: () => void },
  ) {}

  /** A read is due. @internal For the tests alone. */
  get pending(): boolean {
    return this.timer !== null;
  }

  /** How long the next one will wait. @internal For the tests alone. */
  get delayMs(): number {
    return this.delay;
  }

  schedule(): void {
    if (this.timer) {
      return;
    }
    const delay = this.delay;
    this.delay = Math.min(delay * 2, RETRY_MAX_MS);
    this.timer = this.timers.timeout(() => {
      this.timer = null;
      if (!this.of.enabled()) {
        this.delay = RETRY_MIN_MS;
        return;
      }
      this.of.read();
    }, delay);
  }

  /** None due any more; the backoff earned stays. */
  clear(): void {
    this.timers.clear(this.timer);
    this.timer = null;
  }

  /** None due, and the next one from the shortest delay. */
  reset(): void {
    this.clear();
    this.delay = RETRY_MIN_MS;
  }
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
  /** The FX slot in each insert followed that holds one, by its key (insertKey). */
  private inserts: ReadonlyMap<string, number> = new Map();
  /** The inserts are read again shortly (insertChanged). */
  private insertsDue: NodeJS.Timeout | null = null;
  /** The insert pushes heard since the read under way began (null: none under way), which its answers may predate. */
  private pushedMeanwhile: InsertPushes | null = null;
  private insertGeneration = 0;
  private resolveGeneration = 0;
  private safeRules: SafeRules;
  private global: ClientPolicy;
  /** Profiles routed to this console only. */
  private readonly profilePolicies = new Map<string, ClientPolicy>();
  readonly meters = new WingBridgeMeters();
  private ioSizesReading: Promise<void> | null = null;
  private readonly timers = new TimerSet();
  /** Reading the safe strips' input patches again after some could not be read (the console not answering yet). */
  private readonly sourcesRetry = new ReadRetry(this.timers, { enabled: () => this.host.enabled(), read: () => void this.resolveSources() });
  /** The same for the followed strips' inserts. */
  private readonly insertsRetry = new ReadRetry(this.timers, { enabled: () => this.host.enabled(), read: () => void this.resolveInserts() });

  private readonly onPush = (msg: ConsolePush): void => this.host.onPush(this.id, msg);
  private readonly onChange = (change: WingParamChange): void => this.host.onChange(this.id, change);
  /** The side's own subscription was dead for a while, then renewed. */
  private readonly onGap = (): void => this.pushesMayBeLost();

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
      this.subscription?.off("renewal-gap", this.onGap);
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
          this.subscription.on("renewal-gap", this.onGap);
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
    this.forgetReads();
    this.host.rulesChanged();
  }

  /**
   * What was read from the console no longer stands, nor does a read under way: all of /io/in
   * protected and no FX writable until read again. The caller builds the rules again.
   */
  forgetReads(): void {
    this.resolveGeneration += 1;
    this.insertGeneration += 1;
    this.pushedMeanwhile = null;
    this.clearInsertsDue();
    // The backoff earned until now says nothing about what comes next.
    this.cancelRetries();
    this.sources.clear();
    this.inserts = new Map();
  }

  /**
   * Pushes of this console may have been lost (its subscription dead for a while, or not there yet;
   * the console silent, then back; a scene loaded): an FX may have been moved, or a safe strip
   * re-patched, unheard. What was read is forgotten first (closed until known), then read again.
   */
  pushesMayBeLost(): void {
    // Off (or not set up), nothing uses what was read: turned on, all of it is read again.
    if (!this.host.configured() || !this.host.enabled()) {
      return;
    }
    this.forgetReads();
    this.host.rulesChanged();
    void this.resolveSources();
    void this.resolveInserts();
  }

  /** The console was silent or came back: it may have forgotten the side's own subscription, sent again before what was read is. */
  linkInDoubt(): void {
    this.subscription?.renew();
    this.pushesMayBeLost();
  }

  /** Builds this console's rules and policies from its own input patches and inserted FX. */
  rebuild(s: SideRuleSettings): void {
    const opts = { protectGlobal: s.protectGlobal, mode: s.safesMode, scope: s.safesScope };
    const lookup = (kind: "ch" | "aux", index: number) => this.sources.get(`${kind}:${index}`);
    const inserts = (kind: InsertKind, index: number) =>
      insertNodes({ kind, index }).flatMap((node) => {
        const slot = this.inserts.get(insertKey(kind, index, node));
        return slot === undefined ? [] : [slot];
      });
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
   * Reads which FX slot each insert of those strips (insertStrips) holds, from the console: the state
   * cache only while there is none (console A), an insert the console emptied without a push still
   * being in it. A strip that cannot be read keeps no FX writable rather than guessing, and is asked
   * for again (backing off): the bridge is given its client before that one is connected.
   */
  async resolveInserts(): Promise<void> {
    this.clearInsertsDue();
    const generation = ++this.insertGeneration;
    const wanted = this.inUse() ? this.host.insertStrips() : [];
    const resolved = new Map<string, number>();
    const pushed = new InsertPushes();
    this.pushedMeanwhile = pushed;
    let known = 0;
    for (const strip of wanted) {
      const slots = await this.readInserts(strip);
      if (generation !== this.insertGeneration) {
        return;
      }
      if (slots) {
        known += 1;
        for (const [key, slot] of slots) {
          resolved.set(key, slot);
        }
      }
    }
    this.pushedMeanwhile = null;
    // An answer from before a push heard meanwhile gives nothing that push took away.
    this.setInserts(pushed.keptOf(resolved));
    if (!pushed.empty) {
      this.readInsertsSoon();
    }
    if (known < wanted.length && this.current && this.host.enabled()) {
      this.insertsRetry.schedule();
    } else {
      this.insertsRetry.reset();
    }
  }

  /** Unchanged, nothing is built again: that would hold the tablets' writes until the node map is walked again. */
  private setInserts(inserts: ReadonlyMap<string, number>): void {
    if (!isDeepStrictEqual(this.inserts, inserts)) {
      this.inserts = inserts;
      this.host.rulesChanged();
    }
  }

  /**
   * An insert of any strip of this console changed. An FX moved to another strip, followed or not, is
   * gone from the one it was in, which the console may not say: the right to it leaves with this push
   * already, whether or not the console then answers. What it gives comes only from reading all those
   * followed again, once for the many a scene recall changes. A read under way goes on: given up at
   * every push, a steady stream of them would let none ever finish.
   */
  insertChanged(push: InsertPush): void {
    if (!this.inUse() || !this.host.enabled() || this.host.insertStrips().length === 0) {
      return;
    }
    this.setInserts(new InsertPushes(push).keptOf(this.inserts));
    if (this.pushedMeanwhile) {
      this.pushedMeanwhile.note(push);
    } else {
      this.readInsertsSoon();
    }
  }

  private readInsertsSoon(): void {
    this.insertsDue ??= this.timers.timeout(() => void this.resolveInserts(), INSERTS_SETTLE_MS);
  }

  private clearInsertsDue(): void {
    this.timers.clear(this.insertsDue);
    this.insertsDue = null;
  }

  /** The FX slot in each insert of a strip that holds one, or undefined when one of its inserts cannot be read. */
  private async readInserts(strip: InsertStrip): Promise<[key: string, slot: number][] | undefined> {
    const { kind, index } = strip;
    const slots: [string, number][] = [];
    for (const node of insertNodes(strip)) {
      const value = await this.readLeaf(`/${kind}/${index}/${node}/ins`);
      if (value === undefined) {
        return undefined;
      }
      const slot = insertedSlot(value);
      if (slot !== null) {
        slots.push([insertKey(kind, index, node), slot]);
      }
    }
    return slots;
  }

  /** A leaf as the console has it (without one, as the state cache does); undefined when it does not answer. */
  private async readLeaf(path: string): Promise<number | string | undefined> {
    if (!this.current) {
      return this.options.cache?.get(path)?.value;
    }
    try {
      const result = await this.current.get(path);
      return result.kind === "leaf" ? result.value : undefined;
    } catch {
      return undefined;
    }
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
      this.sourcesRetry.schedule();
    } else {
      this.sourcesRetry.reset();
    }
  }

  /**
   * A link to this console just opened: patches it did not give earlier may come now. The inserts are
   * read again even when known: the link may have dropped with the network, too briefly for the
   * heartbeat to see, and a change made meanwhile gone unheard.
   */
  linkOpened(): void {
    if (!this.safeRules.sourcesReady) {
      this.sourcesRetry.clear();
      void this.resolveSources();
    }
    this.insertsRetry.clear();
    void this.resolveInserts();
  }

  /**
   * The retries given up (the bridge turned off, or closed): the backoff they earned goes too, so
   * turned back on they start again from the shortest delay.
   */
  cancelRetries(): void {
    this.sourcesRetry.reset();
    this.insertsRetry.reset();
  }

  /** A read still running (or a retry due) must not land, nor schedule another: the bridge is closing. */
  abandonReads(): void {
    this.resolveGeneration += 1;
    this.insertGeneration += 1;
    this.clearInsertsDue();
    this.cancelRetries();
  }

  /** The bridge closed: its meter fan-out stops, and no retry is left behind. */
  close(): void {
    this.meters.close();
    this.cancelRetries();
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
