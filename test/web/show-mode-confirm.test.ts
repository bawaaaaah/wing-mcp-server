import { bridgeRoutingChangesNeedingConfirm as routingReasons, olderRecord } from "../plugins/wing/gate-reasons.js";
import { expect } from "chai";
import type { ToldAsk } from "../../shared/change-asks.js";
import { ApiError, errorReasons } from "../../web/src/api/api-error.js";
import { WingConfigSchema, type WingConfig } from "../../src/plugins/wing/wing-config.js";
import { CONFIG_GATES, lastActiveRoutingFor, parseRoutingView } from "../../src/plugins/wing/wing-show-mode.js";
import { confirmation, sendWithShowModeConfirm, showModeQuestion, showModeReasonsOf, showModeReasonsShown as shownAsRendered, showModeToldOf, type ShowModeRefusal } from "../../web/src/pages/show-mode-confirm.js";

/** An arrow's non-breaking spaces read as plain ones ("the arrows stay with…" checks them). */
const plain = (text: string): string => text.replaceAll("\u00a0", " ");
const showModeReasonsShown = (reasons: readonly string[]): string[] => shownAsRendered(reasons).map(plain);

describe("show mode's question (Bridge and Sync tabs): a change refused with 403", () => {
  /** Show mode's refusal, as the fake server throws it. */
  class Refused extends Error {
    constructor(readonly reasons: string[]) {
      super("show mode");
    }
  }

  /**
   * Sends one change against a fake server that throws `answers` in turn (then saves), the operator
   * answering `yes` in turn. How it ended, what was sent (each send's `confirm`), asked and reset.
   */
  async function run(opts: { confirmed: boolean; answers: Error[]; yes: boolean[] }) {
    const sent: boolean[] = [];
    const questions: ShowModeRefusal[] = [];
    let resets = 0;
    const outcome = await sendWithShowModeConfirm({
      confirmed: opts.confirmed,
      send: async (confirmed) => {
        sent.push(confirmed);
        const answer = opts.answers.shift();
        if (answer) {
          throw answer;
        }
      },
      refusalOf: (err) => (err instanceof Refused ? err.reasons : null),
      reset: () => void resets++,
      ask: async (refusal) => {
        questions.push(refusal);
        return opts.yes.shift() ?? false;
      },
    });
    return { outcome, sent, questions, resets };
  }

  const MOVED = ["default console A -> B"];

  it("saved at once: sent with confirm: true only when the page asked first", async () => {
    expect(await run({ confirmed: true, answers: [], yes: [] })).to.deep.equal({ outcome: "saved", sent: [true], questions: [], resets: 0 });
    expect(await run({ confirmed: false, answers: [], yes: [] })).to.deep.equal({ outcome: "saved", sent: [false], questions: [], resets: 0 });
  });

  it("refused after confirm: true (the settings it depends on changed since): the server's reasons shown, sent again only once confirmed again", async () => {
    expect(await run({ confirmed: true, answers: [new Refused(MOVED)], yes: [true] })).to.deep.equal({
      outcome: "saved",
      sent: [true, true],
      questions: [{ reasons: MOVED, afterConfirm: true }],
      resets: 1,
    });
    // The operator says no: not sent again.
    expect(await run({ confirmed: true, answers: [new Refused(MOVED)], yes: [false] })).to.deep.equal({
      outcome: "declined",
      sent: [true],
      questions: [{ reasons: MOVED, afterConfirm: true }],
      resets: 1,
    });
  });

  it("sent without confirm: true (show mode looked off, or turned on since the page asked): the server's reasons shown, never sent again silently", async () => {
    expect(await run({ confirmed: false, answers: [new Refused(MOVED)], yes: [true] })).to.deep.equal({
      outcome: "saved",
      sent: [false, true],
      questions: [{ reasons: MOVED, afterConfirm: false }],
      resets: 1,
    });
    expect(await run({ confirmed: false, answers: [new Refused(MOVED)], yes: [false] })).to.deep.equal({
      outcome: "declined",
      sent: [false],
      questions: [{ reasons: MOVED, afterConfirm: false }],
      resets: 1,
    });
  });

  it("refused again after that confirmation: asked again, with the new reasons", async () => {
    const other = ['profile "Monitors" now matches other devices (console B)'];
    expect(await run({ confirmed: false, answers: [new Refused(MOVED), new Refused(other)], yes: [true, true] })).to.deep.equal({
      outcome: "saved",
      sent: [false, true, true],
      questions: [
        { reasons: MOVED, afterConfirm: false },
        { reasons: other, afterConfirm: true },
      ],
      resets: 2,
    });
  });

  it("each yes says what it was given for: the page's own question, then each refusal's", async () => {
    const refusal = (told: unknown, devices?: number) => Object.assign(new Refused(MOVED), { body: { told, devices } });
    const answers = [refusal([{ ask: "b", devices: 2 }], 2), refusal(undefined)];
    const sent: object[] = [];
    await sendWithShowModeConfirm({
      confirmed: true, devices: 1, told: [{ ask: "a" }],
      send: async (...how) => {
        sent.push(confirmation(...how));
        const answer = answers.shift();
        if (answer) {
          throw answer;
        }
      },
      refusalOf: (err) => (err instanceof Refused ? err.reasons : null), reset: () => undefined, ask: async () => true,
    });
    expect(sent).to.deep.equal([
      { confirm: true, confirmedDevices: 1, confirmedAsks: [{ ask: "a" }] },
      { confirm: true, confirmedDevices: 2, confirmedAsks: [{ ask: "b", devices: 2 }] },
      // An older server, which does not say: nothing made up.
      { confirm: true },
    ]);
    expect(confirmation(false, 1, [{ ask: "a" }]), "nobody asked yet").to.deep.equal({});
    expect(showModeToldOf(null)).to.equal(undefined);
  });

  // Review: "does more than when you confirmed it" over the very reasons just confirmed, a settings change included.
  describe("why it asks again", () => {
    const told = [{ ask: "a 1", devices: 1 }];
    const again = async (body: object, first: { reasons?: readonly string[]; devices?: number; told?: readonly ToldAsk[] } = {}) => {
      const answers = [Object.assign(new Refused(MOVED), { body })];
      const questions: ShowModeRefusal[] = [];
      await sendWithShowModeConfirm({
        confirmed: true, told, reasons: MOVED, devices: 1, ...first,
        send: async () => {
          const answer = answers.shift();
          if (answer) {
            throw answer;
          }
        },
        refusalOf: (err) => (err instanceof Refused ? err.reasons : null), reset: () => undefined, ask: async (refusal) => questions.push(refusal) > 0,
      });
      const [question] = questions;
      return question && showModeQuestion(question, "first").intro;
    };
    const MORE = "Show mode is on, and this change does more than when you confirmed it. What it does now:";
    const STATE = "Show mode asks again: the state this change starts from changed since you confirmed it. What it does now:";

    it("the settings it depends on changed while it waited: said so", async () => {
      expect(await again({ code: "changed_meanwhile", told })).to.equal("Show mode asks again: what this change depends on changed since you confirmed it.");
    });
    it("it does more: another reason, or more connected devices for the same ones", async () => {
      expect(await again({ code: "more_than_confirmed", told: [{ ask: "b" }] }, { reasons: ["another reason"] })).to.equal(MORE);
      expect(await again({ code: "more_than_confirmed", told, devices: 2 })).to.equal(MORE);
      expect(await again({ code: "more_than_confirmed", told: [{ ask: "a 1", devices: 2 }], devices: 1 })).to.equal(MORE);
      expect(await again({ code: "more_than_confirmed", told: [{ ask: "b" }] }, { reasons: [] }), "the page's own question had none").to.equal(MORE);
    });
    // Review: a thing told under another name since was not compared, though done to more devices.
    it("an older server, the same reasons under other names: more only where more devices are told in all, or of one", async () => {
      const first = { told: [{ ask: "a 1", devices: 1 }, { ask: "b 1", devices: 2 }] };
      expect(await again({ told: [{ ask: "a 2", devices: 2 }, { ask: "b 1", devices: 2 }] }, first)).to.equal(MORE);
      expect(await again({ told: [{ ask: "a 2", devices: 3 }] }, first)).to.equal(MORE);
      expect(await again({ told: [{ ask: "a 2", devices: 1 }, { ask: "b 2", devices: 1 }] }, first)).to.equal(STATE);
    });
    it("it does nothing that was not shown: the state it starts from changed", async () => {
      expect(await again({ code: "other_state", told: [{ ask: "a 2", devices: 1 }], devices: 1 })).to.equal(STATE);
      expect(await again({ told: [{ ask: "a 2", devices: 1 }], devices: 1 }), "an older server, which does not say").to.equal(STATE);
      expect(await again({ told: [{ ask: "a 2" }] }, { reasons: [...MOVED, "another reason"] }), "fewer reasons, an older server").to.equal(STATE);
    });
  });

  it("a profile pointed at other devices \"will match\" them: nothing is done yet", () => {
    expect(showModeReasonsShown(['profile "Drums" now matches other devices (console B)'])).to.deep.equal(['Profile "Drums" will match other devices (Console B)']);
  });

  for (const confirmed of [true, false]) {
    it(`another error on a send ${confirmed ? "with" : "without"} confirm: true: never sent again (never with confirm), nothing asked, not reset (the error stays on screen)`, async () => {
      expect(await run({ confirmed, answers: [new Error("boom")], yes: [true] })).to.deep.equal({
        outcome: "failed",
        sent: [confirmed],
        questions: [],
        resets: 0,
      });
    });
  }

  it("another error after a confirmation answered yes: not sent a third time", async () => {
    expect(await run({ confirmed: false, answers: [new Refused(MOVED), new Error("boom")], yes: [true, true] })).to.deep.equal({
      outcome: "failed",
      sent: [false, true],
      questions: [{ reasons: MOVED, afterConfirm: false }],
      resets: 1,
    });
  });
});

describe("show mode's question: only show mode's 403 is one (showModeReasonsOf, the tabs' refusalOf)", () => {
  /** The ApiError the client throws for a response `status` with `body` (client.ts: failure(status, …, errorReasons(body))). */
  const thrown = (status: number, body: unknown): ApiError => new ApiError("refused", status, errorReasons(body));

  it("a 403 with show mode's `reasons` list is a question with those reasons (an empty list too)", () => {
    const err = thrown(403, { error: "Show mode is on", reasons: ["default console A -> B", 7] });
    expect(err.reasons).to.deep.equal(["default console A -> B"]);
    expect(showModeReasonsOf(err)).to.deep.equal(["default console A -> B"]);
    expect(showModeReasonsOf(thrown(403, { error: "Show mode is on", reasons: [] }))).to.deep.equal([]);
  });

  it("a 403 without one (a token without the right, a proxy) is an error to show, not a question", () => {
    const err = thrown(403, { error: "Forbidden" });
    expect(err.reasons).to.equal(null);
    expect(showModeReasonsOf(err)).to.equal(null);
    expect(showModeReasonsOf(thrown(403, "<html>Forbidden</html>"))).to.equal(null);
    expect(showModeReasonsOf(thrown(403, { error: "Forbidden", reasons: "not a list" }))).to.equal(null);
    expect(showModeReasonsOf(new ApiError("Forbidden", 403))).to.equal(null);
  });

  it("any other status, or anything but an error from the client, is never a question", () => {
    expect(showModeReasonsOf(thrown(400, { error: "bad", reasons: ["x"] }))).to.equal(null);
    expect(showModeReasonsOf(new ApiError("server", 500, ["x"]))).to.equal(null);
    expect(showModeReasonsOf(new Error("boom"))).to.equal(null);
    expect(showModeReasonsOf(null)).to.equal(null);
    expect(showModeReasonsOf("403")).to.equal(null);
  });
});

// UI review: the question told a change not made yet as done ("Console A moved"), and did not say that
// the apps are cut off when every one of them is on console B.
// What the page rewords is worded by the server: these take the reasons the gates find, not copies of them.
describe("show mode's question, in the words of every tab (showModeQuestion)", () => {
  const refusal = (over: Partial<ShowModeRefusal> = {}): ShowModeRefusal => ({ reasons: ["default console A -> B"], afterConfirm: true, ...over });

  it("asked again with show mode off, says nothing of show mode, whatever the reason", () => {
    for (const why of ["more_than_confirmed", "changed_meanwhile", "other_state", undefined] as const) {
      const { title, intro } = showModeQuestion(refusal({ showMode: false, ...(why ? { why } : {}) }), "first");
      expect(`${title} ${intro}`, String(why)).to.match(/^Confirm again\? (?:This change|Confirm again: )/).and.not.match(/show mode/i);
    }
  });

  // Review: the second question said the count the page took at the click, beside the server's newer reasons.
  it("counts the devices as the server does now, not as the page did; an older server's 403 has the page's only", () => {
    expect(showModeQuestion(refusal({ moving: { A: 0, B: 3 } }), "first", { apps: 1 })).to.deep.equal({
      title: "Show mode asks for a new confirmation",
      intro: "Show mode is on, and this change does more than when you confirmed it. What it does now:",
      reasons: ["Default console:\u00a0A\u00a0→\u00a0B"],
      notes: ["3 connected apps affected; they reconnect and then see the other console."],
    });
    expect(showModeQuestion(refusal({ moving: { A: 0, B: 0 } }), "first", { apps: 1 }).notes).to.deep.equal(["No connected app changes console."]);
    // Those that change console are cut off too: counted once, unless others are.
    expect(showModeQuestion(refusal({ devices: 3, moving: { A: 0, B: 3 } }), "first").notes).to.deep.equal(["3 connected apps affected; they reconnect and then see the other console."]);
    expect(showModeQuestion(refusal({ devices: 4, moving: { A: 0, B: 3 } }), "first").notes).to.deep.equal(["4 connected apps will be cut off.", "3 of them change console: they reconnect and then see the other console."]);
    expect(showModeQuestion(refusal({ moving: { A: 0, B: 0 } }), "first").notes, "no move asked about: nothing to count").to.deep.equal([]);
    expect(showModeQuestion(refusal(), "first", { apps: 1 }).notes).to.deep.equal(["1 connected app affected; it reconnects and then sees the other console."]);
  });

  it("sent to the other console with their port or the bridge's interface moved: back only once pointed at the new one", () => {
    const port = "the native bridge's port changed (2222 -> 3222): its tablets are cut off";
    const at = "the bridge's interface changed (all -> 10.0.0.5): connected devices are cut off";
    const notes = (n: number, ...reasons: string[]) => showModeQuestion(refusal({ devices: n, moving: { A: 0, B: n }, reasons: ["default console A -> B", ...reasons] }), "first").notes;
    expect(notes(2, port)).to.deep.equal(["2 connected apps affected; they see the other console once reconnected. Those on a moved port reconnect only once pointed at the new one."]);
    expect(notes(1, at)).to.deep.equal(["1 connected app affected; it sees the other console once reconnected. Those on a moved address reconnect only once pointed at the new one."]);
    expect(notes(2, port, at).join()).to.include("Those on a moved port or address reconnect only");
  });

  it("sent to the other console, the port moved being one nobody is on: they reconnect as ever", () => {
    const port = "the OSC bridge's port changed (2223 -> 3223): apps set to the old one will no longer reach it";
    expect(showModeQuestion(refusal({ devices: 1, moving: { A: 0, B: 1 }, reasons: ["default console A -> B", port] }), "first").notes).to.deep.equal(["1 connected app affected; it reconnects and then sees the other console."]);
  });

  // Review: "they reconnect and then see the other console" of native apps no longer served.
  it("sent to the other console with what serves them turned off: back only once served again, a port or an address moved too or not", () => {
    const native = "native apps will no longer be served: 2 connected tablets will be disconnected";
    const oscApps = "the OSC bridge will be turned off: 1 connected OSC app will be disconnected";
    const port = "the OSC bridge's port changed (2223 -> 3223): its apps are cut off";
    const notes = (n: number, ...reasons: string[]) => showModeQuestion(refusal({ devices: n, moving: { A: 0, B: n }, reasons: ["default console A -> B", ...reasons] }), "first").notes.at(-1);
    expect(notes(2, native)).to.equal("2 connected apps affected; they see the other console once reconnected. Native apps reconnect only once they are served again.");
    expect(notes(1, oscApps)).to.equal("1 connected app affected; it sees the other console once reconnected. OSC apps reconnect only once they are served again.");
    expect(notes(3, native, oscApps)).to.include("Native and OSC apps reconnect only once they are served again.");
    expect(notes(3, "the bridge will be turned off: 3 connected tablets will be disconnected")).to.include("Native and OSC apps reconnect only once they are served again.");
    expect(notes(3, native, port)).to.include("Those on a moved port reconnect only once pointed at the new one, and native apps reconnect only once they are served again.");
  });

  // Review: "2 connected apps will be cut off.", "1 connected app affected", then "they then see the other console" of the one that stays on its own.
  it("fewer change console than are cut off: those alone see the other one", () => {
    const notes = (reason: string) => showModeQuestion(refusal({ devices: 2, moving: { A: 0, B: 1 }, reasons: ["default console A -> B", reason] }), "first").notes;
    expect(notes("native apps will no longer be served: 1 connected tablet will be disconnected")).to.deep.equal([
      "2 connected apps will be cut off.",
      "1 of them changes console: it sees the other console once reconnected. Native apps reconnect only once they are served again.",
    ]);
    expect(notes("the OSC bridge will be turned off: 1 connected OSC app will be disconnected")).to.deep.equal([
      "2 connected apps will be cut off.",
      "1 of them changes console: it sees the other console once reconnected. OSC apps reconnect only once they are served again.",
    ]);
  });

  // Review: console A's address and native apps turned off in one Save: "2 connected apps", six being cut off.
  it("a reason that counts some of those cut off does not stand for the count of them all", () => {
    const native = "native apps will no longer be served: 2 connected tablets will be disconnected";
    const host = "console A moved (10.0.0.1 -> 10.0.0.5) while devices are routed to it";
    expect(showModeQuestion(refusal({ devices: 6, reasons: [host, native] }), "first").notes).to.deep.equal(["6 connected apps will be cut off."]);
    expect(showModeQuestion(refusal({ devices: 2, reasons: [host, native] }), "first").notes).to.deep.equal([]);
  });

  it("who is cut off, unless a reason says it already; a first question in its page's words", () => {
    expect(showModeQuestion(refusal({ devices: 2, afterConfirm: false }), "first")).to.deep.include({ title: "Show mode asks for a confirmation", intro: "first", notes: ["2 connected apps will be cut off."] });
    const off = "native apps will no longer be served: 2 connected tablets will be disconnected";
    expect(showModeQuestion(refusal({ devices: 2, reasons: [off] }), "first").notes).to.deep.equal([]);
    // UI review: "connected devices are cut off", then "No connected device is cut off right now."
    expect(showModeQuestion(refusal({ devices: 0, reasons: ["console A moved (10.0.0.1 -> 10.0.0.5) while devices are routed to it"] }), "first").notes).to.deep.equal(["No app is connected there right now, so none is cut off."]);
    expect(showModeQuestion(refusal({ devices: 0, reasons: ["console A host changed"] }), "first").notes).to.deep.equal(["No connected app is cut off right now."]);
    expect(showModeQuestion(refusal({ devices: 0 }), "first", { note: "The bridge is off." }).notes).to.deep.equal(["The bridge is off."]);
    expect(showModeQuestion(refusal({ reasons: [] }), "first").intro).to.equal("Show mode is on, and this change does more than when you confirmed it: it needs a new confirmation.");
  });

  it("what the server told is sent back only when it is a list of what it tells", () => {
    const told = [{ ask: "a" }, { ask: "b", devices: 2 }];
    expect(showModeToldOf({ status: 403, body: { told } })).to.deep.equal(told);
    for (const wrong of ["a", [1], [{ ask: 1 }], [{ ask: "a", devices: "2" }], [null]]) {
      expect(showModeToldOf({ status: 403, body: { told: wrong } }), JSON.stringify(wrong)).to.equal(undefined);
    }
  });
});

describe("show mode's reasons as the question lists them (every tab)", () => {
  const config = (over: Record<string, unknown> = {}): WingConfig =>
    WingConfigSchema.parse({ host: "10.0.0.1", showMode: true, bridgeEnabled: true, bridgeNative: true, bridgeDiscovery: true, sync: { enabled: true, peerHost: "10.0.0.2" }, ...over });
  const profile = (id: string, name: string, on: "A" | "B" = "B") => ({ id, name, match: { ip: on === "A" ? "10.0.0.31" : "10.0.0.32" }, mode: "allow", console: on });
  /** What the page asks of `change` made to `saved`: the gate's own reasons, as it shows them. */
  const asked = (saved: WingConfig, change: Partial<WingConfig>, gate: "bridge-routing" | "sync" = "bridge-routing"): string[] => {
    const lastActive = parseRoutingView(saved.bridgeLastActiveRouting);
    const reasons = CONFIG_GATES.find(({ id }) => id === gate)!.reasons({ previous: saved, next: { ...saved, ...change } }, { bridgeRouting: () => ({ lastActive }) });
    return showModeReasonsShown(reasons.map(({ text }) => text));
  };

  it("in plain words (arrows, a capital, console names, no API instruction), each once", () => {
    expect(showModeReasonsShown(["console A OSC port changed (2223 -> 3223)", "console A OSC port changed (2223 -> 3223)", "default console A -> B, send it again with confirm: true"])).to.deep.equal([
      "Console A OSC port will change (2223 → 3223)",
      "Default console: A → B",
    ]);
  });

  it("an arrow stays with what it goes from and to; two long addresses part after it only", () => {
    expect(shownAsRendered(["default console A -> B", "console A host changed (10.0.0.1 -> 10.0.0.5)", "peer changed (192.168.100.10:2223 -> 192.168.100.11:2223)"])).to.deep.equal([
      "Default console:\u00a0A\u00a0→\u00a0B",
      "Console A host will change (10.0.0.1\u00a0→\u00a010.0.0.5)",
      "Console B will change (192.168.100.10:2223\u00a0→ 192.168.100.11:2223)",
    ]);
  });

  // UI review: "Peer will change (…)" under "Console B will move (…)", the same address twice in two names.
  it("Console B moved: its address once, the bridge's reason (who is cut off) kept", () => {
    const peer = "peer changed (10.0.0.2:2223 -> 10.0.0.3:2223)";
    const move = "console B moved (10.0.0.2 -> 10.0.0.3) while devices are routed to it";
    for (const reasons of [[peer, move], [move, peer]]) {
      expect(showModeReasonsShown(reasons)).to.deep.equal(["Console B will move (10.0.0.2 → 10.0.0.3): connected apps are cut off"]);
    }
  });

  it("as what will happen, not as done", () => {
    const base = config({ bridgeName: "FOH", bridgeDefaultConsole: "B", bridgeProfiles: [profile("lead", "Lead"), profile("odd", "moved (x) changed", "A")] });
    const [, odd] = base.bridgeProfiles;
    expect(asked(base, { host: "10.0.0.5" }, "sync")).to.deep.equal(["Console A host will change"]);
    expect(asked(base, { sync: { ...base.sync!, peerHost: "10.0.0.3" } }, "sync")).to.deep.equal(["Console B will change (10.0.0.2:2223 → 10.0.0.3:2223)"]);
    expect(asked(base, { sync: { ...base.sync!, peerHost: "10.0.0.3" } })).to.deep.equal([
      "Console B will move (10.0.0.2 → 10.0.0.3): connected apps are cut off",
    ]);
    expect(asked(base, { bridgeProfiles: [{ ...odd!, console: "B" }] })).to.deep.equal([
      'Profile "moved (x) changed" console: A → B',
      'Profile "Lead" will be removed: its devices go from Console B to another profile\'s or B',
    ]);
  });

  // Each of the bridge's own settings, in the words the server has for it now: a setting added there, or
  // said otherwise, fails here.
  const OWN: readonly [Partial<WingConfig>, string, string, string][] = [
    [{ bridgeOscPort: 3223 }, "OSC bridge's port", "2223 → 3223", "its connected apps are cut off"],
    [{ bridgeNativePort: 3222 }, "native bridge's port", "2222 → 3222", "its connected apps are cut off"],
    [{ bridgeBindAddress: "10.0.0.9" }, "bridge's interface", "all → 10.0.0.9", "connected apps are cut off"],
    [{ bridgeName: "Monitors" }, "bridge's name", "default → Monitors", "tablets find it under another name"],
    [{ bridgeAdvertiseHost: "10.0.0.7" }, "bridge's advertised address", "automatic → 10.0.0.7", "tablets find it at another address"],
    [{ bridgeSerialMode: "real" }, "bridge's serial number", "derived → real", "tablets find it with another one"],
  ];
  it("the bridge's own settings changed while it runs", () => {
    for (const [change, what, values, then] of OWN) {
      expect(asked(config(), change)).to.deep.equal([`The ${what} will change (${values}): ${then}`]);
    }
  });

  // UI review: "its apps are cut off" beside "No connected app is affected", the bridge being off.
  it("changed while it was off, then turned back on: left in the past; no app is cut off, the ones set to the old one are lost", () => {
    for (const [change, what, values, then] of OWN) {
      const ran = config();
      const off = { ...ran, ...change, bridgeEnabled: false };
      off.bridgeLastActiveRouting = lastActiveRoutingFor(ran, off);
      const lost = then.endsWith("cut off") ? "apps set to the old one will no longer reach it" : then;
      expect(asked(off, { bridgeEnabled: true })).to.deep.equal([`The ${what} changed (${values}) since it last ran: ${lost}`]);
    }
  });

  // Review of dc1689b: "Turned on (OSC bridge), and the settings…" had no subject.
  it("turned on, what it last ran with not being recorded (an older server's config): a sentence, saying what is", () => {
    const older = olderRecord(lastActiveRoutingFor(null, config()), "lastListeners");
    const off = { ...config({ bridgeOsc: false }), bridgeLastActiveRouting: older };
    expect(asked(off, { bridgeOsc: true })).to.deep.equal([
      "The OSC bridge is turned on, and the saved config does not say what settings it last ran with: apps set to other ones may no longer reach the bridge",
    ]);
  });

  it("console B's port changed alone: the ports said, not the same address twice", () => {
    const now = config({ bridgeDefaultConsole: "B" });
    const moved = { ...now, sync: { ...now.sync!, peerOscPort: 2224 } };
    expect(routingReasons(now, moved)).to.deep.equal(["console B moved (10.0.0.2:2223 -> 10.0.0.2:2224) while devices are routed to it"]);
    expect(asked(now, { sync: moved.sync })).to.deep.equal(["Console B will move (10.0.0.2:2223 → 10.0.0.2:2224): connected apps using OSC are cut off"]);
  });

  it("left in the past where it is: a part of the bridge, or the bridge, turned back on after console A moved", () => {
    const ran = config({ bridgeDefaultConsole: "B" });
    const off = { ...ran, bridgeNative: false, host: "10.0.0.5" };
    off.bridgeLastActiveRouting = lastActiveRoutingFor(ran, off);
    expect(asked(off, { bridgeNative: true })).to.deep.equal(["Console A moved (10.0.0.1 → 10.0.0.5) since the bridge last ran with its address (native bridge, discovery, turned back on)"]);
    const ranOnA = config();
    const allOff = { ...ranOnA, bridgeEnabled: false, host: "10.0.0.5" };
    allOff.bridgeLastActiveRouting = lastActiveRoutingFor(ranOnA, allOff);
    expect(asked(allOff, { bridgeEnabled: true })).to.deep.equal([
      "Bridge turned on with a routing other than the one it last ran with",
      "Console A moved (10.0.0.1 → 10.0.0.5)",
    ]);
  });

  // UI review: said for a console every app is on B of, not for one the apps are on.
  // UI review: "10.0.0.20 (iPad):" ended a phone's line, "A → B" began the next.
  it("a device's move stays with its name", () => {
    const [shown] = shownAsRendered(["connected now and moving: 10.0.0.20 (iPad): A -> B, 10.0.0.21: B -> A"]);
    expect(shown).to.equal("Connected now and moving: 10.0.0.20 (iPad):\u00a0A\u00a0→\u00a0B, 10.0.0.21:\u00a0B\u00a0→\u00a0A");
  });

  // UI review: "native app" in the first question, "tablet" then "device" in the one asked again.
  it("who is connected is a connected app, on OSC, a tablet or both", () => {
    expect(showModeReasonsShown(["the bridge will be turned off: 2 connected OSC apps and 1 connected tablet will be disconnected", "the bridge will be turned off: 1 connected tablet will be disconnected", "1 connected device more than when this was confirmed"])).to.deep.equal([
      "The bridge will be turned off: 3 connected apps will be disconnected",
      "The bridge will be turned off: 1 connected app will be disconnected",
      "1 connected app more than when this was confirmed",
    ]);
  });

  it("a console moving with devices on it: who is cut off", () => {
    for (const [change, said, who] of [
      [{ host: "10.0.0.5" }, "10.0.0.1 → 10.0.0.5", "apps"],
      [{ oscPort: 2224 }, "10.0.0.1:2223 → 10.0.0.1:2224", "apps using OSC"],
      [{ meterTcpPort: 2300 }, "10.0.0.1 native port 2222 → 2300", "apps using the native port"],
    ] as const) {
      expect(asked(config(), change)).to.deep.equal([`Console A will move (${said}): connected ${who} are cut off`]);
    }
    const ran = config();
    const off = { ...ran, bridgeNative: false, meterTcpPort: 2300 };
    off.bridgeLastActiveRouting = lastActiveRoutingFor(ran, off);
    expect(asked(off, { bridgeNative: true }), "turned back on: nobody is on it").to.deep.equal([
      "Console A moved (10.0.0.1 native port 2222 → 2300: native bridge turned back on at another port)",
    ]);
  });

  it("console A's host changed with every app on console B: they are cut off, said; its discovery port cuts nobody off", () => {
    const onB = config({ bridgeDefaultConsole: "B" });
    expect(asked(onB, { host: "10.0.0.5" })).to.deep.equal(["Console A will move (10.0.0.1 → 10.0.0.5) while tablets find the bridge through it: connected apps are cut off"]);
    expect(asked(onB, { discoveryPort: 2300 })).to.deep.equal(["Console A's discovery port will change (2222 → 2300): tablets no longer find the bridge in their list unless the console answers there, but connected ones stay connected"]);
    expect(asked({ ...onB, bridgeDiscovery: false }, { host: "" })).to.deep.equal([
      "Console A will move (10.0.0.1 → none) while the bridge runs with its address (OSC bridge, native bridge): connected apps are cut off",
    ]);
  });
});

describe("show mode's question: a part of the bridge turned off, and what bridged apps may change", () => {
  it("the server's words are shown as they are, already telling what will happen", async () => {
    const { bridgeConfigDefaults } = await import("../../src/plugins/wing/wing-config.js");
    const { bridgeRightsChangesNeedingConfirm, bridgeRoutingChangesNeedingConfirm } = await import("../../src/plugins/wing/wing-show-mode.js");
    const config = {
      host: "10.0.0.1", oscPort: 2223, discoveryPort: 2222, meterTcpPort: 2222, meterUdpPort: 14135, warmCacheOnConnect: false, oscMirrorEnabled: false, oscMirrorHost: "", oscMirrorPort: 0,
      showMode: true, boxMap: {}, ...bridgeConfigDefaults(), bridgeEnabled: true, bridgeNative: true, bridgeDiscovery: true, bridgeProtectGlobal: false,
    };
    const connected = () => ({ osc: 1, native: 2 });
    const next = { ...config, bridgeOsc: false, bridgeNative: false, bridgeSafesMode: "whitelist" as const, bridgeProtectGlobal: true };
    const reasons = [
      ...bridgeRoutingChangesNeedingConfirm(config, next, { connected }),
      ...bridgeRoutingChangesNeedingConfirm(config, { ...config, bridgeDiscovery: false }, { connected }),
      ...bridgeRightsChangesNeedingConfirm(config, next),
    ].map(({ text }) => text);
    expect(showModeReasonsShown(reasons)).to.deep.equal([
      "The OSC bridge will be turned off: 1 connected app will be disconnected",
      "Native apps will no longer be served: 2 connected apps will be disconnected",
      "The bridge will no longer appear in the apps' list: 2 connected apps will not find it there again after a disconnection",
      "Only marked strips will be writable, and none is marked: everything will become read-only for bridged apps",
    ]);
  });
});
