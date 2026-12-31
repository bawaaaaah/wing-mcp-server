// A config change is refused for every setting at once (one 422 listing them, each by its field),
// and the meter listen port is refused where something on this machine already holds it: it used to
// be saved ("Saved.") and then fail to bind forever (EADDRINUSE in the log, "degraded" on screen),
// and a bad host hid a bridge port clash until a second Save.

import { expect } from "chai";
import dgram from "node:dgram";
import net from "node:net";
import { z } from "zod";
import { EventBus } from "../../../src/core/event-bus.js";
import { defaultSyncConfig, meterUdpPortClashes, WingConfigSchema, type WingConfig } from "../../../src/plugins/wing/wing-config.js";
import { statusOf } from "../../../src/plugins/wing/wing-error-status.js";
import { WingConfigValueError, WingValueError } from "../../../src/plugins/wing/wing-errors.js";
import { configureBridge } from "../../../src/plugins/wing/wing-bridge.js";
import { withRefusedPutBack, parseConfigChange, validateConfigChange, WingPlugin, type WingPluginContext } from "../../../src/plugins/wing/wing-plugin.js";
import { validateSyncConfig } from "../../../src/plugins/wing/wing-sync-ops.js";

/** The settings a 422 names, from statusOf's `errors`. */
function refusedFields(err: unknown): string[] {
  return (statusOf(err).errors ?? []).map((problem) => problem.field);
}

function thrown(run: () => unknown): unknown {
  try {
    run();
  } catch (err) {
    return err;
  }
  return null;
}

describe("Config refusals", () => {
  // UI review: 70000 typed as a port "already uses port 70000: pick another", beside what is wrong with it.
  it("a port out of range is refused as such only, never as one already in use", () => {
    const over = { host: "127.0.0.1", bridgeEnabled: true, bridgeNative: true, bridgeDiscovery: true, oscPort: 70000, meterTcpPort: 70000, meterUdpPort: 70000, bridgeOscPort: 70000, bridgeNativePort: 70000 };
    const refused = WingConfigSchema.safeParse(over).error?.issues ?? [];
    expect(refused.map(({ path: [field], message }) => [field, message])).to.have.deep.members(
      ["oscPort", "meterTcpPort", "meterUdpPort", "bridgeOscPort", "bridgeNativePort"].map((field) => [field, `${field} must be an integer between 1 and 65535 (got 70000).`]),
    );
    expect(meterUdpPortClashes({ ...WingConfigSchema.parse({ host: "127.0.0.1" }), oscPort: 70000, meterUdpPort: 70000 })).to.deep.equal([]);
  });

  // Console A runs on this machine (a simulator on 127.0.0.1:8941), the bridge's OSC apps on 8947.
  const stored = (): WingConfig => WingConfigSchema.parse({ host: "127.0.0.1", oscPort: 8941, discoveryPort: 8940, meterUdpPort: 8943, bridgeEnabled: true, bridgeOscPort: 8947 });

  describe("the meter UDP port", () => {
    it("is refused on the OSC port of a console on this machine, named by its field (422)", () => {
      const err = thrown(() => validateConfigChange(stored(), { ...stored(), meterUdpPort: 8941 }, null));
      expect(err).to.be.instanceOf(WingValueError);
      expect(statusOf(err).status).to.equal(422);
      expect(refusedFields(err)).to.deep.equal(["meterUdpPort"]);
      expect((err as Error).message).to.match(/^meterUdpPort: UDP port 8941 is both the meter port \(meterUdpPort\) and the OSC port of the console/);
    });

    it("is refused on the console's discovery port, the bridge's OSC port, and its discovery responder", () => {
      expect(refusedFields(thrown(() => validateConfigChange(stored(), { ...stored(), meterUdpPort: 8940 }, null)))).to.deep.equal(["meterUdpPort"]);
      expect(refusedFields(thrown(() => validateConfigChange(stored(), { ...stored(), meterUdpPort: 8947 }, null)))).to.deep.equal(["meterUdpPort"]);
      const native = { ...stored(), bridgeNative: true, bridgeDiscovery: true, bridgeNativePort: 8946 };
      expect(refusedFields(thrown(() => validateConfigChange(stored(), { ...native, meterUdpPort: 8946 }, null)))).to.deep.equal(["meterUdpPort"]);
      // The native bridge alone listens on TCP: no clash with a UDP port.
      expect(() => validateConfigChange(stored(), { ...native, bridgeDiscovery: false, meterUdpPort: 8946 }, null)).to.not.throw();
    });

    it("is reported on the setting that moved onto it when the meter port stayed", () => {
      const err = thrown(() => validateConfigChange(stored(), { ...stored(), bridgeOscPort: 8943 }, null));
      expect(refusedFields(err)).to.deep.equal(["bridgeOscPort"]);
    });

    it("is fine with a console elsewhere, and a clash already saved does not block an unrelated save", () => {
      const remote = WingConfigSchema.parse({ ...stored(), host: "10.0.0.5" });
      expect(() => validateConfigChange(remote, { ...remote, meterUdpPort: 8941 }, null)).to.not.throw();
      const saved = { ...stored(), meterUdpPort: 8941 };
      expect(() => validateConfigChange(saved, { ...saved, showMode: true }, null)).to.not.throw();
    });
  });

  // Review of 77e3487: only "was there any clash before" was asked, so a port already in one clash
  // moved into another one was saved.
  describe("a meter port clash saved already", () => {
    it("does not excuse another one: the meter port moved onto another taken port, or another setting moved onto it", () => {
      const saved = { ...stored(), meterUdpPort: 8941 };
      expect(refusedFields(thrown(() => validateConfigChange(saved, { ...saved, meterUdpPort: 8947 }, null)))).to.deep.equal(["meterUdpPort"]);
      expect(refusedFields(thrown(() => validateConfigChange(saved, { ...saved, meterUdpPort: 8940 }, null)))).to.deep.equal(["meterUdpPort"]);
      expect(refusedFields(thrown(() => validateConfigChange(saved, { ...saved, discoveryPort: 8941 }, null)))).to.deep.equal(["discoveryPort"]);
    });

    it("is reported on each setting that moved onto the meter port in one save", () => {
      const err = thrown(() => validateConfigChange(stored(), { ...stored(), discoveryPort: 8943, bridgeOscPort: 8943 }, null));
      expect(refusedFields(err)).to.deep.equal(["bridgeOscPort", "discoveryPort"]);
    });
  });

  describe("the bridge's interface", () => {
    // Review of 77e3487: only "localhost" was compared with an address, so a name that may be the web
    // port's own interface was saved, and the native bridge took or lost the port at the next start.
    it("a name on the web port of an address is refused: it may be that address", () => {
      const http = { port: 3100, host: "192.168.1.5" };
      const native = (bridgeBindAddress: string): WingConfig => ({ ...stored(), bridgeNative: true, bridgeNativePort: 3100, bridgeBindAddress });
      expect(refusedFields(thrown(() => validateConfigChange(stored(), native("tablets.lan"), http)))).to.deep.equal(["bridgeNativePort"]);
      expect(() => validateConfigChange(stored(), native("10.0.0.5"), http)).to.not.throw();
      expect(() => validateConfigChange(stored(), native("localhost"), http)).to.not.throw();
      expect(refusedFields(thrown(() => validateConfigChange(stored(), native("tablets.lan"), { port: 3100, host: "desk.lan" })))).to.deep.equal(["bridgeNativePort"]);
    });

    it("a space inside it is refused, new only; an address, a machine's name and none are not", () => {
      const as = (bridgeBindAddress: string): WingConfig => WingConfigSchema.parse({ ...stored(), bridgeBindAddress });
      for (const typed of ["127.0.0. 1", "10.0.0.5 10.0.0.6"]) {
        const err = thrown(() => validateConfigChange(stored(), as(typed), null));
        expect(refusedFields(err), typed).to.deep.equal(["bridgeBindAddress"]);
        expect((err as Error).message).to.match(/has a space inside it/);
        expect(() => validateConfigChange(as(typed), { ...as(typed), showMode: true }, null), "stored").to.not.throw();
      }
      for (const typed of ["", " 10.0.0.5 ", "0.0.0.0", "localhost", "tablets.lan"]) {
        expect(() => validateConfigChange(stored(), as(typed), null), typed).to.not.throw();
      }
    });

    it("a character nobody sees in it is refused by its code, and shown as it", () => {
      const as = (bridgeBindAddress: string): WingConfig => WingConfigSchema.parse({ ...stored(), bridgeBindAddress });
      for (const [typed, shown, code] of [
        ["10.0.\u200b0.5", String.raw`10.0.\u200B0.5`, "200B"],
        ["10.0.\ufeff0.5", String.raw`10.0.\uFEFF0.5`, "FEFF"],
        ["10.0.\u00a00.5", String.raw`10.0.\u00A00.5`, "00A0"],
        ["10.0.0.5\t/24", String.raw`10.0.0.5\u0009/24`, "0009"],
        ["10.0.0.5\u0000", String.raw`10.0.0.5\u0000`, "0000"],
        ["\u001b[31m10.0.0.5", String.raw`\u001B[31m10.0.0.5`, "001B"],
        ["10.0.0.5\u3164", String.raw`10.0.0.5\u3164`, "3164"],
        ["\u115f10.0.0.5", String.raw`\u115F10.0.0.5`, "115F"],
        ["10.0.0.5\u2800", String.raw`10.0.0.5\u2800`, "2800"],
        ["10.0.0.5\ufe0f", String.raw`10.0.0.5\uFE0F`, "FE0F"],
        ["10.0.\u034f0.5", String.raw`10.0.\u034F0.5`, "034F"],
        ["10.0.\u{e0020}0.5", String.raw`10.0.\u{E0020}0.5`, "E0020"],
        // The joiners, beside anything but the letters they join.
        ["10.0.\u200d0.5", String.raw`10.0.\u200D0.5`, "200D"],
        ["\u0645\u06cc\u200c", "\u0645\u06cc" + String.raw`\u200C`, "200C"],
        ["\u0645\u06cc\u200c\u200c\u062e", "\u0645\u06cc" + String.raw`\u200C\u200C` + "\u062e", "200C"],
        ["\u0645\u06cc\u200c\u060c", "\u0645\u06cc" + String.raw`\u200C` + "\u060c", "200C"],
        ["é\u200dé", String.raw`é\u200Dé`, "200D"],
        ["é\u200d\u200d\u200dé", String.raw`é\u200D\u200D\u200Dé`, "200D"],
        ["\u{1f468}\u200d\u{1f4bb}", "\u{1f468}" + String.raw`\u200D` + "\u{1f4bb}", "200D"],
        // One that joins them is no reason to refuse, nor shown by its code.
        ["\u0645\u06cc\u200c\u062e\u200b", "\u0645\u06cc\u200c\u062e" + String.raw`\u200B`, "200B"],
      ] as const) {
        const err = thrown(() => validateConfigChange(stored(), as(typed), null));
        expect(refusedFields(err), code).to.deep.equal(["bridgeBindAddress"]);
        expect((err as Error).message).to.include(`"${shown}" has an invisible character in it (U+${code}): clear the field and type this machine's address on that interface again (e.g. 192.168.1.5), or leave it empty`);
      }
      // A Persian machine's name, a Hindi one; digits of another width, which are seen.
      for (const typed of ["\u0645\u06cc\u200c\u062e\u0648\u0627\u0647\u0645.lan", "\u0915\u094d\u200d\u0937.lan", "\uff11\uff10.0.0.5"]) {
        expect(() => validateConfigChange(stored(), as(typed), null), typed).to.not.throw();
      }
    });

    it("a long one pasted is quoted around what it is refused for, no character nor code cut in two", () => {
      const quotedOf = (typed: string): string => {
        const err = thrown(() => validateConfigChange(stored(), WingConfigSchema.parse({ ...stored(), bridgeBindAddress: typed }), null));
        const { message } = err as Error;
        expect(message.length, "the whole of it").to.be.below(280);
        return /"(.*)" has/s.exec(message)?.[1] ?? message;
      };
      const zero = String.raw`\u200B`;
      expect(quotedOf("10.0.0.5\u200b" + "x".repeat(700)), "near its start").to.equal(`10.0.0.5${zero}${"x".repeat(56)}…`);
      expect(quotedOf("x".repeat(700) + "\u200b.5"), "at its end").to.equal(`…${"x".repeat(30)}${zero}.5`);
      expect(quotedOf("x".repeat(400) + "\u200b".repeat(300)), "in the middle").to.equal(`…${"x".repeat(30)}${zero.repeat(6)}…`);
      expect(quotedOf("a".repeat(200) + " " + "b".repeat(200)), "a space").to.equal(`…${"a".repeat(30)} ${"b".repeat(39)}…`);
      expect(quotedOf("\u{1f468}".repeat(100) + "\u200b" + "\u{1f468}".repeat(100))).to.equal(`…${"\u{1f468}".repeat(30)}${zero}${"\u{1f468}".repeat(2)}…`);
      expect(quotedOf("x".repeat(61) + "\u{e0020}"), "as long as is quoted").to.equal("x".repeat(61) + String.raw`\u{E0020}`);
    });

    it("an IPv6 address is refused with the OSC bridge on (IPv4 sockets), new only", () => {
      const v6 = { ...stored(), bridgeBindAddress: "fd00::5" };
      const err = thrown(() => validateConfigChange(stored(), v6, null));
      expect(refusedFields(err)).to.deep.equal(["bridgeBindAddress"]);
      expect((err as Error).message).to.match(/is an IPv6 address/);
      expect(() => validateConfigChange(v6, { ...v6, showMode: true }, null)).to.not.throw();
      expect(() => validateConfigChange(stored(), { ...v6, bridgeOsc: false }, null)).to.not.throw();
    });
  });

  describe("every refusal in one answer", () => {
    it("validateConfigChange lists each setting it refuses (a new bad host and a meter port clash)", () => {
      const err = thrown(() => validateConfigChange(stored(), { ...stored(), host: "::1", meterUdpPort: 8947 }, null));
      expect(err).to.be.instanceOf(WingConfigValueError);
      expect(refusedFields(err)).to.deep.equal(["host", "meterUdpPort"]);
      // The message as before, one "field: why" per setting, "; " between them.
      expect((err as Error).message).to.match(/^host: host "::1" is an IPv6 address.*; meterUdpPort: UDP port 8947/);
    });

    it("a host the schema refuses no longer hides a bridge port on the console's own (review case: two Saves)", () => {
      const err = thrown(() => parseConfigChange(stored(), { ...stored(), host: "bad host!", bridgeOscPort: 8941 }, null));
      expect(err).to.be.instanceOf(z.ZodError);
      expect(refusedFields(err)).to.deep.equal(["host", "bridgeOscPort"]);
      expect(statusOf(err).message).to.match(/^host: host must not contain spaces.*; bridgeOscPort: The console runs on this machine and already uses port 8941/);
    });

    it("a value the schema refuses no longer hides a check beyond the schema", () => {
      const err = thrown(() => parseConfigChange(stored(), { ...stored(), oscPort: 0, meterUdpPort: 8947 }, null));
      expect(refusedFields(err)).to.deep.equal(["oscPort", "meterUdpPort"]);
    });

    // Review of 344a933: the checks beyond the schema ran over the saved port, and refused another setting
    // sent for a clash with it, a port the client was replacing.
    it("a port the schema refuses is not judged as saved: no clash with a value the client did not send", () => {
      const fields = (change: object): string[] => refusedFields(thrown(() => parseConfigChange(stored(), { ...stored(), ...change }, null)));
      expect(fields({ bridgeOscPort: "abc", meterUdpPort: 8947 })).to.deep.equal(["bridgeOscPort"]);
      expect(fields({ meterUdpPort: 0, bridgeOscPort: 8943 })).to.deep.equal(["meterUdpPort"]);
      expect(fields({ oscPort: 70000, bridgeOscPort: 8941 })).to.deep.equal(["oscPort"]);
      const synced = WingConfigSchema.parse({ ...stored(), sync: { peerHost: "127.0.0.1", peerOscPort: 8950 } });
      expect(refusedFields(thrown(() => parseConfigChange(synced, { ...synced, meterUdpPort: 8950, sync: { ...synced.sync, peerOscPort: 0 } }, null)))).to.deep.equal(["sync.peerOscPort"]);
      // Two values sent still clash.
      expect(fields({ bridgeOscPort: "abc", discoveryPort: 8951, meterUdpPort: 8951 })).to.deep.equal(["bridgeOscPort", "meterUdpPort"]);
    });

    it("the port put in place of a refused one is nobody's: not another setting's, nor this server's own HTTP port", () => {
      const saved = { ...stored(), oscPort: 65534 };
      const put = (http: { port: number; host: string } | null) => withRefusedPutBack({ ...saved, bridgeNativePort: 0 }, saved, [["bridgeNativePort"]], null, http).bridgeNativePort;
      expect(put(null)).to.equal(65535);
      expect(put({ port: 65535, host: "" })).to.equal(65533);
    });

    it("a refusal resting on the host as saved says so, and only that one", () => {
      const err = thrown(() => parseConfigChange(stored(), { ...stored(), host: "bad host!", bridgeOscPort: 8941, bridgeNative: true, bridgeDiscovery: true, bridgeNativePort: 8952, meterUdpPort: 8952 }, null));
      const messages = Object.fromEntries((err as z.ZodError).issues.map((i) => [i.path.join("."), i.message]));
      expect(messages.bridgeOscPort).to.match(/already uses port 8941: .* \(Judged with the console's host as currently saved, "127\.0\.0\.1": the new one is refused\.\)$/);
      expect(messages.meterUdpPort).to.match(/^UDP port 8952 is both/).and.not.match(/currently saved/);
    });

    it("a schema refusal alone reads as before", () => {
      const err = thrown(() => parseConfigChange(stored(), { ...stored(), oscPort: 0 }, null));
      expect(refusedFields(err)).to.deep.equal(["oscPort"]);
      expect(statusOf(err).message).to.equal("oscPort: oscPort must be an integer between 1 and 65535 (got 0).");
    });

    // Review of 77e3487: the whole `sync` section was put back as saved, hiding the clash on its port.
    it("a sync setting the schema refuses does not hide a clash on another of the section", () => {
      const synced = WingConfigSchema.parse({ ...stored(), sync: { peerHost: "127.0.0.1", peerOscPort: 8950 } });
      const err = thrown(() => parseConfigChange(synced, { ...synced, sync: { ...synced.sync, scopes: [], peerOscPort: 8943 } }, null));
      expect(refusedFields(err)).to.deep.equal(["sync.scopes", "sync.peerOscPort"]);
    });

    it("what the schema refuses only once the first refusals are out does not hide the checks beyond it", () => {
      // The bad host hides the bridge port on the console's own, which hides nothing more now.
      const err = thrown(() => parseConfigChange(stored(), { ...stored(), host: "bad host!", bridgeOscPort: 8941, meterUdpPort: 8940 }, null));
      expect(refusedFields(err)).to.deep.equal(["host", "bridgeOscPort", "meterUdpPort"]);
    });

    // UI review of 77e3487: patchConfig parsed the config itself, before parseConfigChange could.
    it("the Config tab's PATCH answers them all: a bad host and two port conflicts in one Save", async () => {
      let config: unknown = { ...stored(), warmCacheOnConnect: false, bridgeEnabled: false };
      const plugin = new WingPlugin({ get: () => config, set: async (c: unknown) => void (config = c) }, new EventBus());
      const original = console.error;
      console.error = () => {};
      try {
        await plugin.start();
        const err = await plugin
          .patchConfig([
            { path: ["host"], value: "bad host!" },
            { path: ["meterUdpPort"], value: 8941 },
            { path: ["bridgeOscPort"], value: 8941 },
            { path: ["bridgeEnabled"], value: true },
          ])
          .then(
            () => null,
            (e: unknown) => e as { status: number; details: { errors?: { field: string }[] } },
          );
        expect(err?.status).to.equal(422);
        expect(err?.details.errors?.map((e) => e.field)).to.deep.equal(["host", "bridgeOscPort", "meterUdpPort"]);
        expect(config).to.deep.include({ host: "127.0.0.1", bridgeOscPort: 8947 });
      } finally {
        await plugin.stop();
        console.error = original;
      }
    });

    it("the plugin's save answers them all in one 422 with errors[]", async () => {
      let config: unknown = { ...stored(), warmCacheOnConnect: false, host: "" };
      const plugin = new WingPlugin({ get: () => config, set: async (c: unknown) => void (config = c) }, new EventBus());
      const original = console.error;
      console.error = () => {};
      try {
        await plugin.start();
        const err = await plugin.setConfig({ ...(config as WingConfig), host: "a..b", oscPort: 70000 }).then(
          () => null,
          (e: unknown) => e,
        );
        const refusal = plugin.configRefusal(err);
        expect(refusal?.status).to.equal(422);
        const errors = refusal?.details.errors as { field: string }[] | undefined;
        expect(errors?.map((e) => e.field)).to.deep.equal(["oscPort", "host"]);
      } finally {
        await plugin.stop();
        console.error = original;
      }
    });
  });

  describe("the meter client unable to listen", () => {
    let plugin: WingPlugin | null = null;
    let udp: dgram.Socket | null = null;
    let tcp: net.Server | null = null;
    const accepted = new Set<net.Socket>();
    const original = console.error;
    afterEach(async () => {
      await plugin?.stop();
      plugin = null;
      udp?.close();
      udp = null;
      for (const socket of accepted) {
        socket.destroy();
      }
      accepted.clear();
      await new Promise<void>((resolve) => (tcp ? tcp.close(() => resolve()) : resolve()));
      tcp = null;
      console.error = original;
    });

    it("is said in words in the health (the banner), not only as 'Meter client is reconnecting'", async () => {
      console.error = () => {};
      // The console's native port (accepts the meter connection), and the meter listen port held.
      const server = net.createServer((socket) => {
        accepted.add(socket);
        socket.on("error", () => undefined);
      });
      tcp = server;
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
      const tcpPort = (server.address() as net.AddressInfo).port;
      const held = dgram.createSocket("udp4");
      udp = held;
      await new Promise<void>((resolve) => held.bind(0, () => resolve()));
      const udpPort = held.address().port;
      let config: unknown = { host: "127.0.0.1", oscPort: 1, warmCacheOnConnect: false, meterTcpPort: tcpPort, meterUdpPort: udpPort };
      plugin = new WingPlugin({ get: () => config, set: async (c: unknown) => void (config = c) }, new EventBus());
      await plugin.start();
      const deadline = Date.now() + 3_000;
      let said: unknown;
      while (Date.now() < deadline) {
        said = (await plugin.getHealth()).detail?.meterListenError;
        if (said !== undefined) {
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(said).to.equal(`Meters are not received: this server cannot listen on UDP port ${udpPort} (Meter UDP port): another program, or another listener of this server, already uses it. Pick another meter UDP port in the Config tab.`);
    });
  });
});

// Review of 77e3487: the Bridge and Sync routes turned the schema's refusal into a message alone, so a
// client had to cut it up to know which setting to mark; the bridge's dry run stopped at the first.
describe("errors[] on the Bridge and Sync paths' refusals", () => {
  const base = (): WingConfig => WingConfigSchema.parse({ host: "127.0.0.1", oscPort: 8941, discoveryPort: 8940, meterUdpPort: 8943, bridgeOsc: true, warmCacheOnConnect: false });
  async function withCtx(run: (ctx: WingPluginContext) => Promise<void>): Promise<void> {
    let config: unknown = base();
    const plugin = new WingPlugin({ get: () => config, set: async (c: unknown) => void (config = c) }, new EventBus());
    const original = console.error;
    console.error = () => {};
    try {
      await plugin.start();
      await run((plugin as unknown as { buildContext(): WingPluginContext }).buildContext());
    } finally {
      await plugin.stop();
      console.error = original;
    }
  }
  const refusal = (run: () => Promise<unknown>): Promise<unknown> => run().then(() => null, (err: unknown) => err);

  it("a bridge dry run and the save list the same settings, the ones beyond the schema included", async () => {
    await withCtx(async (ctx) => {
      // The native port on the console's own (the schema), the OSC port on the meter's (beyond it).
      const change = { enabled: true, native: true, discovery: true, nativePort: 8941, oscPort: 8943 };
      for (const dryRun of [true, false]) {
        const err = await refusal(() => configureBridge(ctx, { ...change, dryRun }));
        expect(statusOf(err).status, `dryRun ${dryRun}`).to.equal(422);
        expect(refusedFields(err), `dryRun ${dryRun}`).to.deep.equal(["bridgeNativePort", "bridgeOscPort"]);
      }
    });
  });

  it("a port taken by another program, found by the dry run", async () => {
    const held = dgram.createSocket("udp4");
    await new Promise<void>((resolve) => held.bind(0, () => resolve()));
    try {
      await withCtx(async (ctx) => {
        const err = await refusal(() => configureBridge(ctx, { enabled: true, oscPort: held.address().port, dryRun: true }));
        expect(refusedFields(err)).to.deep.equal(["bridgeOscPort"]);
        expect((err as Error).message).to.match(/^bridgeOscPort: the OSC bridge would not listen/);
      });
    } finally {
      await new Promise<void>((resolve) => held.close(() => resolve()));
    }
  });

  it("the sync settings: the schema's, and a malformed host by its field", async () => {
    await withCtx(async (ctx) => {
      expect(refusedFields(thrown(() => validateSyncConfig(ctx, { ...defaultSyncConfig(), peerOscPort: 0 })))).to.deep.equal(["peerOscPort"]);
      const err = thrown(() => validateSyncConfig(ctx, { ...defaultSyncConfig(), peerHost: "a..b" }));
      expect(refusedFields(err)).to.deep.equal(["peerHost"]);
      expect((err as Error).message).to.match(/^peerHost: peerHost "a..b" is not a valid hostname/);
    });
  });
});
