import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "@fontsource-variable/instrument-sans";
import "@fontsource-variable/jetbrains-mono";
import "./styles/tokens.css";
import "./styles/base.css";
import "./styles/components.css";
import "./styles/app.css";
import { setTransport } from "./api/transport";
import { App } from "./App";
import { initTheme } from "./lib/theme";

async function start() {
  if (import.meta.env.VITE_MOCK === "1") {
    const { createMockTransport } = await import("./mock/server");
    setTransport(createMockTransport());
  }
  initTheme();
  createRoot(document.getElementById("root")!).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
}

void start();
