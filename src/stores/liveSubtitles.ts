import { create } from "zustand";
import * as api from "@/services/liveSubtitles";
import { errMsg } from "@/lib/utils";
import { t } from "@/lib/i18n";
interface Caption extends api.LiveCue { key: string }
interface LiveCaptionStore {
  model: api.LiveModel | null;
  enginePreference: api.LiveSubtitleEngine;
  session: api.LiveStatus | null;
  starting: boolean;
  installing: boolean;
  language: string;
  error: string;
  captions: Caption[];
  latestText: string;
  lastWindow: number;
  computeMs: number | null;
  droppedMs: number;
  panelOpen: boolean;
  broadcastEnabled: boolean;
  broadcastStationId: string | null;
  broadcastState: string;
  setPanelOpen: (open: boolean) => void;
  syncBroadcast: (stationId: string | null, state: string) => Promise<void>;
  load: () => Promise<void>;
  setEnginePreference: (value: api.LiveSubtitleEngine) => Promise<void>;
  start: () => Promise<void>;
  stop: (keepBroadcast?: boolean) => Promise<void>;
  install: () => Promise<void>;
  cancelInstall: () => Promise<void>;
  setLanguage: (value: string) => void;
  window: (value: api.LiveWindow) => void;
  state: (value: api.LiveState) => void;
  failure: (value: api.LiveError) => void;
  modelProgress: (value: api.LiveModel) => void;
}
let generation = 0;
let loadGeneration = 0;
export const useLiveCaptionStore = create<LiveCaptionStore>((set, get) => ({
  model: null, enginePreference: "auto", session: null, starting: false, installing: false, language: "", error: "", captions: [], latestText: "", lastWindow: -1, computeMs: null, droppedMs: 0,
  panelOpen: false, broadcastEnabled: false, broadcastStationId: null, broadcastState: "idle",
  setPanelOpen: (panelOpen) => set({ panelOpen }),
  syncBroadcast: async (stationId, state) => {
    const previous = get();
    if (stationId === previous.broadcastStationId && state === previous.broadcastState) return;
    const active = state !== "idle" && state !== "error" && stationId !== null;
    const enabled = active && (previous.broadcastEnabled || Boolean(previous.session?.active) || previous.starting);
    set({ broadcastStationId: stationId, broadcastState: state, broadcastEnabled: enabled });
    const stopped = get().stop(true);
    const ticket = generation;
    set({ captions: [], latestText: "", lastWindow: -1, error: "" });
    await stopped;
    if (ticket === generation && enabled && state === "playing") await get().start();
  },
  load: async () => {
    const ticket = generation;
    const loadTicket = ++loadGeneration;
    try {
      const [model, session, enginePreference] = await Promise.allSettled([api.liveModelStatus(), api.liveStatus(), api.liveSubtitleEnginePreference()]);
      if (ticket !== generation || loadTicket !== loadGeneration) return;
      if (model.status === "fulfilled") set({ model: model.value, installing: model.value.downloading, error: model.value.error ?? "" });
      else set({ model: null, installing: false, error: errMsg(model.reason) });
      if (session.status === "fulfilled") set({ session: session.value.active ? session.value : null });
      if (enginePreference.status === "fulfilled") set({ enginePreference: enginePreference.value });
      else set({ error: errMsg(enginePreference.reason) });
    } catch (error) { if (ticket === generation) set({ error: errMsg(error) }); }
  },
  setEnginePreference: async (value) => {
    await api.setLiveSubtitleEnginePreference(value);
    loadGeneration += 1;
    set({ enginePreference: value });
  },
  start: async () => {
    if (get().starting || get().session?.active) return;
    if (get().broadcastState !== "idle") {
      if (get().broadcastState === "error") return;
      set({ broadcastEnabled: true });
      if (get().broadcastState !== "playing") return;
    }
    const ticket = ++generation;
    set({ starting: true, error: "", captions: [], latestText: "", lastWindow: -1, computeMs: null, droppedMs: 0 });
    try {
      const session = await api.liveStart(get().language);
      if (ticket !== generation) {
        if (session.sessionId !== null) await api.liveStop(session.sessionId);
        return;
      }
      if (!session.active || session.sessionId === null) throw new Error(t("settings.ai.subtitleLiveCaptionsStartFailed"));
      set({ session });
    } catch (error) { if (ticket === generation) set({ error: errMsg(error), broadcastEnabled: false }); }
    finally { if (ticket === generation) set({ starting: false }); }
  },
  stop: async (keepBroadcast = false) => {
    const ticket = ++generation;
    const sessionId = get().session?.sessionId;
    set({ session: null, starting: false, latestText: "", ...(!keepBroadcast ? { broadcastEnabled: false } : {}) });
    if (sessionId == null) return;
    try { await api.liveStop(sessionId); }
    catch (error) { if (ticket === generation) set({ error: errMsg(error) }); }
  },
  install: async () => {
    if (get().installing) return;
    set({ installing: true, error: "" });
    try { set({ model: await api.liveModelInstall() }); }
    catch (error) { set({ error: errMsg(error) }); }
    finally { set({ installing: false }); }
  },
  cancelInstall: async () => {
    try { await api.liveModelCancel(); }
    catch (error) { set({ error: errMsg(error) }); }
  },
  setLanguage: (language) => set({ language }),
  window: (value) => {
    if (!get().session?.active || get().session?.sessionId !== value.sessionId || value.windowIndex <= get().lastWindow) return;
    const captions = value.cues.filter(c => c.text.trim().length > 0).map((c, i) => ({ ...c, key: value.sessionId + ":" + value.windowIndex + ":" + i }));
    set(s => ({ captions: [...s.captions, ...captions].slice(-120), latestText: captions.at(-1)?.text ?? "", error: "", lastWindow: value.windowIndex, computeMs: value.computeMs, droppedMs: s.droppedMs + value.droppedMs }));
  },
  state: (value) => {
    if (!value.active && value.sessionId === get().session?.sessionId) set({ session: null, latestText: "", broadcastEnabled: false });
  },
  failure: (value) => { if (value.sessionId === get().session?.sessionId && value.windowIndex > get().lastWindow) set({ error: value.message, latestText: "" }); },
  modelProgress: (model) => set({ model, installing: model.downloading }),
}));
