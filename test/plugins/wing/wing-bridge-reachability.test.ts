// BridgeConsoleStatus.oscReachable: whether each console answers the server's OSC client, from that
// client's last activity (the plugin's heartbeats keep it fresh) and how long the client has been open.

import { expect } from "chai";
import { BRIDGE_OSC_ANSWER_WITHIN_MS, oscReachability } from "../../../src/plugins/wing/wing-bridge.js";
import type { WingOscClient } from "../../../src/plugins/wing/wing-osc-client.js";

const clientHeardAt = (at: number | null) => ({ getLastActivityAt: () => at }) as unknown as WingOscClient;

describe("bridge: each console's OSC reachability", () => {
  const now = 1_000_000;

  it("is unknown with no client", () => {
    expect(oscReachability({ client: null, clientSince: 0 }, now)).to.deep.equal({ oscReachable: "unknown", oscLastAnswerAt: null });
  });

  it("is reachable when the console answered lately", () => {
    expect(oscReachability({ client: clientHeardAt(now - 7_000), clientSince: 0 }, now)).to.deep.equal({ oscReachable: "reachable", oscLastAnswerAt: now - 7_000 });
    expect(oscReachability({ client: clientHeardAt(now - BRIDGE_OSC_ANSWER_WITHIN_MS), clientSince: 0 }, now).oscReachable).to.equal("reachable");
  });

  it("is unreachable once the client has been open that long with no answer, or none since", () => {
    expect(oscReachability({ client: clientHeardAt(null), clientSince: now - BRIDGE_OSC_ANSWER_WITHIN_MS }, now)).to.deep.equal({ oscReachable: "unreachable", oscLastAnswerAt: null });
    expect(oscReachability({ client: clientHeardAt(now - 60_000), clientSince: now - 120_000 }, now)).to.deep.equal({ oscReachable: "unreachable", oscLastAnswerAt: now - 60_000 });
  });

  it("is unknown while a client just opened has not answered yet", () => {
    expect(oscReachability({ client: clientHeardAt(null), clientSince: now - 2_000 }, now).oscReachable).to.equal("unknown");
  });
});
