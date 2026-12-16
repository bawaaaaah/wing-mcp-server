// The OSC and meter sockets accept datagrams only from the console: anyone else on the LAN could
// otherwise ack a write that never happened, or feed the state cache invented values.

import { expect } from "chai";
import dgram from "node:dgram";
import osc from "osc";
import { WingOscClient, type WingParamChange } from "../../../src/plugins/wing/wing-osc-client.js";
import { createDropReporter, createPortDropReporter, isFromConsole, normalizeAddress, resolveConsoleSources } from "../../../src/plugins/wing/wing-source-filter.js";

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
        if (err) {
          reject(err);
        } else {
          resolve();
        }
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

  it("strict source port: drops an OSC push from another host or another port, and keeps one from the console", async function () {
    // The "other host" is 127.0.0.2. Linux answers on all of 127.0.0.0/8; macOS only on 127.0.0.1
    // unless an alias is configured, so binding it fails (EADDRNOTAVAIL) and the test can't run.
    if (process.platform === "darwin") {
      this.skip();
    }
    const consolePort = await freePort();
    const client = new WingOscClient({ host: "127.0.0.1", port: consolePort, strictSourcePort: true, subscriptionRenewalIntervalMs: 60_000 });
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

  it("by default a push from the console's address on another port is accepted (the console may answer from elsewhere)", async () => {
    const consolePort = await freePort();
    const client = new WingOscClient({ host: "127.0.0.1", port: consolePort, subscriptionRenewalIntervalMs: 60_000 });
    await client.connect();
    try {
      const localPort = (client as unknown as { udpPort: { socket: dgram.Socket } }).udpPort.socket.address().port;
      const changes: WingParamChange[] = [];
      const handle = client.subscribe();
      handle.on("change", (change) => changes.push(change));
      await pushFrom("127.0.0.1", localPort, "/ch/1/$fdr");
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(changes.map((change) => change.path)).to.deep.equal(["/ch/1/fdr"]);
      handle.close();
    } finally {
      await client.close();
    }
  });

  it("port drops name the expected port, take one slot per address, and leave the foreign-address slots alone", () => {
    const lines: string[] = [];
    const original = console.warn;
    console.warn = (...args: unknown[]) => void lines.push(args.join(" "));
    try {
      const reportPort = createPortDropReporter("t", "10.0.0.1", 2223);
      const reportAddress = createDropReporter("t", "10.0.0.1");
      for (let port = 40000; port < 40100; port++) {
        reportPort("10.0.0.1", port);
      }
      expect(lines, "100 ports of one address: one line").to.have.length(1);
      expect(lines[0]).to.include("OSC port 2223").and.include("10.0.0.1:40000");
      for (let host = 2; host < 60; host++) {
        reportPort(`10.0.1.${host}`, 5000);
      }
      expect(lines, "20 addresses at most").to.have.length(20);
      reportAddress("10.0.0.9");
      expect(lines.some((l) => l.includes("10.0.0.9"))).to.equal(true);
    } finally {
      console.warn = original;
    }
  });
});
