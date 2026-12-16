// Unsaved choices outside the Wing page: the Tools page's (a profile, groups, tools chosen and not
// saved) and a passkey's name typed and not added. Mounted for real (mount-dashboard.ts), the Tools
// page under a data router as main.tsx sets it up, so its LeaveGuard is the one the app runs.
//
// Review of 6e471ee..c543a94: a menu link (or Back) from the Tools page lost its choices without a
// word, where the Wing page asks; a passkey name typed was dropped for another operator without the
// notice naming it.

import { expect } from "chai";
import { mountDashboard, type FakeElement, type Mounted } from "./mount-dashboard.js";
import { loadDashboard } from "./render-dashboard.js";

const load = <T>(...segments: string[]): Promise<T> => import(segments.join("/")) as Promise<T>;
type Component = (props: never) => unknown;

const CATALOGUE = {
  groups: [{ id: "core", label: "Core mixing", description: "Faders and mutes.", category: "core", bytes: 2048 }],
  tools: [{ name: "wing_get", group: "core", readOnly: true, bytes: 2048 }],
  profiles: [
    { id: "all", label: "Everything", description: "All tools.", groups: ["core"] },
    { id: "read", label: "Read only", description: "Reads only.", groups: [], readOnlyOnly: true },
  ],
  totals: { tools: 1, bytes: 2048, approxTokens: 512 },
  visibility: { profile: "all" },
  unknown: [],
};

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

describe("unsaved choices outside the Wing page", function () {
  this.timeout(10000);
  let mounted: Mounted | null = null;
  let restore: () => void = () => undefined;
  afterEach(async () => {
    await mounted?.unmount();
    mounted = null;
    restore();
    restore = () => undefined;
    const { resetUnsaved } = await loadDashboard<{ resetUnsaved: () => void }>("components/unsaved.js");
    resetUnsaved();
  });

  it("the Tools page asks before a navigation in the app leaves its choices not saved", async () => {
    const { ToolsPage } = await loadDashboard<{ ToolsPage: Component }>("pages/ToolsPage.js");
    const { ConfirmProvider } = await loadDashboard<{ ConfirmProvider: Component }>("components/ConfirmDialog.js");
    const { DataRouterPresent } = await loadDashboard<{ DataRouterPresent: { Provider: Component } }>("components/LeaveGuard.js");
    const { QueryClient, QueryClientProvider } = await load<{ QueryClient: new (o?: object) => { setQueryData: (k: unknown[], d: unknown) => void }; QueryClientProvider: Component }>(
      "@tanstack",
      "react-query",
    );
    const { createMemoryRouter, RouterProvider } = await load<{
      createMemoryRouter: (routes: object[], opts: object) => { navigate: (to: string) => Promise<void>; state: { location: { pathname: string } } };
      RouterProvider: Component;
    }>("react-router-dom");
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
    client.setQueryData(["tools"], CATALOGUE);
    // The data router listens on the window (pagehide).
    restore = browserGlobals({ addEventListener: () => undefined, removeEventListener: () => undefined });
    let router: ReturnType<typeof createMemoryRouter> | null = null;
    mounted = await mountDashboard((React) => {
      router = createMemoryRouter(
        [
          { path: "/tools", element: React.createElement(ToolsPage, null) },
          { path: "/", element: "Overview" },
        ],
        { initialEntries: ["/tools"] },
      );
      return React.createElement(
        QueryClientProvider,
        { client },
        React.createElement(DataRouterPresent.Provider, { value: true }, React.createElement(ConfirmProvider, null, React.createElement(RouterProvider, { router }))),
      );
    });
    const m = mounted;
    const at = () => (router as unknown as { state: { location: { pathname: string } } }).state.location.pathname;
    await m.click(m.byText("Read only").find((e) => e.tagName === "BUTTON") as FakeElement);
    await m.act(() => void (router as unknown as { navigate: (to: string) => Promise<void> }).navigate("/"));
    expect(m.byText("Leave with unsaved tool choices?"), "asked").to.have.length(1);
    expect(at()).to.equal("/tools");
    await m.click(m.byText("Stay")[0] as FakeElement);
    expect(at(), "Stay keeps the page").to.equal("/tools");
    expect(m.container.textContent).to.include("Read only");
    await m.act(() => void (router as unknown as { navigate: (to: string) => Promise<void> }).navigate("/"));
    await m.click(m.byText("Leave")[0] as FakeElement);
    expect(at()).to.equal("/");
  });

  // UI review of c543a94..d110e4e: the catalogue's refetch failing drew the error alone, without the
  // LeaveGuard: the choices still held were lost by a menu link without a word.
  it("the Tools page still asks while its catalogue cannot be read again (choices held)", async () => {
    const { ToolsPage } = await loadDashboard<{ ToolsPage: Component }>("pages/ToolsPage.js");
    const { ConfirmProvider } = await loadDashboard<{ ConfirmProvider: Component }>("components/ConfirmDialog.js");
    const { DataRouterPresent } = await loadDashboard<{ DataRouterPresent: { Provider: Component } }>("components/LeaveGuard.js");
    type Client = { setQueryData: (k: unknown[], d: unknown) => void; getQueryCache: () => { find: (f: { queryKey: unknown[] }) => { fetch: (o: object) => Promise<unknown> } | undefined } };
    const { QueryClient, QueryClientProvider } = await load<{ QueryClient: new (o?: object) => Client; QueryClientProvider: Component }>("@tanstack", "react-query");
    const { createMemoryRouter, RouterProvider } = await load<{
      createMemoryRouter: (routes: object[], opts: object) => { navigate: (to: string) => Promise<void>; state: { location: { pathname: string } } };
      RouterProvider: Component;
    }>("react-router-dom");
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
    client.setQueryData(["tools"], CATALOGUE);
    restore = browserGlobals({ addEventListener: () => undefined, removeEventListener: () => undefined });
    let router: ReturnType<typeof createMemoryRouter> | null = null;
    mounted = await mountDashboard((React) => {
      router = createMemoryRouter(
        [
          { path: "/tools", element: React.createElement(ToolsPage, null) },
          { path: "/", element: "Overview" },
        ],
        { initialEntries: ["/tools"] },
      );
      return React.createElement(
        QueryClientProvider,
        { client },
        React.createElement(DataRouterPresent.Provider, { value: true }, React.createElement(ConfirmProvider, null, React.createElement(RouterProvider, { router }))),
      );
    });
    const m = mounted;
    const at = () => (router as unknown as { state: { location: { pathname: string } } }).state.location.pathname;
    await m.click(m.byText("Read only").find((e) => e.tagName === "BUTTON") as FakeElement);
    // A refetch that fails: the query in error, its data (and the page's choices) kept.
    await m.act(async () => {
      await client
        .getQueryCache()
        .find({ queryKey: ["tools"] })
        ?.fetch({ queryKey: ["tools"], retry: false, queryFn: () => Promise.reject(new Error("The server did not answer.")) })
        .catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(m.container.textContent, "the error drawn").to.include("The server did not answer.");
    await m.act(() => void (router as unknown as { navigate: (to: string) => Promise<void> }).navigate("/"));
    expect(m.byText("Leave with unsaved tool choices?"), "asked").to.have.length(1);
    expect(at()).to.equal("/tools");
  });

  it("a passkey's name typed and not added: unsaved, so the notice names it when another operator signs in", async () => {
    const { PasskeysCard } = await loadDashboard<{ PasskeysCard: Component }>("components/PasskeysCard.js");
    const owner = await loadDashboard<{ draftsSignedInAs: (p: string) => void; resetDraftOwner: () => void; draftsDropped: () => { what: string[] } | null }>("auth/draft-owner.js");
    const { mountPage } = await import("./mount-dashboard.js");
    owner.resetDraftOwner();
    owner.draftsSignedInAs("token:alice");
    // Passkeys usable here: a secure context, a host name, WebAuthn.
    restore = browserGlobals({ isSecureContext: true, location: { hostname: "localhost" }, PublicKeyCredential: function PublicKeyCredential() {} });
    const page = await mountPage(PasskeysCard, {}, { seed: [[["passkeys"], { passkeys: [] }]] });
    mounted = page;
    const field = page.byLabel("New passkey name");
    expect(field, "the add form is shown").to.not.equal(null);
    await page.type(field as FakeElement, "Stage laptop");
    owner.draftsSignedInAs("passkey:bob");
    expect(owner.draftsDropped()?.what).to.deep.equal(["Passkey name"]);
    owner.resetDraftOwner();
  });
});
