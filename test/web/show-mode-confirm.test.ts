import { expect } from "chai";
import { ApiError, errorReasons } from "../../web/src/api/api-error.js";
import { sendWithShowModeConfirm, showModeReasonsOf, type ShowModeRefusal } from "../../web/src/pages/show-mode-confirm.js";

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
