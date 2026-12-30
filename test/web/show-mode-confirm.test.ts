import { expect } from "chai";
import { ApiError, errorReasons } from "../../web/src/api/api-error.js";
import { sendWithShowModeConfirm, showModeReasonsOf, showModeReasonsShown, type ShowModeRefusal } from "../../web/src/pages/show-mode-confirm.js";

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
describe("show mode's reasons as the question lists them (every tab)", () => {
  it("in plain words (arrows, a capital, console names, no API instruction), each once", () => {
    expect(showModeReasonsShown(["console A OSC port changed (2223 -> 3223)", "console A OSC port changed (2223 -> 3223)", "default console A -> B, send it again with confirm: true"])).to.deep.equal([
      "Console A OSC port will change (2223 → 3223)",
      "Default Console A → B",
    ]);
  });

  it("as what will happen, not as done", () => {
    expect(
      showModeReasonsShown([
        "console A host changed",
        "peer changed (10.0.0.2:2223 -> 10.0.0.3:2223)",
        "console B moved (10.0.0.2 -> 10.0.0.3) while devices are routed to it",
        "the bridge's name changed (FOH -> Monitors): tablets find it under another name",
        "the OSC bridge's port changed (2223 -> 3223): its apps are cut off",
        'profile "Lead" removed: its devices go from console B to another profile\'s or A',
        'profile "moved (x) changed" console A -> B',
      ]),
    ).to.deep.equal([
      "Console A host will change",
      "Peer will change (10.0.0.2:2223 → 10.0.0.3:2223)",
      "Console B will move (10.0.0.2 → 10.0.0.3) while devices are routed to it: connected devices are cut off",
      "The bridge's name will change (FOH → Monitors): tablets find it under another name",
      "The OSC bridge's port will change (2223 → 3223): its apps are cut off",
      'Profile "Lead" will be removed: its devices go from Console B to another profile\'s or A',
      'Profile "moved (x) changed" Console A → B',
    ]);
  });

  it("left in the past where it is: a part of the bridge, or the bridge, turned back on after the change", () => {
    const back = "console A moved (10.0.0.1 -> 10.0.0.5) since the bridge last ran with its address (native bridge, turned back on)";
    expect(showModeReasonsShown([back])[0]).to.match(/^Console A moved/);
    expect(showModeReasonsShown(["the bridge's name changed (FOH -> Monitors) since it last ran: tablets find it under another name"])).to.deep.equal([
      "The bridge's name changed (FOH → Monitors) since it last ran: tablets find it under another name",
    ]);
    expect(showModeReasonsShown(["bridge turned on with a routing other than the one it last ran with", "console A moved (10.0.0.1 -> 10.0.0.5) while devices are routed to it"])[1]).to.match(/^Console A moved/);
  });

  // UI review: said for a console every app is on B of, not for one the apps are on.
  it("a console moving with devices on it: who is cut off", () => {
    for (const [change, who] of [
      ["10.0.0.1 -> 10.0.0.5", "devices"],
      ["10.0.0.1:2223 -> 10.0.0.1:2224", "OSC apps"],
      ["10.0.0.1 native port 2222 -> 2300", "tablets"],
    ] as const) {
      expect(showModeReasonsShown([`console A moved (${change}) while devices are routed to it`])).to.deep.equal([
        `Console A will move (${change.replace("->", "→")}) while devices are routed to it: connected ${who} are cut off`,
      ]);
    }
    const back = "console A moved (10.0.0.1 native port 2222 -> 2300: native bridge turned back on at another port) while devices are routed to it";
    expect(showModeReasonsShown([back])[0], "turned back on: nobody is on it").to.not.include("cut off");
  });

  // UI review: "its apps are cut off" beside "No connected app is affected", the bridge being off.
  it("a listener turned back on with other settings: no app is cut off, the ones set to the old ones are lost", () => {
    for (const reason of [
      "the OSC bridge's port changed (2223 -> 3223) since it last ran: its apps are cut off",
      "the native bridge's port changed (2222 -> 3222) since it last ran: its tablets are cut off",
      "the bridge's interface changed (all -> 10.0.0.9) since it last ran: connected devices are cut off",
    ]) {
      expect(showModeReasonsShown([reason])[0]).to.match(/ changed \(.*\) since it last ran: apps set to the old one no longer reach it$/);
    }
  });

  it("console A's host changed with every app on console B: they are cut off, said; its discovery port cuts nobody off", () => {
    expect(showModeReasonsShown(["console A moved (10.0.0.1 -> 10.0.0.5) while tablets find the bridge through it"])).to.deep.equal([
      "Console A will move (10.0.0.1 → 10.0.0.5) while tablets find the bridge through it: connected devices are cut off",
    ]);
    expect(showModeReasonsShown(["console A moved (10.0.0.1 discovery port 2222 -> 2300) while tablets find the bridge through it"])[0]).to.not.include("cut off");
    expect(showModeReasonsShown(["console A moved (10.0.0.1 -> none) while the bridge runs with its address (OSC bridge, native bridge): connected devices are cut off"])[0]).to.match(/^Console A will move \(10\.0\.0\.1 → none\).*cut off$/);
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
      "The OSC bridge will be turned off: 1 connected OSC app will be disconnected",
      "Native apps will no longer be served: 2 connected tablets will be disconnected",
      "Discovery will no longer be answered: 2 connected tablets will not find the bridge in their list any more after a disconnection",
      "Only marked strips will be writable, and none is marked: everything will become read-only for bridged apps",
      "Scene recall and console config will be locked for bridged apps while any strip is safe",
    ]);
  });
});
