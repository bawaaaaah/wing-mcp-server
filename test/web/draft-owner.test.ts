// The Wing page's drafts on a shared workstation: they survive an expired session and the sign-in
// that follows, for the same operator (the same token, or the same passkey) only. Someone else
// signing in at that desk does not find, and cannot save, the previous operator's unsaved edits.
//
// Before, any new sign-in got them back, whoever it was.

import { expect } from "chai";
import { draftsFollowToken, draftsSignedInAs, resetDraftOwner } from "../../web/src/auth/draft-owner.js";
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

  it("the gate listens for it (TokenGate wires draftsFollowToken to onTokenChange)", async () => {
    const fs = await import("node:fs");
    const gate = fs.readFileSync(new URL("../../web/src/auth/TokenGate.tsx", import.meta.url), "utf8");
    expect(gate).to.match(/onTokenChange\(\(token\) => \{[\s\S]*?draftsFollowToken\(token, \(\) => apiFetch\("\/api\/auth\/verify"\)\)/);
  });
});
