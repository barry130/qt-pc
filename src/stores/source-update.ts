import { create } from "zustand";
import { pluginUpdates, type CatalogEntry, type SourceStateVo } from "@/source-scripts/source-update";

interface SourceUpdateStore {
  local: SourceStateVo | null;
  migration: "idle" | "running" | "incomplete";
  offers: CatalogEntry[];
  entries: CatalogEntry[];
  errors: string[];
  setLocal: (value: SourceStateVo) => void;
  setCatalog: (revision: number, entries: CatalogEntry[], errors: string[]) => void;
}

export const useSourceUpdateStore = create<SourceUpdateStore>((set) => ({
  local: null,
  migration: "idle",
  offers: [],
  entries: [],
  errors: [],
  setLocal: (local) => set((state) => {
    if (state.local && state.local.revision > local.revision) return state;
    const entries = state.entries.filter(entry => !entry.repository || local.repositories.includes(entry.repository));
    return { local, entries, offers: pluginUpdates(local, entries) };
  }),
  setCatalog: (revision, entries, errors) => set((state) =>
    state.local?.revision === revision ? { entries, errors, offers: pluginUpdates(state.local, entries) } : state),
}));
