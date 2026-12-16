// Layout rules from the UI review that no render test can see (static markup has no layout): checked
// on the stylesheet itself, so removing one fails here before it shows on a tablet.

import { expect } from "chai";
import fs from "node:fs";

const css = fs.readFileSync(new URL("../../web/src/styles.css", import.meta.url), "utf8");

/** The body of the first @media block whose condition contains `condition` and whose body contains `marker`. */
function mediaBlock(condition: string, marker: string): string {
  let from = 0;
  for (;;) {
    const at = css.indexOf("@media", from);
    if (at === -1) {
      return "";
    }
    const open = css.indexOf("{", at);
    let depth = 1;
    let i = open + 1;
    while (depth > 0 && i < css.length) {
      if (css[i] === "{") {
        depth++;
      } else if (css[i] === "}") {
        depth--;
      }
      i++;
    }
    const head = css.slice(at, open);
    const body = css.slice(open + 1, i - 1);
    if (head.includes(condition) && body.includes(marker)) {
      return body;
    }
    from = i;
  }
}

describe("stylesheet rules (UI review)", () => {
  // UI review of 5d5afe7..6e471ee: the Patch tab's "Saved presets" select, as wide as a 60-character
  // name, overflowed a 580px card on a phone.
  it("the preset select shrinks to its row (a long name cut with an ellipsis), the row to the card", () => {
    expect(css).to.match(/\.patch-presets__row \{[^}]*min-width: 0;[^}]*max-width: 100%;/);
    expect(css).to.match(/\.patch-presets__row > select,\s*\.patch-presets__row > input \{[^}]*min-width: 0;[^}]*max-width: 100%;[^}]*text-overflow: ellipsis;/);
  });

  // UI review of c543a94..d110e4e: "Replace the preset “ Old ”?" showed " Old " as "Old": two presets
  // that differ by their spaces read the same in the question.
  it("a dialog's title keeps the spaces of a name it quotes", () => {
    expect(css).to.match(/\.confirm-dialog__title \{[^}]*white-space: pre-wrap;/);
  });

  it("hides the Sync bar's spacer when the bar is one row on a landscape tablet", () => {
    const block = mediaBlock("orientation: landscape", ".sync-actions__row");
    expect(block).to.match(/\.sync-actions__spacer\s*\{\s*display:\s*none;/);
  });

  it("hides the empty failure line even where the landscape bar makes every line a flex item", () => {
    // :not(:has(*)) adds no specificity: a bare .sync-bar__alert rule loses to the landscape .sync-bar__line
    // { display: flex } and the empty line takes half the row beside the buttons.
    expect(css).to.match(/\.sync-bar__line\.sync-bar__alert:not\(:has\(\*\)\)\s*\{\s*display:\s*none;/);
  });

  it("keeps the landscape Sync bar's summary on one line, cut with an ellipsis (a failure still wraps)", () => {
    const block = mediaBlock("orientation: landscape", ".sync-actions__row");
    expect(block).to.match(/\.sync-bar__line:not\(\.sync-bar__alert\) \.sync-bar__text \{[^}]*text-overflow: ellipsis;[^}]*white-space: nowrap;/);
  });

  it("gives the phone consoles table's first column one width in every row (a minimum it can grow past)", () => {
    const block = mediaBlock("max-width: 600px", ".bridge-tables tr");
    expect(block).to.match(/\.bridge-tables tr \{[^}]*grid-template-columns: minmax\(\d+(\.\d+)?rem, max-content\) minmax\(0, 1fr\) auto;/);
  });

  it("lets a bridge port or name field shrink beside its button, and a config group within a phone", () => {
    expect(css).to.match(/\.bridge-port-group > label \{[^}]*min-width: 0;/);
    expect(css).to.match(/\.bridge-port-group > label input \{[^}]*min-width: 0;/);
    expect(css).to.match(/\.json-schema-form__group \{[^}]*min-width: 0;/);
  });

  it("gives the Show mode pill and the brand link a 44 px hit area on touch screens", () => {
    const block = mediaBlock("pointer: coarse", ".status-pill--show::before");
    expect(block).to.include(".layout__brand::before");
    expect(block).to.match(/width:\s*max\(100%,\s*44px\)/).and.match(/height:\s*max\(100%,\s*44px\)/);
  });

  it("ends a console status piece with the separator, never starts one with it; keeps the badge and 'default' together", () => {
    expect(css).to.match(/\.console-state__extra:has\(\+ \.console-state__extra\)::after\s*\{\s*content:\s*" ·";/);
    expect(css).to.match(/\.bridge-tables td:first-child\s*\{\s*white-space:\s*nowrap;/);
  });

  it("keeps a phone strip row's remove button beside the mapping", () => {
    const block = mediaBlock("max-width: 600px", ".sync-row__remove");
    expect(block).to.match(/\.sync-row__main > \.sync-map\s*\{\s*flex:\s*1 1 0;/);
  });

  it("does not stretch a bridge port field across a desktop row", () => {
    const block = mediaBlock("min-width: 601px", ".bridge-port-group");
    expect(block).to.match(/\.bridge-port-group > label\s*\{[^}]*max-width:\s*\d+(\.\d+)?rem;/);
  });
});
