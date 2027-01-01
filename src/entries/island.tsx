import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "@/index.css";
import { ErrorBoundary } from "@/components/common/ErrorBoundary";
import { DynamicIsland } from "@/components/player/DynamicIsland";
import { installHiddenPause, installWindowErrorLog } from "./boot";

installWindowErrorLog();
installHiddenPause();

const root = document.getElementById("root");
if (root) {
  createRoot(root).render(
    <StrictMode>
      <ErrorBoundary label="灵动岛" autoReset>
        <DynamicIsland />
      </ErrorBoundary>
    </StrictMode>,
  );
}
