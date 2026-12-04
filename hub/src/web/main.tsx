import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { HiveApp } from "./HiveApp";
import { hiveFromPath } from "./hive-logic";
import "./styles.css";

// /h/<owner>/<config-repo>/: one hive of the rebuilt core (#326, #327); everything else is the hub as it was
const hive = hiveFromPath(location.pathname);

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    {hive ? <HiveApp hive={hive} /> : <App />}
  </StrictMode>,
);
