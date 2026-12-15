// Unsaved edits across the app: what "Sign out" asks about, and the browser's prompt not asked again
// once the operator chose to leave in the app's own dialog.

import { expect } from "chai";
import { confirmLeaving, markUnsaved, resetUnsaved, unsavedEdits, warnBeforeUnload } from "../../web/src/components/unsaved.js";

describe("unsaved edits", () => {
  afterEach(() => resetUnsaved());

  it("lists what is unsaved while it is registered, each once", () => {
    expect(unsavedEdits()).to.deep.equal([]);
    const sync = markUnsaved("Sync settings");
    const config = markUnsaved("Config settings");
    const again = markUnsaved("Sync settings");
    expect(unsavedEdits()).to.deep.equal(["Sync settings", "Config settings"]);
    sync();
    expect(unsavedEdits(), "still held by the other holder").to.have.members(["Sync settings", "Config settings"]);
    again();
    config();
    expect(unsavedEdits()).to.deep.equal([]);
  });

  it("the browser's prompt asks until leaving was confirmed in the app", () => {
    let prevented = 0;
    const event = { preventDefault: () => void (prevented += 1) };
    warnBeforeUnload(event);
    expect(prevented).to.equal(1);
    confirmLeaving();
    warnBeforeUnload(event);
    expect(prevented, "not asked twice").to.equal(1);
  });

  it("the browser's prompt stays while another holder still has edits (Sync and Config dirty, Config saved)", () => {
    const page = globalThis as unknown as Record<string, unknown>;
    const listeners = new Set<unknown>();
    const before = { add: page.addEventListener, remove: page.removeEventListener };
    page.addEventListener = (type: string, listener: unknown) => void (type === "beforeunload" && listeners.add(listener));
    page.removeEventListener = (type: string, listener: unknown) => void (type === "beforeunload" && listeners.delete(listener));
    try {
      const sync = markUnsaved("Sync settings");
      const config = markUnsaved("Config settings");
      expect(listeners.size).to.equal(1);
      config();
      expect(listeners.size, "Sync is still unsaved").to.equal(1);
      config();
      expect(listeners.size, "a second call of the same release does nothing").to.equal(1);
      sync();
      expect(listeners.size, "nothing unsaved").to.equal(0);
    } finally {
      page.addEventListener = before.add;
      page.removeEventListener = before.remove;
    }
  });
});
