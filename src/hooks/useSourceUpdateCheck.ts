import { useEffect } from "react";
import { migrateLegacyPlugins } from "@/source-scripts/plugin-migration";
import { discoverPlugins } from "@/source-scripts/source-update";
import { useSourceUpdateStore } from "@/stores/source-update";

export function useSourceUpdateCheck(): void {
  useEffect(() => {
    let active = true;
    const resume = () => migrateLegacyPlugins().catch(() => undefined);
    const startup = resume();
    const online = () => {
      const local = useSourceUpdateStore.getState().local;
      if (!local || local.legacyPending?.length) void resume();
    };
    window.addEventListener("online", online);
    const timer = setTimeout(async () => {
      await startup;
      const { local, entries } = useSourceUpdateStore.getState();
      if (!active || !local?.plugins.length || (!local.repositories.length && (local.legacyPending?.length || entries.length))) return;
      try {
        const result = await discoverPlugins(local);
        if (!active) return;
        const store = useSourceUpdateStore.getState();
        store.setLocal(result.local);
        store.setCatalog(result.local.revision, result.entries, result.errors);
      } catch { /* Offline use must not block the player. */ }
    }, 3000);
    return () => {
      active = false;
      clearTimeout(timer);
      window.removeEventListener("online", online);
    };
  }, []);
}
