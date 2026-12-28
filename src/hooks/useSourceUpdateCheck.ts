import { useEffect } from "react";
import { discoverPlugins, getSourceState } from "@/source-scripts/source-update";
import { useSourceUpdateStore } from "@/stores/source-update";

export function useSourceUpdateCheck(): void {
  useEffect(() => {
    let active = true;
    const timer = setTimeout(async () => {
      try {
        const local = await getSourceState();
        if (!active || !local.plugins.some(slot => !slot.pinned)) return;
        useSourceUpdateStore.getState().setLocal(local);
        const { entries, errors } = await discoverPlugins(local);
        if (active) useSourceUpdateStore.getState().setCatalog(local.revision, entries, errors);
      } catch { /* Offline use must not block the player. */ }
    }, 3000);
    return () => { active = false; clearTimeout(timer); };
  }, []);
}
