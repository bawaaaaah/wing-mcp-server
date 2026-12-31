import type { ConsoleFailure } from "#shared/console-failure.js";
import { TimerSet } from "../../core/timer-set.js";
import { consoleFailureOf } from "./wing-error-status.js";
import { errorMessage } from "./wing-errors.js";
import { HeartbeatFailures } from "./wing-heartbeat.js";
import type { SyncPeerState } from "./wing-sync.js";

/** What the link uses of console B's OSC client (WingOscClient is one). */
export interface PeerLinkClient {
  connect(): Promise<void>;
  close(): Promise<void>;
  get(path: string): Promise<unknown>;
}

/** What the link tells the sync engine (WingSyncEngine is one): which client it has for B, and how B is doing. */
export interface PeerLinkSync<C> {
  attach(side: "B", client: C | null, opts?: { subscribe?: boolean }): void;
  setPeerState(state: SyncPeerState, error?: string, failure?: ConsoleFailure | null): void;
  noteHeartbeat(side: "B", ok: boolean, error?: string, failure?: ConsoleFailure | null): void;
}

/** What the link tells the bridge (WingBridge is one): the client it reads console B through. */
export interface PeerLinkBridge<C> {
  attachPeerClient(client: C | null): void;
  /** Console B stopped answering, or answers again: pushes of it may have been lost. */
  peerLinkInDoubt(): void;
  /** Console B answered a heartbeat, as it did the one before. */
  peerLinkAnswered(): void;
}

/** From one unanswered read to the next while console B has yet to answer sync (askUntilAnswered). */
const FIRST_ANSWER_RETRY_MS = 1000;

export interface PeerConsoleLinkOptions<C> {
  sync: PeerLinkSync<C>;
  bridge: PeerLinkBridge<C>;
  /** The cheap read that keeps B's last-activity time meaningful while its subscription is idle. */
  heartbeatPath: string;
  heartbeatIntervalMs: number;
  /** See askUntilAnswered (1 s). */
  firstAnswerRetryMs?: number;
}

/**
 * Console B's OSC client, shared by sync and the bridge: open while sync is on or the bridge routes
 * a device to B (the console takes one OSC subscriber, so the two must not each open their own),
 * reopened only when its endpoint (`key`) changes, with its heartbeat. Sync is attached to it only
 * while sync is on.
 */
export class PeerConsoleLink<C extends PeerLinkClient> implements AsyncDisposable {
  private current: C | null = null;
  /** "host:port" `client` was made for, to reconnect only when that changes. */
  private key = "";
  /** Counts the disconnects: a follow() waiting for one goes no further when another came meanwhile. */
  private disconnects = 0;
  private heartbeat: NodeJS.Timeout | null = null;
  /** The link's timers (the heartbeat), all cleared with the client (disconnect). */
  private readonly timers = new TimerSet();
  /** The second of askUntilAnswered's reads, while it waits. */
  private firstAnswerRetry: NodeJS.Timeout | null = null;
  /**
   * The sync engine's attachment to `client` (sync on), null while only the bridge uses it. Another one
   * each time sync is attached: a read sent before then is not the new attachment's.
   */
  private attachment: symbol | null = null;
  /** The client's last heartbeat went unanswered. */
  private silent = false;
  private readonly failures = new HeartbeatFailures();
  /** Why `client` failed to connect, null when it did. */
  private connectError: { message: string; failure: ConsoleFailure | null } | null = null;

  constructor(private readonly options: PeerConsoleLinkOptions<C>) {}

  /** Console B's client, or null while neither sync nor the bridge needs it. */
  get client(): C | null {
    return this.current;
  }

  /** The heartbeat's interval, while the client is open. */
  get heartbeatTimer(): NodeJS.Timeout | null {
    return this.heartbeat;
  }

  /** Whether the sync engine is attached to the client. */
  get syncIsAttached(): boolean {
    return this.attachment !== null;
  }

  /**
   * Makes the client the one for `wanted` (its key; empty: none wanted): when that changed, the
   * previous one is closed and, when `create` is given, a new one is opened, connected (a failure is
   * kept for the sync status), handed to the bridge and given its heartbeat. False when nothing
   * else is to be done: the link was just closed (nothing wanted any more, sync is then disabled), or a
   * later follow() or disconnect() took over while this one waited (its client, if any, is closed).
   * `syncOn`: sync is on, so its peer state says it is connecting meanwhile.
   */
  async follow(wanted: string, create: (() => C) | null, syncOn: boolean): Promise<boolean> {
    if (wanted === this.key) {
      return true;
    }
    const closed = this.disconnect();
    const mine = this.disconnects;
    // Said before the wait, for a follow() of another endpoint meanwhile to see that this one is on its way.
    this.key = create ? wanted : "";
    await closed;
    if (this.disconnects !== mine) {
      return false;
    }
    if (!create) {
      this.options.sync.setPeerState("disabled");
      return false;
    }
    const created = create();
    this.current = created;
    if (syncOn) {
      this.options.sync.setPeerState("connecting");
    }
    let connectError: typeof this.connectError = null;
    try {
      await created.connect();
    } catch (err) {
      console.error("[wing-plugin] failed to connect the console B (sync peer) client:", err);
      connectError = { message: errorMessage(err), failure: consoleFailureOf(err) };
    }
    if (this.current !== created) {
      // Let go of while it connected. Closed again: the socket it has just opened was not there to
      // close then.
      await this.closeClient(created);
      return false;
    }
    this.connectError = connectError;
    this.options.bridge.attachPeerClient(created);
    this.startHeartbeat(created);
    return true;
  }

  /** Sync attached to the client when `attach` (and there is one), let go of it otherwise. */
  settleSync(attach: boolean): void {
    const peer = this.current;
    if (attach && peer && !this.syncIsAttached) {
      this.attachSync(peer);
    } else if (!attach && this.syncIsAttached) {
      this.detachSync();
    } else if (!attach) {
      this.options.sync.setPeerState("disabled");
    }
  }

  private attachSync(peer: C): void {
    this.attachment = Symbol("sync attachment");
    if (this.connectError === null) {
      this.options.sync.setPeerState("connected");
    } else {
      this.options.sync.setPeerState("error", this.connectError.message, this.connectError.failure);
    }
    this.options.sync.attach("B", peer, { subscribe: true });
    this.askUntilAnswered(peer);
  }

  /**
   * Asks console B at once when sync starts to watch it, and again shortly after a miss: the regular
   * heartbeat alone took two intervals (some 14 s of "Connecting…") to find a wrong address silent, and one
   * to find B there. The heartbeat then goes on as usual.
   */
  private askUntilAnswered(peer: C): void {
    this.readHeartbeat(peer, () => {
      this.timers.clear(this.firstAnswerRetry);
      this.firstAnswerRetry = this.timers.timeout(() => this.readHeartbeat(peer), this.options.firstAnswerRetryMs ?? FIRST_ANSWER_RETRY_MS);
    });
  }

  /** Sync turned off while the bridge still uses console B: the client (and its heartbeat) stays, sync lets go of it. */
  detachSync(): void {
    this.timers.clear(this.firstAnswerRetry);
    this.firstAnswerRetry = null;
    this.options.sync.attach("B", null);
    this.attachment = null;
    this.options.sync.setPeerState("disabled");
  }

  /**
   * Console B's heartbeat, for as long as its client is open (sync on, or the bridge routing a device
   * to B). The subscription only pushes on a change, so an idle B would look silent: the same cheap
   * read as console A's keeps its last-activity time meaningful, in the sync status and in the
   * bridge's (BridgeConsoleStatus.oscReachable). Sync hears it only in the attachment it was sent in: a
   * read still in flight when sync lets go of B (detachSync) or B's client is replaced (disconnect)
   * answers for a peer sync no longer watches, and must not count for the next one, nor for the same
   * B watched again (sync off, then on). The bridge hears of B going silent and answering again, sync
   * on or off.
   */
  private startHeartbeat(peer: C): void {
    this.heartbeat = this.timers.interval(() => this.readHeartbeat(peer), this.options.heartbeatIntervalMs);
  }

  /** One heartbeat of `peer` (see startHeartbeat); `missed`: called when sync counted it as a miss. */
  private readHeartbeat(peer: C, missed?: () => void): void {
    const { attachment } = this;
    const forSync = (): boolean => attachment !== null && this.attachment === attachment;
    peer.get(this.options.heartbeatPath).then(
      () => {
        if (this.current === peer) {
          this.failures.reset();
        }
        this.noteAnswered(peer, true);
        if (forSync()) {
          this.options.sync.noteHeartbeat("B", true);
        }
      },
      // A full queue (sync's requests and the bridge's own reads), or one waited in too long, says what this server asks piles up, not
      // that B is silent: nothing for the bridge to forget, as with console A's, unless none is sent for long. Sync counts it as a miss
      // all the same: B is not keeping up with what sync sends it.
      (err: unknown) => {
        if (this.current === peer && this.failures.isMiss(err)) {
          this.noteAnswered(peer, false);
        }
        if (forSync()) {
          this.options.sync.noteHeartbeat("B", false, errorMessage(err), consoleFailureOf(err));
          missed?.();
        }
      },
    );
  }

  /** In doubt once when `peer` goes silent, once when it is back; a read that outlived its client says nothing. */
  private noteAnswered(peer: C, answered: boolean): void {
    if (this.current !== peer) {
      return;
    }
    if (this.silent === !answered) {
      if (answered) {
        this.options.bridge.peerLinkAnswered();
      }
      return;
    }
    this.silent = !answered;
    this.options.bridge.peerLinkInDoubt();
  }

  /** Closes the client: sync and the bridge let go of it first, and its heartbeat stops. */
  async disconnect(): Promise<void> {
    this.disconnects += 1;
    // Every timer of the link goes with its client (the heartbeat is the one it arms today).
    this.timers.clearAll();
    this.heartbeat = null;
    this.firstAnswerRetry = null;
    this.options.sync.attach("B", null);
    this.options.bridge.attachPeerClient(null);
    this.attachment = null;
    this.connectError = null;
    this.silent = false;
    this.failures.reset();
    this.key = "";
    const peer = this.current;
    this.current = null;
    if (peer) {
      await this.closeClient(peer);
    }
  }

  /** disconnect(), for a link held by `await using`. */
  async [Symbol.asyncDispose](): Promise<void> {
    await this.disconnect();
  }

  private async closeClient(peer: C): Promise<void> {
    try {
      await peer.close();
    } catch (err) {
      console.error("[wing-plugin] error closing the sync peer client:", err);
    }
  }
}
