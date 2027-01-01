import { isDeepStrictEqual } from "node:util";
import type { OscArgument } from "osc";
import { TimerSet } from "../../core/timer-set.js";
import { buildClientPolicy, buildGlobalPolicy, buildSafeRules, policyFromRules, type ClientPolicy, type InsertKind, type SafeRules, type StripSources } from "./wing-bridge-safes.js";
import { WingBridgeMeters } from "./wing-bridge-meters.js";
import { emptyBridgeSafes, type BridgeConsole, type BridgeProfile, type BridgeSafes } from "./wing-config.js";
import { errorMessage, neverSent } from "./wing-errors.js";
import type { WingMeterClient } from "./wing-meter-client.js";
import type { WingBranchResult, WingGetResult, WingParamChange, WingSubscriptionHandle } from "./wing-osc-client.js";
import type { WingStateCache } from "./wing-state-cache.js";

/** Backoff for reading a console's input patches or inserts again while some are unknown. */
const RETRY_MIN_MS = 1000;
const RETRY_MAX_MS = 30_000;
/** How long the inserts are left to settle once one changed, before they are read again. */
const INSERTS_SETTLE_MS = 50;
/** How long a loaded scene is given, from its last scene or insert push, before the inserts are read once more. */
const SCENE_SETTLE_MS = 1500;
/** The strips checked at a heartbeat beside those whose inserts hold an FX (sixteen FX, so as many strips at most). */
const OTHER_STRIPS_PER_CHECK = 8;
/** The strips just pushed that are read before the check a read of them all makes: an FX moved from one strip to another is a push of each. */
const PUSHED_BEFORE_CHECK = 2;
/** The strips left unanswered a read of several stops after: each keeps every other request of the server waiting until it times out. */
const SILENT_PER_READ = 2;
/**
 * How often the strips known to answer nothing are asked again (turnsOfSilent): each of them every SILENT_ROUND_MS, as
 * long as that is no more than one of them every SILENT_APART_MS, the time this server's queue is behind not counted. More
 * of them wait longer; the others' requests do not.
 */
const SILENT_ROUND_MS = 24_000;
const SILENT_APART_MS = 8000;
/** The reads in a row that find the same FX in the same two inserts before that is left to the heartbeats, and to what the console says next. */
const SAME_TWICE_READS = 3;
/** The checks in a row a strip leaves unanswered before what it was read as holding no longer stands. */
const SILENT_CHECKS = 2;
/**
 * How long after an unanswered check another one counts: a heartbeat (7 s), less what the first may have waited for
 * a silent strip being asked again. Two closer than that are the same moment of trouble.
 */
const SILENT_CHECKS_APART_MS = 5000;
/**
 * A console slower than this to answer is given a rest as long as its answer took, before the next insert
 * is asked for: the requests of others, one at a time with these, find the queue free. At most REST_MAX_MS, and
 * REST_PER_READ_MS in one read of several strips, the one that goes on with it after a check included: past it, a
 * slow console with many strips would never be done with. None in the read of them all while nothing is known, no FX
 * being writable until it ends.
 */
const REST_FROM_MS = 50;
const REST_MAX_MS = 1000;
const REST_PER_READ_MS = 2000;
/** At most how long a check waits after the read it was due during (as long as that read took). */
const CHECK_PAUSE_MAX_MS = 5000;
/**
 * How long a check waits for this server's own queue, while an FX is given. The request of an insert that gives one,
 * not sent after that (or refused at once, the queue full): the rest of that check goes ahead of the queue, for those
 * inserts alone, so sixteen requests at most, each letting two of the others' through (one when the console answers within REST_FROM_MS). A read under way that is not
 * this check's: it asks for no more.
 */
const CHECK_WAITS_MS = 1000;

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
  /**
   * `onSent`: called as the request is sent, once those before it are done; `ahead`: sent before those waiting;
   * `signal`: aborted before it is sent, it never is.
   */
  get(path: string, opts?: { onSent?: () => void; ahead?: boolean; signal?: AbortSignal }): Promise<WingGetResult | WingBranchResult>;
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

/** A strip's name in what is kept by strip. */
function stripKey({ kind, index }: InsertStrip): string {
  return `${kind}:${index}`;
}

function insertKeys(strip: InsertStrip): string[] {
  return insertNodes(strip).map((node) => insertKey(strip.kind, strip.index, node));
}

/** The FX slots those inserts give. One read in two of them was moved between the two reads, or its move missed: neither gives it. */
function slotsGiven(known: ReadonlyMap<string, number | null>): ReadonlyMap<string, number> {
  const inserted = [...known].flatMap(([key, slot]): [string, number][] => (slot === null ? [] : [[key, slot]]));
  return new Map(inserted.filter(([key, slot]) => inserted.every(([other, its]) => other === key || its !== slot)));
}

/**
 * What a read of strips is for: all of them once something changed (or nothing is known); those that hold an FX, and a few
 * others, at a heartbeat; or `between` two of these, those without an answer yet and those a check did not come to.
 */
type InsertRead = "all" | "check" | "between";

/** What a strip answered: the inserts it told of. */
interface InsertAnswer {
  slots: readonly (readonly [key: string, slot: number | null])[];
  /** `complete`: all it was asked for, which may be one of its two inserts (NOT_ASKED). `not asked`: neither was. */
  outcome: "complete" | "silent" | "not sent" | "not asked";
}

/**
 * How a strip is asked for. `urgent`: by a check, an FX being given there. `hurried`: it is such a strip, or comes
 * before one or the next check, so it waits CHECK_WAITS_MS at most for the queue.
 */
interface AskedFor {
  urgent: boolean;
  hurried: boolean;
}

/** A backoff after a read: none while there is nothing `some` to ask again, from its start when that is worth asking `soon`, later when it was just `asked`. */
function nextRetry(retry: Backoff | null, { some, soon, asked }: { some: boolean; soon: boolean; asked: boolean }): Backoff | null {
  if (!some || soon || !retry) {
    return some ? new Backoff() : null;
  }
  if (asked) {
    retry.asked();
  }
  return retry;
}

/** The request was never sent, this server's own queue being full: it says nothing of the console. */
const NOT_SENT = Symbol("not sent");
/** It gives no FX, and the queue leaves room for those that do alone. */
const NOT_ASKED = Symbol("not asked");

/** An insert as the console pushed it: which one, and what it now holds. */
export interface InsertPush {
  kind: InsertKind;
  index: number;
  node: InsertNode;
  value: number | string;
}

/** What the console said of its inserts (a push, an answer), the last of each insert and of each FX slot: what it takes away from inserts read before. */
class InsertNews {
  /** What each insert told of holds. */
  private readonly slotOf = new Map<string, number | null>();
  /** The insert each FX slot told of is in. */
  private readonly insertOf = new Map<number, string>();

  constructor(...news: (readonly [key: string, slot: number | null])[]) {
    for (const [key, slot] of news) {
      this.note(key, slot);
    }
  }

  /** Whether that insert was told of. */
  has(key: string): boolean {
    return this.slotOf.has(key);
  }

  note(key: string, slot: number | null): void {
    this.slotOf.set(key, slot);
    if (slot !== null) {
      this.insertOf.set(slot, key);
    }
  }

  /** The inserts among those nothing here contradicts: none is added, only a read gives one. */
  keptOf<Slot extends number | null>(inserts: ReadonlyMap<string, Slot>): ReadonlyMap<string, Slot> {
    return new Map([...inserts].filter(([key, slot]) => (!this.slotOf.has(key) || this.slotOf.get(key) === slot) && (slot === null || (this.insertOf.get(slot) ?? key) === key)));
  }
}

/** A read of inserts under way. */
class InsertReading {
  /** The insert pushes heard since it began, which its answers may predate. */
  readonly pushed = new InsertNews();
  /** They are to be read again after it: one changed since it began, or readInsertsAnew. */
  again = false;
  /**
   * Aborted once a check has been due for CHECK_WAITS_MS, or once given up: its request not sent yet is not, and no other
   * follows but a check's own. One of a check for a strip that gives an FX is still sent, its answer ignored once given up.
   */
  readonly giveWay = new AbortController();
  /** A check whose request waited too long for the queue, or found it full: the rest goes ahead (CHECK_WAITS_MS). */
  hindered = false;
  /** How long its requests waited for the queue in all. */
  queuedMs = 0;
  /** The strip a read between two others is at was sent a request, and is to be sent another. */
  halfRead = false;

  /**
   * `checks`: it makes a check. `rightsAlone`: a check that asks for no insert known to give nothing, other strips waiting
   * to be read for the first time, or the queue having it still go on at the next heartbeat. `byStrip`: it stops after the
   * strip under way once a check is due.
   */
  constructor(
    readonly checks: boolean,
    public rightsAlone: boolean,
    readonly byStrip: boolean,
  ) {}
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
    const { delay } = this;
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

/** When to ask again what gave no answer: a second after the last time, then later and later. It has no timer: a read under way then only makes it late. */
class Backoff {
  private delay = RETRY_MIN_MS;
  private since = performance.now();

  /** How many turns are owed since the last time, to the nearest (0: none due yet), when it waits `atMost`. */
  turns(atMost: number): number {
    return this.dueInMs(atMost) > 0 ? 0 : Math.round((performance.now() - this.since) / Math.min(this.delay, atMost));
  }

  dueInMs(atMost: number): number {
    return Math.max(0, this.since + Math.min(this.delay, atMost) - performance.now());
  }

  /** `ms` of the time since do not count. */
  putBack(ms: number): void {
    this.since = Math.min(this.since + ms, performance.now());
  }

  /** Asked again. */
  asked(): void {
    this.since = performance.now();
    this.delay = Math.min(this.delay * 2, RETRY_MAX_MS);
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
  /** The FX slot each insert followed gives, by its key (insertKey): what the rules are built from. */
  private inserts: ReadonlyMap<string, number> = new Map();
  /** What each insert followed was last read as holding (null: no FX); one not known is not there. */
  private knownInserts: ReadonlyMap<string, number | null> = new Map();
  /** The inserts are read again shortly (insertChanged). */
  private insertsDue: NodeJS.Timeout | null = null;
  /** The inserts are read once more when the scene loaded has settled (sceneLoaded). */
  private sceneSettling: NodeJS.Timeout | null = null;
  /** When the last scene was announced, or an insert pushed since before it had settled, the bridge on or off (performance.now()). */
  private sceneAt = -Infinity;
  /** The read of inserts under way, if any. */
  private reading: InsertReading | null = null;
  /** A check was due while a read was under way: it follows that read. */
  private checkDue = false;
  /** That check, after a pause. */
  private checkSoon: NodeJS.Timeout | null = null;
  /** The reads in a row each strip (stripKey) left unanswered, and when the last of them began: none for one that answered its last. */
  private readonly unanswered = new Map<string, { count: number; at: number }>();
  /** The strips (stripKey) this console told of, in an answer or a push, since its OSC client connected: one silent since may well answer again. */
  private readonly everAnswered = new Set<string>();
  /** The strips (stripKey) whose last read had no answer, whatever a push said since: an answer to all it was asked for takes one out, or what was read being forgotten. */
  private readonly mute = new Set<string>();
  /** The strips (stripKey) whose insert a push just changed: asked for before the others. */
  private readonly justPushed = new Set<string>();
  /** When each strip (stripKey) was last asked for (performance.now()): whatever the read, the longest ago comes first. */
  private readonly askedAt = new Map<string, number>();
  /** The strips (stripKey) a read stopped before: read again shortly, known or not. */
  private readonly putOff = new Set<string>();
  /** The inserts (insertKey) last read as holding the FX of another one, and in how many reads in a row the same. */
  private twice: { keys: readonly string[]; reads: number } = { keys: [], reads: 0 };
  /** When the next insert may be asked for (performance.now()): see REST_FROM_MS. */
  private restUntil = 0;
  /** What the read under way may still rest (REST_PER_READ_MS). */
  private restLeftMs = 0;
  /** What the next read between two others may rest: what the read it goes on with had left, when that one gave way to a check. */
  private nextRestMs = REST_PER_READ_MS;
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
  /** When the strips to read again (isUnread) are, while there are some. */
  private unreadRetry: Backoff | null = null;
  /** When the silent ones (isLeftToRetry) are asked again, while there are some. */
  private silentRetry: Backoff | null = null;
  /** The next of those two. */
  private betweenSoon: NodeJS.Timeout | null = null;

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
      this.readOnceSceneSettled();
    }
  }

  /**
   * The client changed (gone, or another console behind it): what was read from the previous one
   * must not land now, nor its retry fire, and its patches and FX slots say nothing about the new one
   * (all of /io/in protected, no FX writable, until they are read from it).
   */
  private forgetConsoleState(): void {
    this.attachedAt = Date.now();
    this.forgetSilences();
    this.forgetReads();
    this.host.rulesChanged();
  }

  /** Another OSC client, or another console: who was silent, and who was not, says nothing about it. */
  private forgetSilences(): void {
    this.unanswered.clear();
    this.mute.clear();
    this.everAnswered.clear();
    this.askedAt.clear();
  }

  /**
   * What was read from the console no longer stands, nor does a read under way: all of /io/in
   * protected and no FX writable until read again. The caller builds the rules again.
   */
  private forgetReads(): void {
    this.resolveGeneration += 1;
    this.abandonInserts();
    // The backoff earned until now says nothing about what comes next.
    this.cancelRetries();
    // A strip that answers as a rule is read with the others at once, whatever reply it last lost.
    for (const name of this.everAnswered) {
      this.unanswered.delete(name);
      this.mute.delete(name);
    }
    this.sources.clear();
    this.inserts = new Map();
    this.knownInserts = new Map();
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
    const settling = this.sceneSettling !== null;
    this.forgetReads();
    this.host.rulesChanged();
    void this.resolveSources();
    void this.resolveInserts();
    if (settling) {
      // The scene loaded before is no more settled for that.
      this.readOnceSettled();
    }
  }

  /**
   * A scene was loaded: pushesMayBeLost. The console may announce it before it has applied it, and then
   * answers with the inserts of the one before: they are read once more SCENE_SETTLE_MS after the last
   * scene or insert push, what was read meanwhile standing until then.
   */
  sceneLoaded(): void {
    this.sceneAt = performance.now();
    this.pushesMayBeLost();
    if (this.host.configured() && this.host.enabled()) {
      this.readOnceSettled();
    }
  }

  /**
   * The bridge was turned on: nothing followed the console meanwhile, what was read is forgotten (the caller
   * has it read again). A scene announced just before may not be applied yet: read once more then, as ever.
   */
  turnedOn(): void {
    this.forgetReads();
    this.readOnceSceneSettled();
  }

  /** A scene announced just before, on a client since replaced or while the bridge was off, may not be applied yet. */
  private readOnceSceneSettled(): void {
    if (performance.now() - this.sceneAt < SCENE_SETTLE_MS) {
      this.readOnceSettled();
    }
  }

  private readOnceSettled(): void {
    this.clearSceneSettling();
    this.sceneSettling = this.timers.timeout(() => {
      this.sceneSettling = null;
      void this.resolveInserts();
    }, SCENE_SETTLE_MS);
  }

  private clearSceneSettling(): void {
    this.timers.clear(this.sceneSettling);
    this.sceneSettling = null;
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

  /** The strips whose inserts are followed on this console. */
  private followedStrips(): InsertStrip[] {
    return this.inUse() ? this.host.insertStrips() : [];
  }

  /**
   * Reads which FX slot each insert of those strips (insertStrips) holds, from the console: the state
   * cache only while there is none (console A), an insert the console emptied without a push still
   * being in it. A strip that cannot be read keeps no FX writable rather than guessing, and is asked
   * for again (backing off): the bridge is given its client before that one is connected. One silent
   * (isLeftToRetry) is asked for at its turn alone (turnsOfSilent): it would hold back the others, and every other request
   * of the server, for as long as it takes to time out. Those just pushed come first, then those known to hold an FX, the longest
   * unread first (a right gone leaves with their answer), then the others that answered before (the ones a read
   * stopped before ahead), then the silent whose turn it is, the rest last: two silent among them would stop the read before what follows. One just
   * pushed whose last read had no answer comes after those that hold an FX, or its pushes in a row would keep
   * them from ever being read; and after the others too in a read that makes the check due. That one begins with the
   * strips that give an FX when more than PUSHED_BEFORE_CHECK were just pushed: each waits for the queue. The silent come
   * right after them in it: the next heartbeat may cut the others, at each of these reads while pushes go on.
   */
  async resolveInserts(): Promise<void> {
    // First: left set once it has fired, it would have every push, check and retry after it wait for a read that never comes.
    this.clearInsertsDue();
    // Off, nothing uses them: turned on, all of them are read.
    if (!this.host.enabled()) {
      return;
    }
    const strips = [...this.followedStrips().filter((strip) => !this.isLeftToRetry(strip)), ...this.turnsOfSilent()];
    // Each of their requests may wait CHECK_WAITS_MS for the queue: many would hold the check back.
    const manyPushed = strips.filter((strip) => this.isPushedFirst(strip)).length > PUSHED_BEFORE_CHECK;
    const rank = (strip: InsertStrip): number => {
      const name = stripKey(strip);
      if (this.checkDue && manyPushed && this.givesFx(strip)) {
        return -1;
      }
      if (this.isPushedFirst(strip)) {
        return 0;
      }
      if (this.holdsFx(strip)) {
        return 1;
      }
      if (this.justPushed.has(name)) {
        return this.checkDue ? 7 : 2;
      }
      if (this.isLeftToRetry(strip)) {
        return this.checkDue ? 3 : 6;
      }
      if (!this.isHeard(strip)) {
        return 8;
      }
      return this.putOff.has(name) ? 4 : 5;
    };
    // Something changed: read now, whatever rest the last answer called for.
    this.restUntil = 0;
    // What those just pushed give, then those heard before, waits for no other.
    const givenAt = new Set([1, 6].map((from) => strips.filter((strip) => rank(strip) < from).length));
    await this.readInsertsOf(
      this.byAge(strips).sort((a, b) => rank(a) - rank(b)),
      "all",
      givenAt,
    );
  }

  /** Left its last reads unanswered: SILENT_CHECKS of them when it answered before, one otherwise. */
  private isSilent(strip: InsertStrip): boolean {
    const name = stripKey(strip);
    return this.failuresOf(strip) >= (this.everAnswered.has(name) ? SILENT_CHECKS : 1);
  }

  /** Nothing known of it, and silent: asked for at its turn alone (turnsOfSilent). */
  private isLeftToRetry(strip: InsertStrip): boolean {
    return !this.isKnown(strip) && this.isSilent(strip);
  }

  /** A push just changed one of its inserts, and it answered its last read. */
  private isPushedFirst(strip: InsertStrip): boolean {
    const name = stripKey(strip);
    return this.justPushed.has(name) && !this.mute.has(name);
  }

  /** It answered before, this OSC client. */
  private isHeard(strip: InsertStrip): boolean {
    return this.isKnown(strip) || this.everAnswered.has(stripKey(strip));
  }

  private failuresOf(strip: InsertStrip): number {
    return this.unanswered.get(stripKey(strip))?.count ?? 0;
  }

  /**
   * The silent strips whose turn it is, the one asked the longest ago first: one each time their wait is over, two when a
   * read under way made that late. However many reads each left unanswered, and whether it ever answered: a round of them
   * all is the most one that answers again, or at last, waits for.
   */
  private turnsOfSilent(): InsertStrip[] {
    const silent = this.byAge(this.followedStrips().filter((strip) => this.isLeftToRetry(strip)));
    const turns = this.silentRetry?.turns(this.silentWaitMs(silent.length)) ?? 0;
    return silent.slice(0, Math.min(turns, SILENT_PER_READ));
  }

  /** At most how long until the next of so many silent strips is asked for. */
  private silentWaitMs(silent: number): number {
    return Math.max(SILENT_ROUND_MS / silent, SILENT_APART_MS);
  }

  /** To read again, no silence held against it: its insert not known, a read having stopped before it, or the same FX read in it and in another, unless it stays so. */
  private isUnread(strip: InsertStrip): boolean {
    const twice = this.twice.reads < SAME_TWICE_READS && insertKeys(strip).some((key) => this.twice.keys.includes(key));
    return !this.isLeftToRetry(strip) && (!this.isKnown(strip) || this.putOff.has(stripKey(strip)) || twice);
  }

  /**
   * Between two reads of them all, or two checks: the strips to read again and the silent, once due, those not known first
   * (they give nothing until read, what is known of the others stands); then those the read just done did not come to
   * (`left`, when a check is to follow it). The time before that check is theirs: those to read again are then due whatever
   * their wait, or checks that follow one another would leave them none. A read under way, or about to be, has them wait for
   * its end; a check due, for no more than the strip under way.
   */
  private async readBetween(left?: readonly InsertStrip[]): Promise<void> {
    this.clearBetweenSoon();
    if (this.reading || this.insertsDue || !this.host.enabled()) {
      return;
    }
    const unread = left || this.unreadRetry?.dueInMs(RETRY_MAX_MS) === 0 ? this.followedStrips().filter((strip) => this.isUnread(strip)) : [];
    const due = this.byAge(unread.concat(this.turnsOfSilent())).sort((a, b) => Number(this.isKnown(a)) - Number(this.isKnown(b)));
    const named = new Set(due.map(stripKey));
    const strips = due.concat((left ?? []).filter((strip) => !named.has(stripKey(strip))));
    if (strips.length > 0) {
      await this.readInsertsOf(strips, "between");
    } else {
      this.readBetweenSoon();
    }
  }

  /** readBetween, once something is due. */
  private readBetweenSoon(): void {
    this.clearBetweenSoon();
    if (!this.current || !this.host.enabled()) {
      return;
    }
    // None left of either since the last read (unlisted, pushed): nothing to wake up for, over and over.
    const strips = this.followedStrips();
    const silent = strips.filter((strip) => this.isLeftToRetry(strip)).length;
    const unread = strips.some((strip) => this.isUnread(strip)) ? this.unreadRetry : null;
    const dueIn = Math.min(unread?.dueInMs(RETRY_MAX_MS) ?? Infinity, (silent > 0 ? this.silentRetry : null)?.dueInMs(this.silentWaitMs(silent)) ?? Infinity);
    if (dueIn < Infinity) {
      this.betweenSoon = this.timers.timeout(() => void this.readBetween(), dueIn);
    }
  }

  private clearBetweenSoon(): void {
    this.timers.clear(this.betweenSoon);
    this.betweenSoon = null;
  }

  /** Some of the followed strips were not asked for yet: those just added to a profile, say. */
  private someUnread(): boolean {
    return this.followedStrips().some((strip) => !this.isKnown(strip) && this.failuresOf(strip) === 0);
  }

  private isKnown(strip: InsertStrip): boolean {
    return insertKeys(strip).every((key) => this.knownInserts.has(key));
  }

  private holdsFx(strip: InsertStrip): boolean {
    return insertKeys(strip).some((key) => typeof this.knownInserts.get(key) === "number");
  }

  /** One of its inserts gives an FX: a right is in force. */
  private givesFx(strip: InsertStrip): boolean {
    return insertKeys(strip).some((key) => this.inserts.has(key));
  }

  /** The strips, those never asked for then those asked for the longest ago first. */
  private byAge(strips: readonly InsertStrip[]): InsertStrip[] {
    const ageOf = (strip: InsertStrip): number => this.askedAt.get(stripKey(strip)) ?? -1;
    return [...strips].sort((a, b) => ageOf(a) - ageOf(b));
  }

  /**
   * The console answered a heartbeat: what the followed strips hold is read again, nothing forgotten
   * first. A lost push, or a subscription the console forgot, shows nowhere else: an FX moved unheard
   * would stay writable. The strips that hold an FX are all read, so that a right gone leaves at this
   * check; a few of the others known with them, those read the longest ago. One request at a time, and
   * one check at a time: one due during another read has it give way within CHECK_WAITS_MS and follows at once,
   * or after a pause as long as that read when it was done by then; one due during a check always
   * follows after that pause; one due just before a read of them all is made by it. A strip not known is
   * not read here: it gives nothing that could be taken away, and would keep the queue until it times
   * out at every heartbeat (readBetween asks for it, later and later).
   */
  checkInserts(): void {
    this.clearCheckSoon();
    if (!this.current || !this.host.enabled()) {
      return;
    }
    if (this.reading || this.insertsDue) {
      this.checkDue = true;
      if (this.reading && this.inserts.size > 0) {
        const { reading } = this;
        const giveWay = (): void => reading.giveWay.abort();
        // Cut in the middle at each check, a strip of a slow console would never be known.
        this.timers.timeout(() => (reading.halfRead ? this.timers.timeout(giveWay, CHECK_WAITS_MS) : giveWay()), CHECK_WAITS_MS);
      }
      if (this.reading?.checks && this.reading.queuedMs >= CHECK_WAITS_MS) {
        // Not done a heartbeat later, for many short waits in the queue: half as many are left. Ahead of the queue, on a
        // console all but overwhelmed, the checks would have everyone else wait ever longer.
        this.reading.rightsAlone = true;
      }
      return;
    }
    const strips = this.byAge(this.followedStrips());
    const others = strips.filter((strip) => !this.holdsFx(strip) && this.isKnown(strip));
    // While some were never asked for, the read it interrupts reads those: what they hold is not known at all.
    const checked = [...strips.filter((strip) => this.holdsFx(strip)), ...others.slice(0, this.someUnread() ? 0 : OTHER_STRIPS_PER_CHECK)];
    if (checked.length > 0) {
      void this.readInsertsOf(checked, "check");
    }
  }

  /**
   * Reads the inserts of `strips`, a read under way given up. What an answer takes away leaves with it, what
   * they give comes at the end; what those just pushed give, or those heard before, once they are read, and a
   * silent one that answers again, at once. It stops after SILENT_PER_READ strips that did not answer, those silent before
   * aside (unless an insert changed meanwhile): those left by a check are read at the next one, the others a second later. Those
   * a check left as the next one was due are read before that one, as long as it waits. A read of them all makes the check due
   * before it, unless it stops with some that give an FX left: the check is then still due. `givenAt`: how many strips
   * read have what was read so far given.
   */
  private async readInsertsOf(strips: readonly InsertStrip[], why: InsertRead, givenAt: ReadonlySet<number> = new Set()): Promise<void> {
    this.reading?.giveWay.abort();
    const startedAt = performance.now();
    // A check due before a read of them all is made by it, or pushes in a row would leave none.
    const checks = why === "check" || (why === "all" && this.checkDue);
    // A check comes first, a right gone leaving with it, and so do the inserts that just changed.
    const byStrip = why === "between";
    const reading = new InsertReading(checks, checks && this.someUnread(), byStrip);
    const { pushed } = reading;
    this.reading = reading;
    this.checkDue = false;
    if (checks) {
      // The one to come after a pause is this one.
      this.clearCheckSoon();
    }
    this.restLeftMs = why === "between" ? this.nextRestMs : why === "all" && this.knownInserts.size === 0 ? 0 : REST_PER_READ_MS;
    let read = new Map(this.knownInserts);
    // What this read's own answers told: the same FX in two of them is in neither, where one read before just moved.
    const told = new InsertNews();
    let silent = 0;
    let queueFull = false;
    // A strip was just held silent, or one that was answered again: worth asking for the others silent now, not at the backoff's end.
    let turned = false;
    // Whether some of those of each backoff were asked for.
    let askedUnread = false;
    let askedSilent = false;
    const left: InsertStrip[] = [];
    for (const [i, strip] of strips.entries()) {
      if (byStrip && (this.checkDue || reading.again)) {
        left.push(...strips.slice(i));
        break;
      }
      // A right gone leaves with a check, whatever the server has piled up, and whatever else is due.
      const urgent = checks && this.givesFx(strip);
      const wasSilent = this.isLeftToRetry(strip);
      // Those that give an FX are read by then. Left again, one that answers again would never be asked for while pushes go on.
      const itsTurn = checks && wasSilent;
      if (!urgent && !itsTurn && (queueFull || reading.giveWay.signal.aborted)) {
        left.push(strip);
        continue;
      }
      this.justPushed.delete(stripKey(strip));
      askedSilent ||= wasSilent;
      askedUnread ||= why === "between" && this.isUnread(strip);
      const hurried = itsTurn || (checks && strips.slice(i).some((its) => this.givesFx(its)));
      const answer = await this.readInserts(strip, reading, { urgent, hurried });
      if (this.reading !== reading) {
        return;
      }
      if (answer.outcome === "not asked") {
        // A push just took what it gave: it is read again after this one.
        continue;
      }
      if (answer.outcome !== "not sent") {
        // Else it stays the first of the next read, or one cut each time at that very moment would never have its turn.
        this.askedAt.set(stripKey(strip), performance.now());
      }
      const news = new InsertNews(...answer.slots);
      const inserts = new Map(news.keptOf(this.inserts));
      // Given up before its end, this read leaves nothing of what it took away for the next one to start from.
      this.knownInserts = news.keptOf(this.knownInserts);
      const kept = news.keptOf(read);
      read = new Map([...read].filter(([key]) => kept.has(key) || told.has(key)));
      for (const [key, slot] of answer.slots) {
        told.note(key, slot);
      }
      const known = this.isKnown(strip) || this.givesFx(strip);
      // A right in force is lost to the checks alone. One that gives none is asked for by those reads between them too.
      const counts = checks || (why === "between" && !this.givesFx(strip));
      // It answers again, whichever read asked: what it holds is given at once.
      const back = answer.outcome === "complete" && this.mute.delete(stripKey(strip));
      if (answer.outcome === "complete") {
        this.unanswered.delete(stripKey(strip));
        this.everAnswered.add(stripKey(strip));
      } else if (answer.outcome === "not sent" && !known && answer.slots.length > 0) {
        // Cut in the middle, it did answer: asked for again soon, not at a silent one's turn.
        this.unanswered.delete(stripKey(strip));
        this.everAnswered.add(stripKey(strip));
      } else if (answer.outcome === "silent") {
        this.mute.add(stripKey(strip));
        this.noteSilent(strip, known, counts, startedAt);
      }
      const stands = this.stands(strip, known, answer, counts);
      turned ||= back || (known && !stands);
      if (stands) {
        // What it did not tell of keeps its value.
        for (const [key, slot] of answer.slots) {
          read.set(key, slot);
        }
      } else {
        for (const key of insertKeys(strip)) {
          read.delete(key);
          inserts.delete(key);
        }
        this.knownInserts = new Map([...this.knownInserts].filter(([key]) => !insertKeys(strip).includes(key)));
        if (known) {
          // Held silent just now, it is the first of the silent to be asked again: many gone for long would keep it waiting.
          this.askedAt.delete(stripKey(strip));
        }
      }
      this.setInserts(inserts);
      if (answer.outcome === "not sent") {
        // The rest would fare no better, but those sent ahead: what was known of them stands until they are read again.
        queueFull ||= !reading.giveWay.signal.aborted;
        left.push(strip);
        continue;
      }
      this.putOff.delete(stripKey(strip));
      silent += answer.outcome === "silent" && (!wasSilent || reading.again) ? 1 : 0;
      // One is enough when an insert changed meanwhile: it is read next. Not for a check, or pushes in a row would leave none.
      if (silent >= (checks || !reading.again ? SILENT_PER_READ : 1) && this.current) {
        left.push(...(why === "check" ? [] : strips.slice(i + 1)));
        break;
      }
      if (back || givenAt.has(i + 1)) {
        this.giveInserts(pushed.keptOf(read));
      }
    }
    this.reading = null;
    // Those a check did not come to are not to read again, but for a right in force: known, they would take the turns of those that are not.
    for (const strip of left.filter((its) => why === "all" || (checks && this.givesFx(its)))) {
      this.putOff.add(stripKey(strip));
    }
    const unasked = left.some((strip) => this.isUnread(strip) && !this.unanswered.has(stripKey(strip)));
    if (why !== "check") {
      this.nextRestMs = unasked && (reading.giveWay.signal.aborted || this.checkDue) ? this.restLeftMs : REST_PER_READ_MS;
    }
    // Two silent ones ended it before the end of them (a check of its own leaves those to the next one).
    const unmade = checks && !queueFull && left.some((strip) => this.givesFx(strip));
    this.checkDue ||= unmade;
    // An answer from before a push heard meanwhile gives nothing that push took away.
    const given = this.giveInserts(pushed.keptOf(read));
    const twice = [...this.knownInserts].flatMap(([key, slot]) => (slot === null || given.has(key) ? [] : [key])).sort();
    // Found the same again only by a read that did ask for them.
    this.twice = { keys: twice, reads: isDeepStrictEqual(twice, this.twice.keys) ? this.twice.reads + (twice.every((key) => told.has(key)) ? 1 : 0) : 1 };
    if (reading.again) {
      this.readInsertsSoon();
    }
    // The more this server's queue is behind, the fewer turns: each has everyone wait a second more.
    this.silentRetry?.putBack(reading.hindered ? performance.now() - startedAt : reading.queuedMs);
    const followed = this.followedStrips();
    this.unreadRetry = nextRetry(this.unreadRetry, { some: followed.some((strip) => this.isUnread(strip)), soon: queueFull ? why !== "between" : unasked, asked: askedUnread });
    this.silentRetry = nextRetry(this.silentRetry, { some: followed.some((strip) => this.isLeftToRetry(strip)), soon: turned, asked: askedSilent });
    if (this.checkDue) {
      // Right away when another read gave way to it, or it was not made; else after a pause, or a slow console would be read without end.
      const atOnce = checks ? unmade : why !== "all" || left.length > 0;
      this.checkSoon = this.timers.timeout(() => this.checkInserts(), atOnce ? 0 : Math.min(performance.now() - startedAt, CHECK_PAUSE_MAX_MS));
      // A check due at once comes first, but for a strip just inserted into whose answer was lost: once, it is silent the next time.
      const lost = followed.some((strip) => this.isUnread(strip) && !this.isKnown(strip) && this.failuresOf(strip) > 0);
      if (why !== "between" && !queueFull && (!atOnce || lost)) {
        // Or, each check lasting as long, neither an FX moved in unheard nor one just inserted, its answer lost, would be seen.
        await this.readBetween(left);
        return;
      }
    }
    this.readBetweenSoon();
  }

  /** What the inserts followed hold, as read: their rights are in force. */
  private giveInserts(read: ReadonlyMap<string, number | null>): ReadonlyMap<string, number> {
    const followed = new Set(this.followedStrips().flatMap(insertKeys));
    this.knownInserts = new Map([...read].filter(([key]) => followed.has(key)));
    const given = slotsGiven(this.knownInserts);
    this.setInserts(given);
    return given;
  }

  /**
   * `strip` did not answer. What is known of it is held against it in a check alone (`counts`), SILENT_CHECKS_APART_MS apart: the
   * other reads come in bursts, at the very moments replies are lost.
   */
  private noteSilent(strip: InsertStrip, known: boolean, counts: boolean, startedAt: number): void {
    const last = this.unanswered.get(stripKey(strip));
    if (!known || (counts && (!last || startedAt - last.at >= SILENT_CHECKS_APART_MS))) {
      this.unanswered.set(stripKey(strip), { count: (last?.count ?? 0) + 1, at: startedAt });
    }
  }

  /**
   * Whether what `strip` was read as holding (`known`) still stands beside its answer. One reply lost is no
   * reason to take a right away: silent, it stands until SILENT_CHECKS checks in a row had no answer. An FX
   * moved is seen by an answer, not by a silence.
   */
  private stands(strip: InsertStrip, known: boolean, { outcome }: InsertAnswer, counts: boolean): boolean {
    return outcome === "complete" || (known && (outcome === "not sent" || !counts || this.failuresOf(strip) < SILENT_CHECKS));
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
    if (performance.now() - this.sceneAt < SCENE_SETTLE_MS) {
      this.sceneAt = performance.now();
    }
    if (!this.inUse() || !this.host.enabled() || this.host.insertStrips().length === 0) {
      return;
    }
    const name = stripKey(push);
    if (this.host.insertStrips().some((strip) => stripKey(strip) === name)) {
      this.everAnswered.add(name);
      this.justPushed.add(name);
    }
    const key = insertKey(push.kind, push.index, push.node);
    const slot = insertedSlot(push.value);
    const news = new InsertNews([key, slot]);
    this.knownInserts = news.keptOf(this.knownInserts);
    this.setInserts(news.keptOf(this.inserts));
    if (!this.givesFx(push)) {
      // The console speaks of that strip: whatever it left unanswered before, it is asked for now, not at a silent one's turn.
      // Not while it gives an FX: a push of one insert says nothing of the other's, which only an answer does.
      this.unanswered.delete(name);
    }
    if (this.sceneSettling) {
      this.readOnceSettled();
    }
    if (this.reading) {
      this.reading.pushed.note(key, slot);
      this.reading.again = true;
    } else {
      this.readInsertsSoon();
    }
  }

  private readInsertsSoon(): void {
    this.insertsDue ??= this.timers.timeout(() => void this.resolveInserts(), INSERTS_SETTLE_MS);
  }

  private clearCheckSoon(): void {
    this.timers.clear(this.checkSoon);
    this.checkSoon = null;
  }

  private clearInsertsDue(): void {
    this.timers.clear(this.insertsDue);
    this.insertsDue = null;
  }

  /**
   * The FX slot in each insert of a strip (null: none), up to the first that cannot be read, or until the read is
   * given up. `urgent`: for a check, and an FX is given there. The queue hindering it, its insert that gives one is
   * asked for ahead of the others' requests, and the other insert is not; nor is one known to give
   * nothing in a check short of time (rightsAlone): with both, strips never read would have little of it left.
   */
  private async readInserts({ kind, index }: InsertStrip, reading: InsertReading, { urgent, hurried }: AskedFor): Promise<InsertAnswer> {
    const slots: [string, number | null][] = [];
    reading.halfRead = false;
    const last = insertKeys({ kind, index }).at(-1);
    for (const node of insertNodes({ kind, index })) {
      const key = insertKey(kind, index, node);
      const ask = async (): Promise<number | string | undefined | typeof NOT_SENT | typeof NOT_ASKED> => {
        if (urgent && !this.inserts.has(key) && (reading.hindered || (reading.rightsAlone && this.knownInserts.has(key)))) {
          return NOT_ASKED;
        }
        await this.rest();
        const onSent = (): void => {
          reading.halfRead = reading.byStrip && key !== last;
        };
        return this.reading === reading ? this.askInsert(`${key}/ins`, reading, { urgent, hurried, onSent }) : NOT_SENT;
      };
      let value = await ask();
      if (value === NOT_SENT && urgent && !reading.hindered && this.reading === reading) {
        reading.hindered = true;
        value = await ask();
      }
      if (value === NOT_ASKED) {
        continue;
      }
      if (value === NOT_SENT || value === undefined) {
        return { slots, outcome: value === NOT_SENT ? "not sent" : "silent" };
      }
      slots.push([key, insertedSlot(value)]);
    }
    return { slots, outcome: slots.length > 0 ? "complete" : "not asked" };
  }

  /** Asks for an insert: see CHECK_WAITS_MS for how long it may wait to be sent. */
  private async askInsert(path: string, reading: InsertReading, { urgent, hurried, onSent }: AskedFor & { onSent: () => void }): Promise<number | string | undefined | typeof NOT_SENT> {
    const waited = new AbortController();
    const timer = hurried && !(urgent && reading.hindered) ? this.timers.timeout(() => waited.abort(), CHECK_WAITS_MS) : null;
    const askedAt = performance.now();
    // From when it was sent: what it waited behind others in the queue is not the console's slowness, nor is one never sent.
    let sentAt: number | null = null;
    const sent = (): void => {
      sentAt = performance.now();
      onSent();
    };
    const value = await this.readLeaf(path, { ahead: urgent && reading.hindered, signal: hurried ? waited.signal : reading.giveWay.signal, onSent: sent });
    this.timers.clear(timer);
    reading.queuedMs += (sentAt ?? performance.now()) - askedAt;
    if (this.reading === reading && sentAt !== null) {
      this.restAfter(performance.now() - sentAt, reading);
    }
    return value;
  }

  /**
   * Ahead of the queue, the rest is half as long again and never cut short: a second of the others' requests is sent
   * in it, so two are answered between two of a check's, which are few.
   */
  private restAfter(tookMs: number, { hindered }: InsertReading): void {
    const rest = tookMs < REST_FROM_MS ? 0 : hindered ? 1.5 * tookMs : Math.min(tookMs, REST_MAX_MS, this.restLeftMs);
    this.restLeftMs -= rest;
    this.restUntil = rest > 0 ? performance.now() + rest : 0;
  }

  /** Leaves the queue to others for a while, after an answer that took long (REST_FROM_MS). */
  private async rest(): Promise<void> {
    const left = this.restUntil - performance.now();
    if (left > 0) {
      await new Promise<void>((resolve) => this.timers.timeout(resolve, left));
    }
  }

  /** A leaf as the console has it (without one, as the state cache does); undefined when it does not answer. */
  private async readLeaf(path: string, opts: { onSent: () => void; ahead: boolean; signal: AbortSignal }): Promise<number | string | undefined | typeof NOT_SENT> {
    if (!this.current) {
      return this.options.cache?.get(path)?.value;
    }
    try {
      const result = await this.current.get(path, opts);
      return result.kind === "leaf" ? result.value : undefined;
    } catch (err) {
      return neverSent(err) ? NOT_SENT : undefined;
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

  /** The OSC client attached connected: what it could not read before is read now, no strip known as answering or not. */
  clientConnected(): void {
    this.forgetSilences();
    this.linkOpened();
  }

  /**
   * A link to this console just opened: patches it did not give earlier may come now. The inserts are
   * read again even when known: the link may have dropped with the network, too briefly for the
   * heartbeat to see, and a change made meanwhile gone unheard. Never for a mere tablet joining a link
   * already open, nor are the silent strips forgotten for one `resumed`, which was not lost: they would all be
   * asked for again each time, everyone else's requests behind them for a minute. The strips that answered before stay
   * known as such (they are read through the OSC client, not this link), or they would wait behind the silent ones.
   */
  linkOpened(resumed = false): void {
    if (!this.safeRules.sourcesReady) {
      this.sourcesRetry.clear();
      void this.resolveSources();
    }
    if (!resumed) {
      // Not those of a strip that gives an FX: only its answer says it still does.
      const giving = new Set(this.followedStrips().filter((strip) => this.givesFx(strip)).map(stripKey));
      for (const name of this.unanswered.keys()) {
        if (!giving.has(name)) {
          this.unanswered.delete(name);
        }
      }
      this.unreadRetry = null;
      this.silentRetry = null;
    }
    this.readInsertsAnew();
  }

  /**
   * Has the inserts of the followed strips read, the settings or a link having changed. A read under way goes on, and
   * they are read again after it: given up each time, changes in a row would have a slow console's first strips read
   * alone, a right gone from the others never seen.
   */
  readInsertsAnew(): void {
    if (this.reading) {
      this.reading.again = true;
    } else {
      void this.resolveInserts();
    }
  }

  /**
   * The retries given up (the bridge turned off, or closed): the backoff they earned goes too, so
   * turned back on they start again from the shortest delay.
   */
  private cancelRetries(): void {
    this.sourcesRetry.reset();
    this.unreadRetry = null;
    this.silentRetry = null;
    this.clearBetweenSoon();
  }

  /**
   * The bridge was turned off: nothing uses the inserts any more, so a read of them under way stops, and
   * none is left due. Turned back on, all of them are read again.
   */
  turnedOff(): void {
    this.unanswered.clear();
    this.mute.clear();
    this.abandonInserts();
    this.cancelRetries();
  }

  private abandonInserts(): void {
    this.reading?.giveWay.abort();
    this.reading = null;
    this.checkDue = false;
    this.putOff.clear();
    this.justPushed.clear();
    this.twice = { keys: [], reads: 0 };
    this.clearCheckSoon();
    this.clearInsertsDue();
    this.clearSceneSettling();
  }

  /** A read still running (or a retry due) must not land, nor schedule another: the bridge is closing. */
  abandonReads(): void {
    this.resolveGeneration += 1;
    this.abandonInserts();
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
