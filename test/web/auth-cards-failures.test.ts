// OAuth clients and passkeys (UI review at 827e518): a revoke or a removal that failed drew the
// server's bare "Internal Server Error" under the table, naming nothing; on a phone the OAuth table
// scrolled sideways with the client's name off-screen.

import { expect } from "chai";
import fs from "node:fs";
import { mountPage, type FakeElement, type Mounted } from "./mount-dashboard.js";
import { loadDashboard } from "./render-dashboard.js";

const client = (clientId: string, clientName: string | null) => ({
  clientId,
  clientName,
  redirectUris: ["https://claude.ai/api/mcp/auth_callback"],
  registeredAt: null,
  activeGrants: 1,
  lastTokenIssuedAt: null,
});

/** Sets `values` on globalThis (what a browser has and Node has not) until the returned function is called. */
function browserGlobals(values: Record<string, unknown>): () => void {
  const host = globalThis as Record<string, unknown>;
  const saved = Object.keys(values).map((key) => [key, Object.getOwnPropertyDescriptor(host, key)] as const);
  for (const [key, value] of Object.entries(values)) {
    Object.defineProperty(host, key, { value, configurable: true, writable: true });
  }
  return () => {
    for (const [key, descriptor] of saved) {
      if (descriptor) {
        Object.defineProperty(host, key, descriptor);
      } else {
        delete host[key];
      }
    }
  };
}

describe("OAuth clients and passkeys: failures say what failed", function () {
  this.timeout(10000);
  let mounted: Mounted | null = null;
  let restore: () => void = () => undefined;
  afterEach(async () => {
    await mounted?.unmount();
    mounted = null;
    restore();
    restore = () => undefined;
  });

  it("a revoke answered 500: the failure names the client", async () => {
    const { OAuthClientsCard } = await loadDashboard<{ OAuthClientsCard: unknown }>("components/OAuthClientsCard.js");
    const clients = [client("abc123", "claude.ai"), client("def456", null)];
    const card = await mountPage(OAuthClientsCard, {}, {
      seed: [[["oauth-clients"], { clients }]],
      answer: (path, init) => {
        if (init.method === "DELETE") {
          return { status: 500, body: { error: "Internal Server Error" } };
        }
        if (path === "/api/auth/oauth-clients") {
          return { clients };
        }
        return undefined;
      },
    });
    mounted = card;
    await card.click(card.byLabel("Revoke claude.ai") as FakeElement);
    await card.click(card.byText("Revoke").find((e) => e.closest("dialog")) as FakeElement, 100);
    const errors = card.container.querySelectorAll("p").filter((p) => p.getAttribute("class") === "error");
    expect(errors.map((p) => p.textContent)).to.deep.equal(["Could not revoke the client “claude.ai”: Internal Server Error"]);
  });

  it("the OAuth table: each detail labelled, the name its own cell, so a phone stacks it (styles.css)", async () => {
    const { OAuthClientsCard } = await loadDashboard<{ OAuthClientsCard: unknown }>("components/OAuthClientsCard.js");
    const clients = [client("abc123", "claude.ai")];
    const card = await mountPage(OAuthClientsCard, {}, { seed: [[["oauth-clients"], { clients }]], answer: () => ({ clients }) });
    mounted = card;
    const table = card.container.querySelectorAll("table")[0] as FakeElement;
    expect(table.getAttribute("class")).to.include("oauth-clients");
    // Its display changed on a phone, every level keeps its table role: rowgroups included.
    expect(table.getAttribute("role")).to.equal("table");
    expect(["thead", "tbody"].map((tag) => card.container.querySelectorAll(tag)[0]?.getAttribute("role"))).to.deep.equal(["rowgroup", "rowgroup"]);
    expect(card.container.querySelectorAll("tr").every((row) => row.getAttribute("role") === "row")).to.equal(true);
    expect(card.container.querySelectorAll("td").every((cell) => cell.getAttribute("role") === "cell")).to.equal(true);
    const cells = card.container.querySelectorAll("td");
    expect(cells[0]?.getAttribute("class")).to.equal("oauth-clients__name");
    expect(cells.map((c) => c.getAttribute("data-label"))).to.deep.equal([null, "Redirects to", "Registered", "Active grants", "Last token", null]);
    const css = fs.readFileSync(new URL("../../web/src/styles.css", import.meta.url), "utf8");
    const phone = /@media \(max-width: 600px\) \{\s*\/\*[^*]*OAuth client[\s\S]*?\n\}/.exec(css)?.[0] ?? "";
    expect(phone, "a phone rule for the OAuth table").to.include(".oauth-clients tr");
    expect(phone).to.include("display: block");
    expect(phone).to.include("content: attr(data-label)");
  });

  it("a passkey removal answered 500: the failure names the passkey", async () => {
    const { PasskeysCard } = await loadDashboard<{ PasskeysCard: unknown }>("components/PasskeysCard.js");
    restore = browserGlobals({ isSecureContext: true, location: { hostname: "localhost" }, PublicKeyCredential: function PublicKeyCredential() {} });
    const passkeys = [{ id: "pk1", name: "MacBook Touch ID", rpId: "localhost", createdAt: "2026-01-01T00:00:00Z" }];
    const card = await mountPage(PasskeysCard, {}, {
      seed: [[["passkeys"], { passkeys }]],
      answer: (path, init) => {
        if (init.method === "DELETE") {
          return { status: 500, body: { error: "Internal Server Error" } };
        }
        if (path === "/api/auth/passkeys") {
          return { passkeys };
        }
        return undefined;
      },
    });
    mounted = card;
    await card.click(card.byLabel("Remove passkey MacBook Touch ID") as FakeElement);
    await card.click(card.byText("Remove").find((e) => e.closest("dialog")) as FakeElement, 100);
    const errors = card.container.querySelectorAll("p").filter((p) => p.getAttribute("class") === "error");
    expect(errors.map((p) => p.textContent)).to.deep.equal(["Could not remove the passkey “MacBook Touch ID”: Internal Server Error"]);
  });

  // UI review at 3087362: the failures were drawn in a plain <p>, never read out; a live region added
  // with its text is not read out either: the region is there from the start, the text put in it after.
  it("a revoke that failed is read out: the card's alert region, there before, gets the words", async () => {
    const { OAuthClientsCard } = await loadDashboard<{ OAuthClientsCard: unknown }>("components/OAuthClientsCard.js");
    const clients = [client("abc123", "claude.ai")];
    const card = await mountPage(OAuthClientsCard, {}, {
      seed: [[["oauth-clients"], { clients }]],
      answer: (_path, init) => (init.method === "DELETE" ? { status: 500, body: { error: "Internal Server Error" } } : { clients }),
    });
    mounted = card;
    const region = card.container.querySelectorAll("*").find((e) => e.getAttribute("role") === "alert") as FakeElement;
    expect(region, "mounted with the card").to.not.equal(undefined);
    expect(region.textContent).to.equal("");
    await card.click(card.byLabel("Revoke claude.ai") as FakeElement);
    await card.click(card.byText("Revoke").find((e) => e.closest("dialog")) as FakeElement, 100);
    expect(region.isConnected, "the same region").to.equal(true);
    expect(region.textContent).to.equal("Could not revoke the client “claude.ai”: Internal Server Error");
  });

  it("a passkey removal that failed is read out the same way", async () => {
    const { PasskeysCard } = await loadDashboard<{ PasskeysCard: unknown }>("components/PasskeysCard.js");
    restore = browserGlobals({ isSecureContext: true, location: { hostname: "localhost" }, PublicKeyCredential: function PublicKeyCredential() {} });
    const passkeys = [{ id: "pk1", name: "MacBook Touch ID", rpId: "localhost", createdAt: "2026-01-01T00:00:00Z" }];
    const card = await mountPage(PasskeysCard, {}, {
      seed: [[["passkeys"], { passkeys }]],
      answer: (_path, init) => (init.method === "DELETE" ? { status: 500, body: { error: "Internal Server Error" } } : { passkeys }),
    });
    mounted = card;
    const region = card.container.querySelectorAll("*").find((e) => e.getAttribute("role") === "alert") as FakeElement;
    expect(region, "mounted with the card").to.not.equal(undefined);
    expect(region.textContent).to.equal("");
    await card.click(card.byLabel("Remove passkey MacBook Touch ID") as FakeElement);
    await card.click(card.byText("Remove").find((e) => e.closest("dialog")) as FakeElement, 100);
    expect(region.isConnected, "the same region").to.equal(true);
    expect(region.textContent).to.equal("Could not remove the passkey “MacBook Touch ID”: Internal Server Error");
  });

  // Final UI review at 4345fe8: a failed Remove was said under "Add a passkey", far from its row.
  it("a passkey removal that failed is said at its row, next to its Remove button, not under 'Add a passkey'", async () => {
    const { PasskeysCard } = await loadDashboard<{ PasskeysCard: unknown }>("components/PasskeysCard.js");
    restore = browserGlobals({ isSecureContext: true, location: { hostname: "localhost" }, PublicKeyCredential: function PublicKeyCredential() {} });
    const passkeys = [
      { id: "pk1", name: "MacBook Touch ID", rpId: "localhost", createdAt: "2026-01-01T00:00:00Z" },
      { id: "pk2", name: "YubiKey", rpId: "localhost", createdAt: "2026-01-01T00:00:00Z" },
    ];
    const card = await mountPage(PasskeysCard, {}, {
      seed: [[["passkeys"], { passkeys }]],
      answer: (_path, init) => (init.method === "DELETE" ? { status: 500, body: { error: "Internal Server Error" } } : { passkeys }),
    });
    mounted = card;
    const removeButton = card.byLabel("Remove passkey YubiKey") as FakeElement;
    await card.click(removeButton);
    await card.click(card.byText("Remove").find((e) => e.closest("dialog")) as FakeElement, 100);
    const error = card.container.querySelectorAll("p").find((p) => p.getAttribute("class") === "error") as FakeElement;
    expect(error.textContent).to.equal("Could not remove the passkey “YubiKey”: Internal Server Error");
    // In the row's own cell, in a live region there before (role=alert), after its button.
    const cell = removeButton.parentNode as FakeElement;
    expect(cell.contains(error), "in the row's cell").to.equal(true);
    expect((error.parentNode as FakeElement).getAttribute("role")).to.equal("alert");
    const form = card.container.querySelector("form") as FakeElement;
    expect(form.parentNode?.contains(error) && !cell.contains(form), "not by the add form").to.equal(true);
    const all = card.container.querySelectorAll("*");
    expect(all.indexOf(error)).to.be.lessThan(all.indexOf(form));
  });

  // UI review at 3087362: on a phone the passkeys table scrolled sideways, "Remove" off-screen.
  it("the passkeys table: stacked on a phone as the OAuth one, its table roles kept", async () => {
    const { PasskeysCard } = await loadDashboard<{ PasskeysCard: unknown }>("components/PasskeysCard.js");
    restore = browserGlobals({ isSecureContext: true, location: { hostname: "localhost" }, PublicKeyCredential: function PublicKeyCredential() {} });
    const passkeys = [{ id: "pk1", name: "MacBook Touch ID", rpId: "localhost", createdAt: "2026-01-01T00:00:00Z" }];
    const card = await mountPage(PasskeysCard, {}, { seed: [[["passkeys"], { passkeys }]], answer: () => ({ passkeys }) });
    mounted = card;
    const table = card.container.querySelectorAll("table")[0] as FakeElement;
    expect(table.getAttribute("class")).to.include("passkeys-table");
    expect(table.getAttribute("role")).to.equal("table");
    expect(["thead", "tbody"].map((tag) => card.container.querySelectorAll(tag)[0]?.getAttribute("role"))).to.deep.equal(["rowgroup", "rowgroup"]);
    expect(card.container.querySelectorAll("tr").every((row) => row.getAttribute("role") === "row")).to.equal(true);
    expect(card.container.querySelectorAll("th").every((cell) => cell.getAttribute("role") === "columnheader")).to.equal(true);
    const cells = card.container.querySelectorAll("td");
    expect(cells.every((cell) => cell.getAttribute("role") === "cell")).to.equal(true);
    expect(cells[0]?.getAttribute("class")).to.equal("passkeys-table__name");
    expect(cells.map((c) => c.getAttribute("data-label"))).to.deep.equal([null, "Address", "Created", "Last used", null]);
    // The action column's header is named (an empty <th> says nothing to a screen reader).
    expect(card.container.querySelectorAll("th").at(-1)?.textContent).to.equal("Action");
    const css = fs.readFileSync(new URL("../../web/src/styles.css", import.meta.url), "utf8");
    const phone = /@media \(max-width: 600px\) \{\s*\/\*[^*]*OAuth client[\s\S]*?\n\}/.exec(css)?.[0] ?? "";
    expect(phone, "the phone rule covers the passkeys table").to.include(".passkeys-table tr");
    expect(phone).to.include(".passkeys-table td[data-label]::before");
  });
});
