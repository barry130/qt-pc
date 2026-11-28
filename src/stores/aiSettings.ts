import { create } from "zustand";

export type AiSettingsTab = "general" | "subtitle";

/** Shared with player and podcast shortcuts so a cached settings page opens the requested tab. */
export const useAiSettingsStore = create<{
  tab: AiSettingsTab;
  setTab: (tab: AiSettingsTab) => void;
}>((set) => ({ tab: "general", setTab: (tab) => set({ tab }) }));
