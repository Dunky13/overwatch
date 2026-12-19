import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter } from "react-router";
import { ApiFailure } from "./api.ts";
import { ToastProvider } from "./toast.tsx";
import { App } from "./App.tsx";
import "./styles.css";

// The demo (mock data, no hub) is its own build: see demo/install.ts and the build:demo script.
if (import.meta.env.VITE_DEMO === "1") await import("./demo/install.ts");

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 15_000,
      refetchOnWindowFocus: true,
      // Do not hammer the hub with retries on auth or contract failures.
      retry: (n, e) => !(e instanceof ApiFailure && (e.status === 0 || (e.status >= 400 && e.status < 500))) && n < 2,
    },
  },
});

const root = document.getElementById("root");
if (!root) throw new Error("#root missing");
createRoot(root).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <BrowserRouter basename={import.meta.env.BASE_URL}>
        <ToastProvider>
          <App />
        </ToastProvider>
      </BrowserRouter>
    </QueryClientProvider>
  </StrictMode>,
);
