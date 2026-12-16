// A device profile "Only these strips" with no strip was saved and listed "only nothing" (final UI
// review at 4345fe8): refused (422) when sent new or changed; one stored as it is still saves.

import { expect } from "chai";
import { EventBus } from "../../../src/core/event-bus.js";
import { setBridgeProfiles } from "../../../src/plugins/wing/wing-bridge.js";
import { BridgeProfileSchema, type WingConfig } from "../../../src/plugins/wing/wing-config.js";
import { statusOf } from "../../../src/plugins/wing/wing-error-status.js";
import { WingValueError } from "../../../src/plugins/wing/wing-errors.js";
import { WingPlugin, type WingPluginContext } from "../../../src/plugins/wing/wing-plugin.js";

describe("Bridge profiles: 'Only these strips' with none", () => {
  let plugin: WingPlugin | null = null;
  afterEach(async () => {
    await plugin?.stop();
    plugin = null;
  });

  async function context(profiles: unknown[] = []): Promise<{ ctx: WingPluginContext; stored: () => WingConfig }> {
    let stored: unknown = { host: "", warmCacheOnConnect: false, bridgeProfiles: profiles };
    plugin = new WingPlugin({ get: () => stored, set: async (c: unknown) => void (stored = c) }, new EventBus());
    await plugin.start();
    const ctx = (plugin as unknown as { buildContext(): WingPluginContext }).buildContext();
    return { ctx, stored: () => stored as WingConfig };
  }
  const profile = (allow: number[]) => BridgeProfileSchema.parse({ id: "drums", name: "Drums", mode: "allow", allow: { ch: allow } });

  it("is refused with a value error (422) naming the profile, nothing saved", async () => {
    const { ctx, stored } = await context();
    const err = await Promise.resolve()
      .then(() => setBridgeProfiles(ctx, "upsert", [profile([])]))
      .then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).to.be.instanceOf(WingValueError);
    expect(statusOf(err).status).to.equal(422);
    expect((err as Error).message).to.equal('"Drums": "Only these strips" needs at least one strip; to protect strips instead, use "Extra safe strips".');
    expect(stored().bridgeProfiles).to.deep.equal([]);
  });

  it("saves with a strip; one stored without any still saves when sent back as it is", async () => {
    const { ctx, stored } = await context([profile([])]);
    await setBridgeProfiles(ctx, "replace", [...stored().bridgeProfiles, { ...profile([3]), id: "bass", name: "Bass" }]);
    expect(stored().bridgeProfiles.map((p) => p.id)).to.deep.equal(["drums", "bass"]);
  });
});
