// The Wing page's drafts on a shared workstation: they survive an expired session and the sign-in
// that follows, for the same operator (the same token, or the same passkey) only. Someone else
// signing in at that desk does not find, and cannot save, the previous operator's unsaved edits.
//
// Before, any new sign-in got them back, whoever it was.

import { expect } from "chai";
import { draftsSignedInAs, resetDraftOwner } from "../../web/src/auth/draft-owner.js";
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
});
