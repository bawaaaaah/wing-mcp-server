// The Wing page's drafts on a shared workstation: they survive an expired session and the sign-in
// that follows, for the same operator (the same token, or the same passkey) only. Someone else
// signing in at that desk does not find, and cannot save, the previous operator's unsaved edits.
//
// Before, any new sign-in got them back, whoever it was.

import { expect } from "chai";
import { draftOwnerGeneration, draftsFollowToken, draftsSignedInAs, onDraftOwnerChange, resetDraftOwner } from "../../web/src/auth/draft-owner.js";
import { clearToken, getPrincipal, setToken } from "../../web/src/auth/token-store.js";
import { createDraftStore, discardAllDrafts } from "../../web/src/components/draft-store.js";
import { resetUnsaved } from "../../web/src/components/unsaved.js";
import { loadDashboard } from "./render-dashboard.js";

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
    // Refused by the server: nothing changes here (the 401 signs out).
    setToken("typo-token");
    await draftsFollowToken("typo-token", () => Promise.reject(new Error("401")));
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
  // with "No unsaved changes"). The page is now a new mount for each owner.
  it("the Wing page mounts again (a new key) when the drafts change hands, not otherwise", async () => {
    const owner = await loadDashboard<{ draftsSignedInAs: (p: string | null) => void; resetDraftOwner: () => void }>("auth/draft-owner.js");
    const page = await loadDashboard<{ ownedWingPage: () => { key: string | null; type: unknown } }>("pages/WingPage.js");
    owner.resetDraftOwner();
    try {
      owner.draftsSignedInAs("token:alice-token");
      const before = page.ownedWingPage();
      owner.draftsSignedInAs("token:alice-token");
      expect(page.ownedWingPage().key).to.equal(before.key);
      owner.draftsSignedInAs("passkey:bob");
      const after = page.ownedWingPage();
      expect(after.type).to.equal(before.type);
      expect(after.key).to.not.equal(before.key);
    } finally {
      owner.resetDraftOwner();
    }
  });

  it("the gate listens for it (TokenGate wires draftsFollowToken to onTokenChange)", async () => {
    const fs = await import("node:fs");
    const gate = fs.readFileSync(new URL("../../web/src/auth/TokenGate.tsx", import.meta.url), "utf8");
    expect(gate).to.match(/onTokenChange\(\(token\) => \{[\s\S]*?draftsFollowToken\(token, \(\) => apiFetch\("\/api\/auth\/verify"\)\)/);
  });
});
