// The Sync now dialog sends confirm: true with every apply, so show mode never stops it: it must say
// so while show mode is on, and say nothing about it otherwise. Rendered to static markup (no DOM, no
// effects: the preview never starts), the plugin config seeded in the query cache.
//
// The component is loaded by a computed path: the root tsconfig (NodeNext, no DOM, no JSX) must not
// type-check the dashboard's .tsx (web/tsconfig.json does), and tsx compiles it with the classic JSX
// runtime, which reads a global React. React and React Query are loaded the same way (import()):
// they are the dashboard's dependencies, not the server's, and mocha requires this file as CommonJS,
// where a static import would get React Query's CommonJS build, whose context is not the one the
// component's ESM import uses.

import { expect } from "chai";

type ReactNode = unknown;
type FunctionComponent<P> = (props: P) => ReactNode;
interface ReactLike {
  createElement(type: unknown, props: object | null, ...children: unknown[]): ReactNode;
}

interface DialogProps {
  request: Record<string, never>;
  onClose: () => void;
}
interface QueryClientLike {
  setQueryData(key: unknown[], data: unknown): void;
}
interface ReactDomServer {
  renderToStaticMarkup(node: ReactNode): string;
}
interface ReactQuery {
  QueryClient: new () => QueryClientLike;
  QueryClientProvider: FunctionComponent<{ client: QueryClientLike; children?: ReactNode }>;
}

const load = <T>(...segments: string[]): Promise<T> => import(segments.join("/")) as Promise<T>;

describe("SyncPreviewDialog and show mode", () => {
  let SyncPreviewDialog: FunctionComponent<DialogProps>;
  let rq: ReactQuery;
  let React: ReactLike;
  let server: ReactDomServer;

  before(async () => {
    React = await load<ReactLike>("react");
    server = await load<ReactDomServer>("react-dom", "server");
    (globalThis as { React?: unknown }).React = React;
    ({ SyncPreviewDialog } = await load<{ SyncPreviewDialog: FunctionComponent<DialogProps> }>("..", "..", "web", "src", "pages", "SyncPreviewDialog.js"));
    rq = await load<ReactQuery>("@tanstack", "react-query");
  });

  after(() => {
    delete (globalThis as { React?: unknown }).React;
  });

  function render(showMode: boolean | undefined): string {
    const client = new rq.QueryClient();
    if (showMode !== undefined) client.setQueryData(["plugin-config", "wing"], { config: { showMode }, schema: {} });
    const dialog = React.createElement(SyncPreviewDialog, { request: {}, onClose: () => undefined });
    return server.renderToStaticMarkup(React.createElement(rq.QueryClientProvider, { client }, dialog));
  }

  it("says show mode is on and that Apply is the confirmation", () => {
    const html = render(true);
    expect(html).to.include("Show mode is on.");
    expect(html).to.include("Apply is your confirmation");
  });

  it("says nothing of show mode when it is off or not loaded yet", () => {
    expect(render(false)).to.not.include("Show mode");
    expect(render(undefined)).to.not.include("Show mode");
  });
});
