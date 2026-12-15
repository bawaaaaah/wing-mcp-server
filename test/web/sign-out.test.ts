// "Sign out": the logout request is bounded (a server that does not answer does not keep the page),
// and a second click while one sign-out runs does not start another.

import { expect } from "chai";
import { SIGN_OUT_TIMEOUT_MS, oneAtATime, withinTime } from "../../web/src/auth/sign-out.js";

describe("Sign out", () => {
  it("gives up on the logout request after a bounded time, aborting it", async () => {
    let aborted = false;
    const started = Date.now();
    await withinTime(
      (signal) =>
        new Promise((_, reject) => {
          signal.addEventListener("abort", () => {
            aborted = true;
            reject(new Error("aborted"));
          });
        }),
      30,
    );
    expect(aborted).to.equal(true);
    expect(Date.now() - started).to.be.below(1000);
    expect(SIGN_OUT_TIMEOUT_MS).to.be.at.most(3000);
  });

  it("resolves within the time even when the request ignores the abort", async () => {
    const started = Date.now();
    await withinTime(() => new Promise(() => undefined), 30);
    expect(Date.now() - started).to.be.below(1000);
  });

  it("a request that fails or answers ends it at once", async () => {
    await withinTime(() => Promise.reject(new Error("401")), 10_000);
    await withinTime(() => Promise.resolve("ok"), 10_000);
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
