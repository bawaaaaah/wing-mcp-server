import { expect } from "chai";
import { MAX_USER_AGENT_LENGTH } from "../../../src/plugins/wing/wing-bridge-identity.js";
import { WingNativeProxy, type NativeSafety } from "../../../src/plugins/wing/wing-bridge-native.js";
import { NativeTestClient, WingNativeMock } from "./wing-native-mock.js";

async function waitFor(condition: () => boolean, timeoutMs = 3000, what = "condition"): Promise<void> {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > timeoutMs) throw new Error(`waitFor: ${what} not met within ${timeoutMs}ms`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const openSafety: NativeSafety = {
  hasSafes: () => false,
  policyFor: () => ({ profile: null, empty: true, refusalFor: () => null, allowsUnmapped: true, walkPatterns: () => [] }),
  walkTargets: () => [],
};

/** What a client may make the native proxy hold: user agents, queued requests, connections. */
describe("WingNativeProxy limits (untrusted tablets)", () => {
  let mock: WingNativeMock;
  let proxy: WingNativeProxy;
  const clients: NativeTestClient[] = [];

  async function setup(opts: Partial<ConstructorParameters<typeof WingNativeProxy>[0]> = {}, mockOpts: ConstructorParameters<typeof WingNativeMock>[0] = {}) {
    mock = new WingNativeMock(mockOpts);
    const { port } = await mock.start();
    proxy = new WingNativeProxy({
      consoleHost: () => "127.0.0.1",
      consolePort: () => port,
      listenPort: 0,
      bindAddress: "127.0.0.1",
      safety: openSafety,
      ...opts,
    });
    await proxy.start();
  }

  afterEach(async () => {
    for (const c of clients.splice(0)) c.close();
    await proxy?.stop();
    await mock?.stop();
  });

  it("keeps at most MAX_USER_AGENT_LENGTH characters of a tablet's user agent", async () => {
    await setup();
    const ua = "Mozilla/5.0 (Linux; Android 16; SM-X700 Build/BP2A; wv)" + " ".repeat(10_000) + "x";
    const c = await new NativeTestClient().connectWebSocket(proxy.port, "127.0.0.1", { userAgent: ua });
    clients.push(c);
    await waitFor(() => proxy.getStatus().sessions.length === 1, 2000, "tablet registered");
    const kept = proxy.getStatus().sessions[0]?.userAgent ?? "";
    expect(kept).to.have.lengthOf(MAX_USER_AGENT_LENGTH);
    expect(ua.startsWith(kept)).to.equal(true);
  });
});
