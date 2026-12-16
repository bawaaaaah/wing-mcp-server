// Renders a dashboard component to static markup in a test: no DOM and no effects (useEffect never
// runs), the React Query cache seeded with the payloads the component reads.
//
// Everything is loaded by a computed path (import()): the root tsconfig (NodeNext, no DOM, no JSX)
// must not type-check the dashboard's .tsx (web/tsconfig.json does); React and React Query are the
// dashboard's dependencies, not the server's; and mocha requires the tests as CommonJS, where a static
// import would get React Query's CommonJS build, whose context is not the one the component's ESM
// import uses. tsx compiles the .tsx with the classic JSX runtime, which reads a global React.

type ReactNode = unknown;
type Component = (props: never) => ReactNode;
interface ReactLike {
  createElement(type: unknown, props: object | null, ...children: unknown[]): ReactNode;
}
interface QueryClientLike {
  setQueryData(key: readonly unknown[], data: unknown): void;
}
interface Loaded {
  React: ReactLike;
  renderToStaticMarkup(node: ReactNode): string;
  QueryClient: new (opts?: object) => QueryClientLike;
  QueryClientProvider: Component;
  MemoryRouter: Component;
}

const load = <T>(...segments: string[]): Promise<T> => import(segments.join("/")) as Promise<T>;

let loaded: Loaded | null = null;

async function libraries(): Promise<Loaded> {
  if (loaded) {
    return loaded;
  }
  const React = await load<ReactLike>("react");
  (globalThis as { React?: unknown }).React = React;
  const { renderToStaticMarkup } = await load<Pick<Loaded, "renderToStaticMarkup">>("react-dom", "server");
  const { QueryClient, QueryClientProvider } = await load<Pick<Loaded, "QueryClient" | "QueryClientProvider">>("@tanstack", "react-query");
  const { MemoryRouter } = await load<Pick<Loaded, "MemoryRouter">>("react-router-dom");
  loaded = { React, renderToStaticMarkup, QueryClient, QueryClientProvider, MemoryRouter };
  return loaded;
}

/** A dashboard module (a path under web/src, with the .js the imports use), e.g. "pages/SyncPreviewDialog.js". */
export async function loadDashboard<T>(path: string): Promise<T> {
  await libraries();
  return load<T>("..", "..", "web", "src", ...path.split("/"));
}

/** `component` rendered with `props`, in a router at `url`, its queries answered from `seed` (query key -> data). */
export async function renderDashboard(component: unknown, props: object, seed: [readonly unknown[], unknown][] = [], url = "/"): Promise<string> {
  const lib = await libraries();
  const client = new lib.QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  for (const [key, data] of seed) {
    client.setQueryData(key, data);
  }
  const tree = lib.React.createElement(
    lib.QueryClientProvider,
    { client },
    lib.React.createElement(lib.MemoryRouter, { initialEntries: [url] }, lib.React.createElement(component, props)),
  );
  return lib.renderToStaticMarkup(tree);
}
