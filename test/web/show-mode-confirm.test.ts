import { expect } from "chai";
import { sendWithShowModeConfirm, type ShowModeRefusal } from "../../web/src/pages/show-mode-confirm.js";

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
        if (answer) throw answer;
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
