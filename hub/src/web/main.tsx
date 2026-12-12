import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import "./styles.css";
import { watchFreshness } from "./freshness";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);

// reload after a deploy, so an open tab never runs old code against the new server
watchFreshness();
