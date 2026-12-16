// The Wing page's drafts on a shared workstation: they survive an expired session and the sign-in
// that follows, for the same operator (the same token, or the same passkey) only. Someone else
// signing in at that desk does not find, and cannot save, the previous operator's unsaved edits.
//
// Before, any new sign-in got them back, whoever it was.

import { expect } from "chai";
import {
  draftOwnerGeneration,
  draftsDropped,
  draftsFollowToken,
  draftsSignedInAs,
  onDraftOwnerChange,
  ownerGuard,
  resetDraftOwner,
  signInUnconfirmed,
  VERIFY_TIMEOUT_MS,
} from "../../web/src/auth/draft-owner.js";
import { clearToken, getPrincipal, setToken } from "../../web/src/auth/token-store.js";
import { createDraftStore, discardAllDrafts } from "../../web/src/components/draft-store.js";
import { resetUnsaved } from "../../web/src/components/unsaved.js";

describe("drafts and who signed in", () => {
  afterEach(() => {
    clearToken();
    discardAllDrafts();
    resetUnsaved();
    resetDraftOwner();
  });

  it("names who signed in: the token itself, or the passkey a session was opened with", () => {
    setToken("master-token-123");
    expect(getPrincipal()).to.equal("token:master-token-123");
    setToken("session-abc", "passkey:cred-1");
    expect(getPrincipal()).to.equal("passkey:cred-1");
    // A token set without one (a sign-in link, the form) is its own principal again.
    setToken("other-token");
    expect(getPrincipal()).to.equal("token:other-token");
    clearToken();
    expect(getPrincipal()).to.equal(null);
  });

  it("keeps the drafts when the same operator signs in again after the session expired", () => {
    const store = createDraftStore<{ n: number }>("Things");
    draftsSignedInAs("passkey:cred-1");
    store.set({ n: 1 });
    // Expired: the token is cleared, the drafts stay; then a new session with the same passkey.
    draftsSignedInAs("passkey:cred-1");
    expect(store.get()).to.deep.equal({ n: 1 });
  });

  it("drops them when someone else signs in (another token or passkey)", () => {
    const store = createDraftStore<{ n: number }>("Things");
    draftsSignedInAs("token:alice-token");
    store.set({ n: 1 });
    draftsSignedInAs("passkey:bob");
    expect(store.get()).to.equal(null);
    store.set({ n: 2 });
    draftsSignedInAs("token:carol-token");
    expect(store.get()).to.equal(null);
  });

  it("the first sign-in of the page owns whatever is there; no one signed in changes nothing", () => {
    const store = createDraftStore<{ n: number }>("Things");
    store.set({ n: 1 });
    draftsSignedInAs(null);
    draftsSignedInAs("token:alice-token");
    expect(store.get()).to.deep.equal({ n: 1 });
  });

  // Fable review: the token changed by another tab (or a #token link opened there) while this page
  // stayed open kept the drafts, whoever it was; only a sign-in through this page's gate judged them.
  it("a token set elsewhere while the page is open: judged once the server accepts it", async () => {
    const store = createDraftStore<{ n: number }>("Things");
    setToken("alice-token");
    draftsSignedInAs(getPrincipal());
    store.set({ n: 1 });
    // Refused by the server: nothing changes here (the 401 clears the token, as apiFetch does: the
    // sign-in form follows, whose sign-in judges the drafts).
    setToken("typo-token");
    await draftsFollowToken("typo-token", () => {
      clearToken();
      return Promise.reject(new Error("401"));
    });
    expect(store.get()).to.deep.equal({ n: 1 });
    // The same operator again: kept.
    setToken("alice-token");
    await draftsFollowToken("alice-token", () => Promise.resolve());
    expect(store.get()).to.deep.equal({ n: 1 });
    // Someone else: dropped.
    setToken("bob-token");
    await draftsFollowToken("bob-token", () => Promise.resolve());
    expect(store.get()).to.equal(null);
  });

  // Fable review of e919178..5d5afe7: another tab stores the token, then who it stands for; this tab
  // heard of the token first and read the principal then (the previous operator's passkey), found it
  // changed after the check, and judged nothing: Bob kept Alice's drafts.
  it("judges who is signed in once the check is done, not when the token was heard of", async () => {
    const store = createDraftStore<{ n: number }>("Things");
    setToken("session-1", "passkey:alice");
    draftsSignedInAs(getPrincipal());
    store.set({ n: 1 });
    // The token is in, who it stands for not yet (the other tab's second write).
    setToken("session-2", "passkey:alice");
    await draftsFollowToken("session-2", async () => {
      setToken("session-2", "passkey:bob");
    });
    expect(store.get()).to.equal(null);
    // A token changed again during the check: left to that change's own judgement.
    store.set({ n: 2 });
    await draftsFollowToken("session-2", async () => {
      setToken("session-3", "passkey:carol");
    });
    expect(store.get()).to.deep.equal({ n: 2 });
  });

  // Fable review of 6e471ee..c543a94: the guard changed only once /api/auth/verify answered; meanwhile
  // a "yes" on Alice's dialog went out with Bob's token, and a verify that failed (no answer, a 5xx)
  // returned without a word: Alice's drafts stayed, offered to Bob.
  describe("a token set elsewhere, while the server has not answered for it", () => {
    const now = { wait: () => Promise.resolve() };

    it("no guard holds until it does: then the same operator's hold again", async () => {
      setToken("session-1", "passkey:alice");
      draftsSignedInAs(getPrincipal());
      const before = ownerGuard();
      let answer: () => void = () => undefined;
      setToken("session-2", "passkey:alice");
      const judged = draftsFollowToken("session-2", () => new Promise<void>((resolve) => (answer = resolve)), now);
      expect(before(), "a yes given now goes out with a token not known yet").to.equal(false);
      expect(ownerGuard()(), "nor one taken meanwhile").to.equal(false);
      answer();
      await judged;
      expect(before(), "Alice again").to.equal(true);
    });

    it("another operator's: the guard taken before never holds again, the drafts dropped", async () => {
      const store = createDraftStore<{ n: number }>("Things");
      setToken("alice-token");
      draftsSignedInAs(getPrincipal());
      store.set({ n: 1 });
      const before = ownerGuard();
      let answer: () => void = () => undefined;
      setToken("bob-token");
      const judged = draftsFollowToken("bob-token", () => new Promise<void>((resolve) => (answer = resolve)), now);
      expect(before()).to.equal(false);
      answer();
      await judged;
      expect(before()).to.equal(false);
      expect(store.get()).to.equal(null);
    });

    it("no answer (a network error, a 5xx): tried again, then the drafts dropped (fail closed) and the notice says why", async () => {
      const store = createDraftStore<{ n: number }>("Things");
      setToken("alice-token");
      draftsSignedInAs(getPrincipal());
      store.set({ n: 1 });
      const before = ownerGuard();
      const waits: number[] = [];
      let checks = 0;
      setToken("someone-token");
      await draftsFollowToken(
        "someone-token",
        () => {
          checks += 1;
          return Promise.reject(new Error("502"));
        },
        { retryMs: [10, 20], wait: async (ms) => void waits.push(ms) },
      );
      expect(checks).to.equal(3);
      expect(waits).to.deep.equal([10, 20]);
      expect(store.get()).to.equal(null);
      expect(before()).to.equal(false);
      expect(draftsDropped()).to.deep.include({ what: ["Things"], why: "unchecked" });
      expect(ownerGuard()(), "what is done from now on is under that token").to.equal(true);
    });

    it("an answer on a second try: judged as usual (the same operator's drafts kept)", async () => {
      const store = createDraftStore<{ n: number }>("Things");
      setToken("session-1", "passkey:alice");
      draftsSignedInAs(getPrincipal());
      store.set({ n: 1 });
      let checks = 0;
      setToken("session-2", "passkey:alice");
      await draftsFollowToken("session-2", () => (++checks === 1 ? Promise.reject(new Error("no answer")) : Promise.resolve()), { retryMs: [10], wait: () => Promise.resolve() });
      expect(store.get()).to.deep.equal({ n: 1 });
      expect(draftsDropped()).to.equal(null);
    });
  });

  // Fable review of d110e4e..e389a7d: 5 s a check, four tries: about 27 s without an answer (a slow
  // link, a laptop waking up, the network gone) dropped the same operator's drafts; and a check left
  // early (the token cleared or changed meanwhile) kept signInUnconfirmed() set, the Saves held.
  describe("a check that cannot be answered for now, and every way a check ends", () => {
    const failing = (): Promise<void> => Promise.reject(new Error("Failed to fetch"));

    it("waits long enough for a slow link: 10 s a check at least", () => {
      expect(VERIFY_TIMEOUT_MS).to.be.at.least(10_000);
    });

    it("offline: no try counted, the next made once online again; the drafts kept, the Saves held meanwhile", async () => {
      const store = createDraftStore<{ n: number }>("Things");
      setToken("session-1", "passkey:alice");
      draftsSignedInAs(getPrincipal());
      store.set({ n: 1 });
      setToken("session-2", "passkey:alice");
      let offline = true;
      let backOnline: () => void = () => undefined;
      let waitedOnline = 0;
      let checks = 0;
      const judged = draftsFollowToken("session-2", () => (++checks <= 5 ? failing() : Promise.resolve()), {
        retryMs: [1],
        wait: () => Promise.resolve(),
        online: () => !offline,
        backOnline: () => {
          waitedOnline += 1;
          // Woken up offline still four times (another tab's token changing, a false alarm), then online.
          return waitedOnline < 5 ? Promise.resolve() : new Promise<void>((resolve) => (backOnline = resolve));
        },
      });
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(checks, "tried at each wake-up, never given up").to.equal(5);
      expect(store.get(), "kept while offline").to.deep.equal({ n: 1 });
      expect(draftsDropped()).to.equal(null);
      expect(signInUnconfirmed(), "the Saves held").to.equal(true);
      offline = false;
      backOnline();
      await judged;
      expect(checks).to.equal(6);
      expect(store.get(), "the same operator: kept").to.deep.equal({ n: 1 });
      expect(signInUnconfirmed()).to.equal(false);
    });

    it("online and failing every try: still dropped (fail closed), why: unchecked", async () => {
      const store = createDraftStore<{ n: number }>("Things");
      setToken("alice-token");
      draftsSignedInAs(getPrincipal());
      store.set({ n: 1 });
      setToken("someone-token");
      await draftsFollowToken("someone-token", failing, { retryMs: [1, 1], wait: () => Promise.resolve(), online: () => true, backOnline: () => Promise.reject(new Error("not waited for")) });
      expect(store.get()).to.equal(null);
      expect(draftsDropped()).to.deep.include({ why: "unchecked" });
    });

    for (const [how, during] of [
      ["the token cleared during the check (a 401)", "check"],
      ["the token cleared during the wait between tries", "wait"],
      ["the token cleared while waiting to be online", "offline"],
    ] as const) {
      it(`${how}: the wait is over (not held), and the pages told`, async () => {
        setToken("session-1", "passkey:alice");
        draftsSignedInAs(getPrincipal());
        setToken("session-2", "passkey:alice");
        let told = 0;
        const off = onDraftOwnerChange(() => (told += 1));
        try {
          await draftsFollowToken(
            "session-2",
            () => {
              if (during === "check") clearToken();
              return failing();
            },
            {
              retryMs: [1],
              wait: async () => void (during === "wait" && clearToken()),
              online: () => during !== "offline",
              backOnline: async () => void clearToken(),
            },
          );
          expect(signInUnconfirmed(), "not held").to.equal(false);
          expect(told, "told when it started and when it ended").to.equal(2);
        } finally {
          off();
        }
      });
    }

    it("the token changed again meanwhile: the wait is the new token's (still held), until its own check ends", async () => {
      setToken("session-1", "passkey:alice");
      draftsSignedInAs(getPrincipal());
      setToken("session-2", "passkey:alice");
      let answerFirst: () => void = () => undefined;
      const first = draftsFollowToken("session-2", () => new Promise<void>((resolve) => (answerFirst = resolve)), { wait: () => Promise.resolve() });
      setToken("session-3", "passkey:alice");
      let answerSecond: () => void = () => undefined;
      const second = draftsFollowToken("session-3", () => new Promise<void>((resolve) => (answerSecond = resolve)), { wait: () => Promise.resolve() });
      answerFirst();
      await first;
      expect(signInUnconfirmed(), "session-3 not checked yet").to.equal(true);
      answerSecond();
      await second;
      expect(signInUnconfirmed()).to.equal(false);
    });
  });

  // Fable review: a second change of operator with nothing new dropped erased the notice of the first
  // one before it was read.
  it("a notice not read yet stays when the next change drops nothing", () => {
    const store = createDraftStore<{ n: number }>("Patch");
    draftsSignedInAs("token:alice");
    store.set({ n: 1 });
    draftsSignedInAs("passkey:bob");
    expect(draftsDropped()?.what).to.deep.equal(["Patch"]);
    draftsSignedInAs("passkey:carol");
    expect(draftsDropped()?.what, "still there to be read").to.deep.equal(["Patch"]);
  });

  it("tells the pages when the drafts change hands, not on the same operator's sign-in", () => {
    const seen: number[] = [];
    const off = onDraftOwnerChange(() => seen.push(draftOwnerGeneration()));
    try {
      const start = draftOwnerGeneration();
      draftsSignedInAs("token:alice-token");
      draftsSignedInAs("token:alice-token");
      expect(seen, "first sign-in, then the same operator").to.deep.equal([]);
      draftsSignedInAs("passkey:bob");
      expect(seen).to.deep.equal([start + 1]);
    } finally {
      off();
    }
  });

  // Fable review: the drafts were emptied, but the Wing page's tabs kept their own copies (the Patch
  // tab's rows, read once at mount, Save still active; the Config form showing the abandoned values
  // with "No unsaved changes"). The pages now mount again for each owner: proved by mounting them
  // (OwnerScoped) in owner-change.test.ts.

  // The gate listens for it (TokenGate wires draftsFollowToken to onTokenChange): proved by mounting
  // the gate, owner-change.test.ts ("a tab left on the sign-in form").
});
