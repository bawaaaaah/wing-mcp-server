// The Bridge tab asks the server whether it would take a new port (passesCheck): a dry run, nothing
// saved, and only a refusal reads as "no".

import { expect } from "chai";
import { loadDashboard } from "./render-dashboard.js";

type Configure = { mutateAsync: (request: Record<string, unknown>) => Promise<unknown> };
type PassesCheck = (configure: Configure, change: { oscPort?: number; nativePort?: number }) => Promise<boolean>;

describe("Bridge tab: passesCheck", () => {
  let passesCheck: PassesCheck;
  before(async () => {
    ({ passesCheck } = await loadDashboard<{ passesCheck: PassesCheck }>("pages/WingBridgeTab.js"));
  });

  it("sends the change as a dry run, and says yes when the server takes it", async () => {
    const sent: Record<string, unknown>[] = [];
    const ok = await passesCheck({ mutateAsync: async (request) => void sent.push(request) }, { nativePort: 3222 });
    expect(ok).to.equal(true);
    expect(sent).to.deep.equal([{ nativePort: 3222, dryRun: true }]);
  });

  it("says no when the server refuses it (the refusal stays in the mutation, shown by its field)", async () => {
    const ok = await passesCheck(
      {
        mutateAsync: async () => {
          throw new Error("bridgeOscPort: the OSC bridge would not listen: port 2223 is already in use");
        },
      },
      { oscPort: 2223 },
    );
    expect(ok).to.equal(false);
  });
});
