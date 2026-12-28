import { useEffect } from "react";
import { discoverPlugins, getSourceState } from "@/source-scripts/source-update";
import { useSourceUpdateStore } from "@/stores/source-update";

export function useSourceUpdateCheck(): void {
  useEffect(() => {
    let active = true;
    const timer = setTimeout(async () => {
      try {
        const local = await getSourceState();
        if (!active || !local.plugins.length) return;
        useSourceUpdateStore.getState().setLocal(local);
        const result = await discoverPlugins(local);
        if (!active) return;
        const store = useSourceUpdateStore.getState();
        store.setLocal(result.local);
        store.setCatalog(result.local.revision, result.entries, result.errors);
      } catch { /* Offline use must not block the player. */ }
    }, 3000);
    return () => { active = false; clearTimeout(timer); };
  }, []);
}
