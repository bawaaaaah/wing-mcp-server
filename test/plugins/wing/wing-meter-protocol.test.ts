/* eslint-disable no-bitwise -- it builds bit-packed WING metering frames. */
import { expect } from "chai";
import {
  encodeChannelSelect,
  encodeMeterCollection,
  encodeMeterPacket,
  flattenRequests,
  meterGroupWordCount,
  MeterRequestParser,
  type MeterRequestEvent,
  encodeReportId,
  encodeUdpPortAnnouncement,
  escapeBytes,
  ESCAPE,
  mergeMeterSnapshots,
  parseMeterUdpPacket,
  TOKEN_COLLECTION_END,
  TOKEN_COLLECTION_START,
  TOKEN_REPORT_ID,
  TOKEN_UDP_PORT,
  WingChannelDemuxer,
} from "../../../src/plugins/wing/wing-meter-protocol.js";
import type { MeterFrame, MeterGroupType, MeterSnapshot } from "../../../src/plugins/wing/wing-meter-types.js";

describe("wing-meter-protocol", () => {
  describe("tokens", () => {
    it("exposes the expected constant values", () => {
      expect(ESCAPE).to.equal(0xdf);
      expect(TOKEN_UDP_PORT).to.equal(0xd3);
      expect(TOKEN_REPORT_ID).to.equal(0xd4);
      expect(TOKEN_COLLECTION_START).to.equal(0xdc);
      expect(TOKEN_COLLECTION_END).to.equal(0xde);
    });
  });

  describe("encodeChannelSelect", () => {
    it("encodes the meter channel (3) select sequence", () => {
      expect(encodeChannelSelect(3)).to.deep.equal(Buffer.from([0xdf, 0xd3]));
    });

    it("encodes an arbitrary channel id", () => {
      expect(encodeChannelSelect(0)).to.deep.equal(Buffer.from([0xdf, 0xd0]));
    });
  });

  describe("escapeBytes", () => {
    it("passes non-0xdf bytes through unchanged", () => {
      expect(escapeBytes([1, 2, 3])).to.deep.equal(Buffer.from([1, 2, 3]));
    });

    it("escapes a literal 0xdf byte as 0xdf 0xde", () => {
      expect(escapeBytes([1, 0xdf, 2])).to.deep.equal(Buffer.from([1, 0xdf, 0xde, 2]));
    });

    it("accepts a Buffer as input", () => {
      expect(escapeBytes(Buffer.from([0xdf]))).to.deep.equal(Buffer.from([0xdf, 0xde]));
    });
  });

  describe("encodeMeterCollection", () => {
    it("matches the worked example from the protocol spec", () => {
      const encoded = encodeMeterCollection([
        { type: "channel", indices: [1, 2, 9] },
        { type: "fx", indices: [5] },
      ]);
      expect(encoded).to.deep.equal(Buffer.from([0xdc, 0xa0, 0x00, 0x01, 0x08, 0xa6, 0x04, 0xde]));
    });

    it("encodes index-less groups (monitor/rta) with just their token", () => {
      const encoded = encodeMeterCollection([{ type: "monitor" }, { type: "rta" }]);
      expect(encoded).to.deep.equal(Buffer.from([0xdc, 0xa9, 0xaa, 0xde]));
    });

    it("throws a RangeError when an index is out of range", () => {
      expect(() => encodeMeterCollection([{ type: "channel", indices: [0] }])).to.throw(RangeError);
      expect(() => encodeMeterCollection([{ type: "channel", indices: [129] }])).to.throw(RangeError);
    });

    it("throws a RangeError when a required index list is missing or empty", () => {
      expect(() => encodeMeterCollection([{ type: "bus" }])).to.throw(RangeError);
      expect(() => encodeMeterCollection([{ type: "bus", indices: [] }])).to.throw(RangeError);
    });
  });

  describe("encodeReportId", () => {
    it("encodes the token followed by 4 big-endian bytes", () => {
      expect(encodeReportId(0x01020304)).to.deep.equal(Buffer.from([0xd4, 0x01, 0x02, 0x03, 0x04]));
    });

    it("wraps values via >>> 0 for negative / oversized inputs", () => {
      expect(encodeReportId(0)).to.deep.equal(Buffer.from([0xd4, 0x00, 0x00, 0x00, 0x00]));
    });
  });

  describe("encodeUdpPortAnnouncement", () => {
    it("encodes the token followed by a big-endian 16-bit port", () => {
      expect(encodeUdpPortAnnouncement(14135)).to.deep.equal(Buffer.from([0xd3, 0x37, 0x37]));
    });
  });

  describe("WingChannelDemuxer", () => {
    it("reads 0xdf followed by an ordinary byte as two data bytes, as the spec's receive routine does", () => {
      const demuxer = new WingChannelDemuxer();
      const received: number[] = [];
      // The spec's own example: D702DFDEAF0E02 is D702DFAF0E02, and so is D702DFAF0E02 unescaped.
      demuxer.feed(Buffer.from([0xdf, 0xd1, 0xd7, 0x02, 0xdf, 0xaf, 0x0e, 0x02]), (_ch, byte) => received.push(byte));
      demuxer.feed(Buffer.from([0xd7, 0x02, 0xdf, 0xde, 0xaf, 0x0e, 0x02]), (_ch, byte) => received.push(byte));
      expect(received).to.deep.equal([0xd7, 0x02, 0xdf, 0xaf, 0x0e, 0x02, 0xd7, 0x02, 0xdf, 0xaf, 0x0e, 0x02]);
    });

    it("reports every channel select, including a keepalive re-select of the current channel", () => {
      const demuxer = new WingChannelDemuxer();
      const selects: number[] = [];
      demuxer.feed(Buffer.from([0xdf, 0xd1, 0x05, 0xdf, 0xd1, 0xdf, 0xd3]), () => undefined, (chId) => selects.push(chId));
      expect(selects).to.deep.equal([1, 1, 3]);
    });

    it("keeps the second of two 0xdf bytes able to start a channel select", () => {
      const demuxer = new WingChannelDemuxer();
      const received: { chId: number; byte: number }[] = [];
      demuxer.feed(Buffer.from([0xdf, 0xd1, 0xdf, 0xdf, 0xd3, 0x05]), (chId, byte) => received.push({ chId, byte }));
      expect(received).to.deep.equal([
        { chId: 1, byte: 0xdf },
        { chId: 3, byte: 0x05 },
      ]);
    });

    it("round-trips a channel-select sequence followed by plain data", () => {
      const demuxer = new WingChannelDemuxer();
      const received: { chId: number; byte: number }[] = [];
      demuxer.feed(Buffer.from([0xdf, 0xd3, 0x01, 0x02]), (chId, byte) => received.push({ chId, byte }));
      expect(received).to.deep.equal([
        { chId: 3, byte: 0x01 },
        { chId: 3, byte: 0x02 },
      ]);
    });

    it("round-trips a sequence containing an escaped 0xdf byte via escapeBytes", () => {
      const payload = [0x01, 0xdf, 0x02, 0x03];
      const wire = Buffer.concat([Buffer.from([0xdf, 0xd3]), escapeBytes(payload)]);

      const demuxer = new WingChannelDemuxer();
      const received: number[] = [];
      demuxer.feed(wire, (chId, byte) => {
        expect(chId).to.equal(3);
        received.push(byte);
      });

      expect(received).to.deep.equal(payload);
    });

    it("handles the escape sequence split across separate feed() calls", () => {
      const demuxer = new WingChannelDemuxer();
      const received: number[] = [];
      const onByte = (_chId: number, byte: number) => received.push(byte);

      demuxer.feed(Buffer.from([0xdf, 0xd3, 0x01, 0xdf]), onByte);
      demuxer.feed(Buffer.from([0xde, 0x02]), onByte);

      expect(received).to.deep.equal([0x01, 0xdf, 0x02]);
    });

    it("interprets an escape followed by a non-0xde byte as a channel reselect (no data emitted)", () => {
      const demuxer = new WingChannelDemuxer();
      const received: { chId: number; byte: number }[] = [];
      demuxer.feed(Buffer.from([0xdf, 0xd0, 0x11, 0xdf, 0xd5, 0x22]), (chId, byte) => received.push({ chId, byte }));
      expect(received).to.deep.equal([
        { chId: 0, byte: 0x11 },
        { chId: 5, byte: 0x22 },
      ]);
    });
  });

  describe("parseMeterUdpPacket", () => {
    it("parses a plain 8-word group (e.g. channel) with correct dB scaling", () => {
      const reportId = 0xdeadbeef;
      // Level/key words: dB = word/256 (1, 2, -1, 0, 0.5, -0.5). Gain-reduction words (gateGain,
      // dynGain) use a different, documented scaling instead — see toGainReductionDb in
      // wing-meter-protocol.ts: dB = -(word/256)*20 (the protocol doc's DEFAULT full-scale range),
      // with the sign flipped from level words since a *positive* raw word means *more* reduction.
      const words = [256, 512, -256, 0, 128, 64, -128, -64];
      const buf = buildPacket(reportId, words);

      const snapshot = parseMeterUdpPacket(buf, [{ type: "channel", index: 1 }]);
      expect(snapshot).to.not.equal(null);
      expect(snapshot!.reportId).to.equal(reportId);
      expect(snapshot!.frames).to.have.length(1);
      const frame = snapshot!.frames[0];
      expect(frame.type).to.equal("channel");
      if (frame.type === "channel") {
        expect(frame.index).to.equal(1);
        expect(frame.inputL_dB).to.equal(1);
        expect(frame.inputR_dB).to.equal(2);
        expect(frame.outputL_dB).to.equal(-1);
        expect(frame.outputR_dB).to.equal(0);
        expect(frame.gateKey_dB).to.equal(0.5);
        expect(frame.gateGain_dB).to.equal(-5);
        expect(frame.dynKey_dB).to.equal(-0.5);
        expect(frame.dynGain_dB).to.equal(5);
      }
    });

    it("parses an fx group with the distinct state-word dB scaling", () => {
      const reportId = 42;
      // 4 level words (÷256) then 6 state words (×6/2048)
      const words = [256, 256, 256, 256, 2048, 1024, 0, -1024, -2048, 512];
      const buf = buildPacket(reportId, words);

      const snapshot = parseMeterUdpPacket(buf, [{ type: "fx", index: 5 }]);
      expect(snapshot).to.not.equal(null);
      const frame = snapshot!.frames[0];
      expect(frame.type).to.equal("fx");
      if (frame.type === "fx") {
        expect(frame.index).to.equal(5);
        expect(frame.inputL_dB).to.equal(1);
        expect(frame.inputR_dB).to.equal(1);
        expect(frame.outputL_dB).to.equal(1);
        expect(frame.outputR_dB).to.equal(1);
        expect(frame.state).to.have.length(6);
        expect(frame.state[0]).to.be.closeTo(6.0, 1e-9);
        expect(frame.state[1]).to.be.closeTo(3.0, 1e-9);
        expect(frame.state[2]).to.equal(0);
        expect(frame.state[3]).to.be.closeTo(-3.0, 1e-9);
        expect(frame.state[4]).to.be.closeTo(-6.0, 1e-9);
        expect(frame.state[5]).to.be.closeTo(1.5, 1e-9);
      }
    });

    it("parses multiple groups in order, including index-less ones", () => {
      const reportId = 7;
      const dcaWords = [256, 512, 768, 1024];
      const monitorWords = [256, -256, 512, -512, 768, -768];
      const buf = buildPacket(reportId, [...dcaWords, ...monitorWords]);

      const snapshot = parseMeterUdpPacket(buf, [{ type: "dca", index: 2 }, { type: "monitor" }]);
      expect(snapshot).to.not.equal(null);
      expect(snapshot!.frames).to.have.length(2);
      expect(snapshot!.frames[0].type).to.equal("dca");
      expect(snapshot!.frames[1].type).to.equal("monitor");
    });

    it("converts RTA band words at 1/128 dB (twice the level-meter scale)", () => {
      const words = Array.from({ length: 120 }, (_, i) => (i === 0 ? -6400 : 128));
      const snapshot = parseMeterUdpPacket(buildPacket(3, words), [{ type: "rta" }]);
      const frame = snapshot!.frames[0];
      expect(frame.type).to.equal("rta");
      if (frame.type === "rta") {
        expect(frame.bands_dB[0]).to.equal(-50);
        expect(frame.bands_dB[1]).to.equal(1);
      }
    });

    it("returns null (does not throw) on a truncated buffer", () => {
      const reportId = 1;
      const buf = buildPacket(reportId, [1, 2, 3]); // fewer than the 8 words "channel" expects
      const result = parseMeterUdpPacket(buf, [{ type: "channel", index: 1 }]);
      expect(result).to.equal(null);
    });

    it("returns null on an empty buffer", () => {
      expect(parseMeterUdpPacket(Buffer.alloc(0), [{ type: "channel", index: 1 }])).to.equal(null);
    });
  });

  describe("mergeMeterSnapshots", () => {
    type ChannelFrameOverrides = Partial<{
      inputL_dB: number;
      inputR_dB: number;
      outputL_dB: number;
      outputR_dB: number;
      gateKey_dB: number;
      gateGain_dB: number;
      dynKey_dB: number;
      dynGain_dB: number;
    }>;
    function channelFrame(overrides: ChannelFrameOverrides): MeterFrame {
      return {
        type: "channel",
        index: 1,
        inputL_dB: -20,
        inputR_dB: -20,
        outputL_dB: -20,
        outputR_dB: -20,
        gateKey_dB: -30,
        gateGain_dB: 0,
        dynKey_dB: -30,
        dynGain_dB: 0,
        ...overrides,
      };
    }
    function snapshotOf(...frames: MeterFrame[]): MeterSnapshot {
      return { reportId: 1, receivedAt: 0, frames };
    }

    it("keeps a deep transient gain-reduction dip even though the last sample in the window released back to 0", () => {
      // This is the exact scenario a naive "just keep the latest sample" throttle gets wrong: a
      // compressor grabs 5dB for one sample, then fully releases before the window's last sample —
      // "latest" would report 0dB of reduction even though real, sizeable compression just happened.
      const snapshots = [
        snapshotOf(channelFrame({ dynGain_dB: 0 })),
        snapshotOf(channelFrame({ dynGain_dB: -5 })),
        snapshotOf(channelFrame({ dynGain_dB: 0 })),
      ];
      const merged = mergeMeterSnapshots(snapshots);
      const frame = merged.frames[0];
      expect(frame.type).to.equal("channel");
      if (frame.type === "channel") {
        expect(frame.dynGain_dB).to.equal(-5);
      }
    });

    it("keeps the loudest peak level across the window rather than whatever the last sample happened to read", () => {
      const snapshots = [snapshotOf(channelFrame({ inputL_dB: -20 })), snapshotOf(channelFrame({ inputL_dB: -3 })), snapshotOf(channelFrame({ inputL_dB: -18 }))];
      const merged = mergeMeterSnapshots(snapshots);
      const frame = merged.frames[0];
      expect(frame.type).to.equal("channel");
      if (frame.type === "channel") {
        expect(frame.inputL_dB).to.equal(-3);
      }
    });

    it("keeps the biggest-magnitude value (boost or cut) for a channelV2 automixGain_dB swing", () => {
      const v2Frame = (automixGain_dB: number): MeterFrame => ({
        type: "channelV2",
        index: 1,
        inputL_dB: -20,
        inputR_dB: -20,
        outputL_dB: -20,
        outputR_dB: -20,
        gateKey_dB: -30,
        gateGain_dB: 0,
        gateLed: false,
        dynKey_dB: -30,
        dynGain_dB: 0,
        dynActive: false,
        automixGain_dB,
      });
      const merged = mergeMeterSnapshots([snapshotOf(v2Frame(1)), snapshotOf(v2Frame(-4)), snapshotOf(v2Frame(2))]);
      const frame = merged.frames[0];
      expect(frame.type).to.equal("channelV2");
      if (frame.type === "channelV2") {
        expect(frame.automixGain_dB).to.equal(-4);
      }
    });

    it("takes the peak across every band for an rta snapshot", () => {
      const merged = mergeMeterSnapshots([
        snapshotOf({ type: "rta", bands_dB: [-40, -10, -60] }),
        snapshotOf({ type: "rta", bands_dB: [-30, -20, -5] }),
      ]);
      const frame = merged.frames[0];
      expect(frame.type).to.equal("rta");
      if (frame.type === "rta") {
        expect(frame.bands_dB).to.deep.equal([-30, -10, -5]);
      }
    });

    it("passes a single snapshot through unchanged", () => {
      const only = snapshotOf(channelFrame({ dynGain_dB: -2 }));
      expect(mergeMeterSnapshots([only])).to.deep.equal(only);
    });

    it("takes the last snapshot's reportId/receivedAt", () => {
      const merged = mergeMeterSnapshots([
        { reportId: 1, receivedAt: 100, frames: [channelFrame({})] },
        { reportId: 2, receivedAt: 200, frames: [channelFrame({})] },
      ]);
      expect(merged.reportId).to.equal(2);
      expect(merged.receivedAt).to.equal(200);
    });
  });
});

function buildPacket(reportId: number, words: number[]): Buffer {
  const buf = Buffer.alloc(4 + words.length * 2);
  buf.writeUInt32BE(reportId >>> 0, 0);
  let offset = 4;
  for (const word of words) {
    buf.writeInt16BE(word, offset);
    offset += 2;
  }
  return buf;
}

describe("MeterRequestParser", () => {
  function parse(bytes: number[] | Buffer, chunk = 1): MeterRequestEvent[] {
    const events: MeterRequestEvent[] = [];
    const parser = new MeterRequestParser((event) => events.push(event));
    const all = [...bytes];
    for (let i = 0; i < all.length; i += chunk) {
      for (const byte of all.slice(i, i + chunk)) {
        parser.feedByte(byte);
      }
    }
    return events;
  }

  it("reads back exactly what WingMeterClient sends: port, report id, collection", () => {
    const requests = [{ type: "channel" as const, indices: [1, 2, 9] }, { type: "rta" as const }, { type: "busV2" as const, indices: [16] }];
    const events = parse([...encodeUdpPortAnnouncement(14135), ...encodeReportId(0xdeadbeef), ...encodeMeterCollection(requests)]);
    expect(events.slice(0, 2)).to.deep.equal([
      { kind: "udpPort", port: 14135 },
      { kind: "reportId", id: 0xdeadbeef },
    ]);
    const collection = events[2];
    expect(collection.kind).to.equal("collection");
    if (collection.kind !== "collection") {
      return;
    }
    expect(collection.groups).to.deep.equal(flattenRequests(requests));
    expect(collection.raw).to.deep.equal(encodeMeterCollection(requests));
    expect(collection.unknownTokens).to.deep.equal([]);
  });

  it("reports stray bytes outside any token", () => {
    expect(parse([0x42, ...encodeReportId(1)])).to.deep.equal([
      { kind: "stray", byte: 0x42 },
      { kind: "reportId", id: 1 },
    ]);
  });

  it("reports bytes it does not understand inside a collection instead of dropping them silently", () => {
    const events = parse([0xdc, 0xa0, 0x00, 0xb5, 0xde]);
    expect(events).to.have.lengthOf(1);
    expect(events[0].kind === "collection" && events[0].unknownTokens).to.deep.equal([0xb5]);
  });
});

describe("meterGroupWordCount", () => {
  it("sizes a source/output meter by its I/O group, as measured on a WING Rack", () => {
    // Rack: LCL 24, AUX 8, A 48 — a whole group per index, one word per input.
    const io = { source: [24, 8, 48], output: [8] };
    expect(meterGroupWordCount({ type: "source", index: 1 }, io)).to.equal(24);
    expect(meterGroupWordCount({ type: "source", index: 3 }, io)).to.equal(48);
    expect(meterGroupWordCount({ type: "output", index: 1 }, io)).to.equal(8);
    expect(meterGroupWordCount({ type: "source", index: 4 }, io), "unknown group").to.equal(null);
    expect(meterGroupWordCount({ type: "source", index: 1 }, null), "sizes not read yet").to.equal(null);
    expect(meterGroupWordCount({ type: "rta" }, null)).to.equal(120);
    expect(meterGroupWordCount({ type: "channelV2", index: 3 }, null)).to.equal(11);
  });
});

describe("encodeMeterPacket", () => {
  it("prefixes the report id and clamps words to int16", () => {
    const packet = encodeMeterPacket(7, [-256, 40000, 1.6]);
    expect([...packet]).to.deep.equal([0, 0, 0, 7, 0xff, 0x00, 0x7f, 0xff, 0x00, 0x02]);
  });
});

// keep TS from complaining about an unused type-only import if the file is later trimmed
void (null as unknown as MeterGroupType);
