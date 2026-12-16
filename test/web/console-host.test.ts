// Review of 4345fe8: the Sync tab compared Console B's host trimmed only, the server trimmed and
// lower-cased (consoleHost): "WING-B.local" retyped for a saved "wing-b.local" asked to save first,
// though the server sees the same console. The dashboard's copy and the server's agree here.

import { expect } from "chai";
import { consoleHost as serverConsoleHost } from "../../src/plugins/wing/wing-console-address.js";
import { consoleHost } from "../../web/src/api/console-host.js";
import { livePeerUnsavedReason, riskySyncChanges } from "../../web/src/pages/sync-model.js";
import type { WingSyncConfig } from "../../web/src/api/sync-types.js";
import { WingSyncConfigSchema } from "../../src/plugins/wing/wing-config.js";

const SPELLINGS = ["", "  ", "wing-b.local", "WING-B.local", " Wing-B.Local ", "wing-b.local.", "10.0.0.2", " 10.0.0.2\t", "[::1]", "::1", "FE80::1", "ÉCOLE.local", "localhost", "LocalHost"];

describe("Console B's host, as the dashboard and the server compare it", () => {
  it("the dashboard's consoleHost is the server's, spelling by spelling", () => {
    for (const host of SPELLINGS) {
      expect(consoleHost(host), JSON.stringify(host)).to.equal(serverConsoleHost(host));
    }
    for (const a of SPELLINGS) {
      for (const b of SPELLINGS) {
        expect(consoleHost(a) === consoleHost(b), `${JSON.stringify(a)} vs ${JSON.stringify(b)}`).to.equal(serverConsoleHost(a) === serverConsoleHost(b));
      }
    }
  });

  it("a saved host retyped in another case is saved: Live sync is not held for it", () => {
    expect(livePeerUnsavedReason({ peerHost: "WING-B.local", peerOscPort: 2223 }, { peerHost: "wing-b.local", peerOscPort: 2223 })).to.equal(null);
    expect(livePeerUnsavedReason({ peerHost: "wing-c.local", peerOscPort: 2223 }, { peerHost: "wing-b.local", peerOscPort: 2223 })).to.match(/Save the new Console B address first/);
  });

  it("nor is it another console B to confirm", () => {
    const saved = { ...(WingSyncConfigSchema.parse({ enabled: true, peerHost: "wing-b.local" }) as unknown as WingSyncConfig) };
    expect(riskySyncChanges(saved, { ...saved, peerHost: " WING-B.local " })).to.deep.equal([]);
  });
});
