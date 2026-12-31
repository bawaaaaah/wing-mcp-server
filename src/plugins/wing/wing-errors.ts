/**
 * Error hierarchy for the WING plugin. Every error thrown from the OSC/meter
 * control-plane code should be (or wrap into) one of these so the MCP tools
 * layer can catch a single base class and turn it into a tool-visible
 * `{isError: true, content: [...]}` result instead of a JSON-RPC error.
 */

import type { z } from "zod";
import { OSC_TIMEOUT } from "#shared/console-failure.js";
import type { MovingDevices, ToldAsk } from "#shared/change-asks.js";
import type { FieldProblem } from "#shared/field-problem.js";

/** An error's message, or the thrown value as text when it is not an Error. */
export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Compile-time exhaustiveness check for a `switch` default: a new member of the union fails the build there. A no-op at run time. */
export function exhaustive(_value: never): void {
  // The check is the parameter's type; nothing to do.
}

/** Refusals said one after the other: "a; b.", a sentence's own full stop kept on the last one only (never "a.; b."). */
export function joinRefusals(texts: readonly string[]): string {
  return texts.map((text, i) => (i < texts.length - 1 ? text.replace(/(?<!\.)\.$/, "") : text)).join("; ");
}

/** "path.to.field: message; ..." for each zod issue; an issue on the root is named `root`. */
export function formatZodIssues(issues: readonly z.core.$ZodIssue[], root: string): string {
  return joinRefusals(issues.map((issue) => `${issue.path.join(".") || root}: ${issue.message}`));
}

/** The first `max` reasons joined with "; ", then "; … N more" for the rest. */
export function shownReasons(reasons: readonly string[], max = 5): string {
  return reasons.slice(0, max).join("; ") + (reasons.length > max ? `; … ${reasons.length - max} more` : "");
}

export class WingError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = new.target.name;
  }

  /**
   * A machine-readable code the dashboard routes put in their error body (`code`), for a client to
   * act on; none by default. A plain property, as on a Node error: a subclass sets its own. Declared only, so an error without one has no such property (nor `code: undefined`
   * in its log line).
   */
  declare readonly code?: string;
}

/** The console is unreachable (connect failed, socket closed, no network path). */
export class WingUnavailableError extends WingError {}

/** A save refused because the plugin is stopping: every route answers it 503. */
export class WingPluginStoppingError extends WingUnavailableError {}

/** A request to the console did not receive a matching reply in time. */
export class WingTimeoutError extends WingError {}

/** A request sent to the console and not answered within the OSC client's own time. */
export class WingOscTimeoutError extends WingTimeoutError {
  override readonly code = OSC_TIMEOUT;
}

/** A request that waited too long in the client's queue and was dropped without ever being sent. */
export class WingQueueWaitTimeoutError extends WingTimeoutError {}

/** A value failed local validation (range, enum membership, type) before send. */
export class WingValueError extends WingError {}

/** A change to a named thing that does not exist: the dashboard routes answer it 404. */
export class WingNotFoundError extends WingValueError {}

export type { FieldProblem };

/** "field: message", as formatZodIssues spells an issue (a message naming its field already is kept). */
export function fieldProblemText(problem: FieldProblem): string {
  return problem.message.startsWith(`${problem.field}:`) ? problem.message : `${problem.field}: ${problem.message}`;
}

/** A zod issue as a FieldProblem: its path, or `root` for an issue on the root. */
export function zodIssueProblem(issue: z.core.$ZodIssue, root: string): FieldProblem {
  return { field: issue.path.join(".") || root, message: issue.message };
}

/**
 * Every setting a config change is refused for, at once (the dashboard shows them all, under their
 * fields): `problems`, and a message that lists them "field: message; field: message", as a ZodError's
 * issues are spelled (formatZodIssues).
 */
export class WingConfigValueError extends WingValueError {
  constructor(readonly problems: readonly [FieldProblem, ...FieldProblem[]]) {
    super(joinRefusals(problems.map(fieldProblemText)));
  }

  /** A schema's refusal as this error, `root` naming an issue on the root: every issue, in `problems` and in the message. */
  static fromIssues(issues: readonly z.core.$ZodIssue[], root: string): WingConfigValueError {
    const [first, ...rest] = issues.map((issue) => zodIssueProblem(issue, root));
    return new WingConfigValueError([first ?? { field: root, message: "invalid" }, ...rest]);
  }
}

/**
 * A request that cannot be read as what it asks for (a body that is not an object, a required field
 * missing), rather than a value refused: the dashboard routes answer it 400 where a WingValueError is
 * 422. A tool sees a value error like any other.
 */
export class WingRequestError extends WingValueError {}

/**
 * A change show mode refuses without `confirm: true`; `reasons` lists what it would do. The
 * dashboard routes answer it with 403 and the reasons.
 */
export class WingConfirmRequiredError extends WingValueError {
  /** Type-only (never emitted): keeps a WingShowModeGateError, of the same shape, from passing for one. */
  private declare readonly confirmable: true;

  #asks: RefusedAsks | undefined;

  /** `devices`: how many connected devices it cuts off, 0 included, where it cuts any off (what `confirmedDevices` answers); undefined: not a change that does. */
  constructor(
    message: string,
    readonly reasons: string[],
    readonly devices?: number,
  ) {
    super(message);
  }

  /** The same reasons for the server to recognise, which the client sends back with the operator's yes (confirmedAsks). Absent: no gate's refusal. */
  get told(): readonly ToldAsk[] | undefined {
    return this.#asks?.told;
  }

  /** The connected devices that go to the other console; absent when none does. */
  get moving(): MovingDevices | undefined {
    return this.#asks?.moving;
  }

  /** Whether show mode is what asks; false: a change confirmed for fewer devices than it now cuts off, show mode off. */
  get showMode(): boolean {
    return this.#asks?.showMode ?? true;
  }

  /** This refusal, saying what a yes to it covers: once, by the gates that made it (wing-show-mode.ts), its paths' classes knowing the words only. */
  asking(asks: RefusedAsks): this {
    this.#asks ??= asks;
    return this;
  }
}

/** What a refusal says of the change beside its words (WingConfirmRequiredError.asking). */
export interface RefusedAsks {
  readonly told: readonly ToldAsk[];
  readonly moving?: MovingDevices | undefined;
  /** Absent: on. */
  readonly showMode?: boolean;
}

/**
 * A change show mode refuses on a path that has no `confirm`: the whole-config route (PUT
 * /api/plugins/wing/config), which answers it 403 without `reasons`, and the other saves without a clearance (PATCH
 * has its own confirmable refusal, WingConfigPatchConfirmRequiredError: 403). The sibling of WingConfirmRequiredError,
 * never a subclass: a client that follows the 403 contract ("send it again with confirm: true")
 * would loop on a route where confirm does not exist.
 */
export abstract class WingShowModeGateError extends WingValueError {
  /** Type-only (never emitted): keeps a WingConfirmRequiredError, of the same shape, from passing for one. */
  private declare readonly unconfirmable: true;

  constructor(
    message: string,
    readonly reasons: string[],
  ) {
    super(message);
  }
}

/**
 * The console replied to a bulk-set with a non-OK ack status. Carries the
 * raw ack string (e.g. "NODE NOT FOUND", "VALUE ERROR") for diagnostics.
 */
export class WingProtocolError extends WingError {
  readonly ackStatus: string;

  constructor(ackStatus: string, message?: string) {
    super(message ?? `WING console returned ack status: ${ackStatus}`);
    this.ackStatus = ackStatus;
  }
}

/** The client's outbound request queue is full; the request was rejected without being sent. */
export class WingQueueOverflowError extends WingError {}

/** Its caller gave a request up while it still waited in the client's queue: it was not sent, nor will be. */
export class WingRequestDroppedError extends WingError {
  constructor() {
    super("WING OSC request given up before it was sent");
  }
}

/** Whether a request failed with nothing sent, this server's own queue being full or not moving on (or its caller waiting no longer): it says nothing of the console, and changed nothing there. */
export function neverSent(err: unknown): boolean {
  return err instanceof WingQueueOverflowError || err instanceof WingQueueWaitTimeoutError || err instanceof WingRequestDroppedError;
}

/**
 * The caller cancelled a long-running operation. Raised at the loop boundaries of the automation
 * tools (see long-running.ts) so a cancelled request actually stops driving the console, instead of
 * running to completion with nobody listening.
 */
export class WingCancelledError extends WingError {
  constructor(what: string) {
    super(`${what} was cancelled by the caller`);
  }
}

/**
 * A panic OFF in force that could not be saved (its write failed twice): sync is off, but the stored
 * settings still say on, so a restart would turn it back on, until a save succeeds (the plugin keeps
 * trying in the background). Not a value
 * error: the dashboard's sync route answers it with 500, the tools with this message.
 */
export class WingSyncOffNotSavedError extends WingError {
  constructor(reason: string) {
    super(
      `Sync is off, but the OFF could not be saved (${reason}): the saved settings still say on, so a restart would turn sync back on. ` +
        "The server keeps trying to save it; send the OFF again to try now (saving any other setting saves it too).",
    );
  }

  /** In PUT /sync/config's 500: the Sync tab says sync is off, not saved, rather than that it may still be on. */
  override readonly code = "sync_off_not_saved";
}
