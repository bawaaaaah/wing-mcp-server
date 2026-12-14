// The OSC and meter sockets accept datagrams only from the console: anyone else on the LAN could
// otherwise ack a write that never happened, or feed the state cache invented values.

import { expect } from "chai";
import dgram from "node:dgram";
import osc from "osc";
import { WingOscClient, type WingParamChange } from "../../../src/plugins/wing/wing-osc-client.js";
import { isFromConsole, normalizeAddress, resolveConsoleSources } from "../../../src/plugins/wing/wing-source-filter.js";

function pushFrom(sourceAddress: string, targetPort: number, address: string, sourcePort = 0): Promise<void> {
  return new Promise((resolve, reject) => {
    const socket = dgram.createSocket("udp4");
    socket.bind(sourcePort, sourceAddress, () => {
      const packet = osc.writeMessage(
        { address, args: [{ type: "s", value: "-3.0" }, { type: "f", value: 0.6 }, { type: "f", value: -3 }] },
        { metadata: true },
      );
      socket.send(Buffer.from(packet), targetPort, "127.0.0.1", (err) => {
        socket.close();
        if (err) reject(err);
        else resolve();
      });
    });
  });
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = dgram.createSocket("udp4");
    probe.once("error", reject);
    probe.bind(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

describe("console source filtering", () => {
  it("normalizes IPv4-mapped addresses and treats an unresolved console as unfiltered", async () => {
    expect(normalizeAddress("::ffff:192.168.1.50")).to.equal("192.168.1.50");
    const sources = await resolveConsoleSources("192.168.1.50");
    expect(isFromConsole(sources, "::ffff:192.168.1.50")).to.equal(true);
    expect(isFromConsole(sources, "192.168.1.51")).to.equal(false);
    expect(isFromConsole(null, "10.0.0.1")).to.equal(true);
  });

  it("drops an OSC push from another host, and keeps one from the console", async function () {
    // The "other host" is 127.0.0.2. Linux answers on all of 127.0.0.0/8; macOS only on 127.0.0.1
    // unless an alias is configured, so binding it fails (EADDRNOTAVAIL) and the test can't run.
    if (process.platform === "darwin") this.skip();
    const consolePort = await freePort();
    const client = new WingOscClient({ host: "127.0.0.1", port: consolePort, subscriptionRenewalIntervalMs: 60_000 });
    await client.connect();
    try {
      const localPort = (client as unknown as { udpPort: { socket: dgram.Socket } }).udpPort.socket.address().port;
      const changes: WingParamChange[] = [];
      const handle = client.subscribe();
      handle.on("change", (change) => changes.push(change));

      await pushFrom("127.0.0.2", localPort, "/ch/1/$fdr", consolePort);
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(changes, "a push from 127.0.0.2 must be ignored").to.deep.equal([]);

      // Same address as the console but not its OSC port: another process on the console's host
      // (or behind its NAT) is not the console.
      await pushFrom("127.0.0.1", localPort, "/ch/1/$fdr");
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(changes, "a push from the console's address but another port must be ignored").to.deep.equal([]);

      await pushFrom("127.0.0.1", localPort, "/ch/1/$fdr", consolePort);
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(changes.map((change) => change.path)).to.deep.equal(["/ch/1/fdr"]);
      handle.close();
    } finally {
      await client.close();
    }
  });
});
