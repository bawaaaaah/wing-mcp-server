import type { JSX } from "react";
import { Link, Navigate, Route, Routes, useLocation, useParams } from "react-router-dom";
import { OwnerScoped } from "./auth/OwnerScoped.js";
import { TokenGate } from "./auth/TokenGate.js";
import { Layout } from "./components/Layout.js";
import { ConnectGuidePage } from "./pages/ConnectGuidePage.js";
import { OverviewPage } from "./pages/OverviewPage.js";
import { ToolsPage } from "./pages/ToolsPage.js";
import { WingPage } from "./pages/WingPage.js";
import { wingTabRedirect } from "./pages/wing-tabs.js";

/** /wing/sync is the tab written as a path: send it to the query form the page reads, the rest of the query kept. */
export function WingTabRedirect(): JSX.Element {
  const { tab } = useParams();
  const { search } = useLocation();
  return <Navigate to={wingTabRedirect(tab, search)} replace />;
}

export function NotFound(): JSX.Element {
  return (
    <section className="card">
      <h1>Page not found</h1>
      <p>There is nothing at this address.</p>
      <p>
        <Link to="/">Back to the overview</Link>
      </p>
    </section>
  );
}

export function App(): JSX.Element {
  return (
    <TokenGate>
      <Layout>
        {/* Every page mounts again when another operator signs in: no edit held in a page's state outlives it. */}
        <OwnerScoped>
        <Routes>
          <Route path="/" element={<OverviewPage />} />
          <Route path="/wing" element={<WingPage />} />
          <Route path="/wing/:tab" element={<WingTabRedirect />} />
          <Route path="/tools" element={<ToolsPage />} />
          <Route path="/connect" element={<ConnectGuidePage />} />
          <Route path="*" element={<NotFound />} />
        </Routes>
        </OwnerScoped>
      </Layout>
    </TokenGate>
  );
}
