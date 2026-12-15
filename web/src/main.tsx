import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createBrowserRouter, RouterProvider } from "react-router-dom";
import { App } from "./App.js";
import "./styles.css";

const queryClient = new QueryClient();
// A data router, so a page can ask before an in-app navigation leaves it (useBlocker: the Sync tab's
// unsaved settings); App keeps its own <Routes> under the one catch-all route.
const router = createBrowserRouter([{ path: "*", element: <App /> }]);

const container = document.getElementById("root");
if (!container) {
  throw new Error("Root element #root not found");
}

createRoot(container).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>
  </StrictMode>,
);
