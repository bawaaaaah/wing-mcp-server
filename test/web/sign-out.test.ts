// "Sign out": the wait for the logout answer is bounded (a server that does not answer does not keep
// the page), the request itself is not cut (keepalive: it outlives the page going to the start), a
// second click while one sign-out runs does not start another, and a sign-out that fails gives the
// page back as it was.
//
// Before, the request was aborted at the timeout (the server never heard of it), and a rejection left
// the button stuck on "Signing out…" with leaving marked as confirmed (no browser prompt any more).

import { expect } from "chai";
import { LOGOUT_REQUEST, SIGN_OUT_TIMEOUT_MS, oneAtATime, runSignOut, withinTime, type SignOutSteps } from "../../web/src/auth/sign-out.js";

describe("Sign out", () => {
  it("waits for the logout request a bounded time, without aborting it", async () => {
    let settled = false;
    let finish = (): void => undefined;
    const request = new Promise<void>((resolve) => (finish = resolve)).then(() => void (settled = true));
    const started = Date.now();
    await withinTime(request, 30);
    expect(Date.now() - started).to.be.below(1000);
    expect(settled, "still under way").to.equal(false);
    finish();
    await request;
    expect(settled).to.equal(true);
    expect(SIGN_OUT_TIMEOUT_MS).to.be.at.most(3000);
  });

  it("sends the logout request with keepalive and no abort signal", () => {
    expect(LOGOUT_REQUEST).to.deep.equal({ method: "POST", keepalive: true });
    expect(LOGOUT_REQUEST).to.not.have.property("signal");
  });

  it("a request that fails or answers ends the wait at once", async () => {
    const started = Date.now();
    await withinTime(Promise.reject(new Error("401")), 10_000);
    await withinTime(Promise.resolve("ok"), 10_000);
    expect(Date.now() - started).to.be.below(1000);
  });

  it("runs one sign-out at a time: a double click gets the same one", async () => {
    let runs = 0;
    let finish: () => void = () => undefined;
    const signOut = oneAtATime(() => {
      runs += 1;
      return runs === 1 ? new Promise<void>((resolve) => (finish = resolve)) : Promise.resolve();
    });
    const first = signOut();
    const second = signOut();
    expect(runs).to.equal(1);
    expect(second).to.equal(first);
    finish();
    await first;
    await signOut();
    expect(runs, "once over, another can start").to.equal(2);
  });
});

describe("Sign out button", () => {
  function steps(over: Partial<SignOutSteps> = {}): SignOutSteps & { log: string[] } {
    const log: string[] = [];
    return {
      log,
      unsaved: () => [],
      ask: async () => true,
      setBusy: (busy) => void log.push(`busy:${busy}`),
      confirmLeaving: () => void log.push("confirm"),
      cancelLeaving: () => void log.push("cancel"),
      signOut: async () => void log.push("signOut"),
      onError: (err) => void log.push(`error:${err instanceof Error ? err.message : String(err)}`),
      ...over,
    };
  }

  it("signs out at once with nothing unsaved", async () => {
    const s = steps();
    expect(await runSignOut(s)).to.equal("signed-out");
    expect(s.log).to.deep.equal(["busy:true", "confirm", "signOut"]);
  });

  it("asks with unsaved edits; Stay changes nothing", async () => {
    const asked: string[][] = [];
    const s = steps({ unsaved: () => ["Patch"], ask: async (what) => (asked.push(what), false) });
    expect(await runSignOut(s)).to.equal("stayed");
    expect(asked).to.deep.equal([["Patch"]]);
    expect(s.log).to.deep.equal([]);
  });

  it("a sign-out that fails gives the page back: not busy, leaving no longer confirmed, the error said", async () => {
    const s = steps({
      signOut: async () => {
        throw new Error("storage refused");
      },
    });
    expect(await runSignOut(s)).to.equal("failed");
    expect(s.log).to.deep.equal(["busy:true", "confirm", "busy:false", "cancel", "error:storage refused"]);
  });

  it("a question that fails is an error too, nothing else done", async () => {
    const s = steps({
      unsaved: () => ["Patch"],
      ask: async () => {
        throw new Error("dialog gone");
      },
    });
    expect(await runSignOut(s)).to.equal("failed");
    expect(s.log).to.deep.equal(["busy:false", "cancel", "error:dialog gone"]);
  });
});
