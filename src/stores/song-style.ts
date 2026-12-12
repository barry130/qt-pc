import { create } from "zustand";
import { AUTO_STYLE_EQ_KEY, STYLE_ANALYSIS_ENABLED_KEY } from "@/lib/storageKeys";
import { t } from "@/lib/i18n";
import { preferredSource } from "@/lib/preferred-source";
import { qualityFallbackLadder } from "@/lib/quality-fallback";
import { sourceEnabled, waitSourcePolicy } from "@/lib/source-policy";
import {
  buildFeatureReport,
  eqPresetForStyle,
  hasIdentifiedSongStyle,
  recordToTrackStyleRow,
  songStyleKeyOf,
  trackStyleRowToRecord,
  type SongStyleGroupId,
  type SongStyleRecord,
} from "@/lib/song-style";
import * as ipc from "@/services/ipc";
import { resolvePlayUrlDetailed } from "@/source-scripts";
import { isSessionValid, useAuthStore } from "@/stores/auth";
import { usePlayerStore } from "@/stores/player";
import type { AuthSession, PlaybackState, Quality, Track } from "@/types";
import { log } from "@/lib/logger";

export function deriveAccountId(
  session: AuthSession | null,
  profile: Record<string, unknown> | null,
): string {
  if (!isSessionValid(session) || !profile) return "";
  const user = profile.user as Record<string, unknown> | null | undefined;
  for (const candidate of [profile.id, profile.uid, user?.id, user?.uid]) {
    if (typeof candidate === "number" && Number.isFinite(candidate) && candidate > 0) {
      return String(candidate);
    }
    if (typeof candidate === "string" && candidate.trim().length > 0) return candidate.trim();
  }
  return "";
}

export function currentAccountId(): string {
  const auth = useAuthStore.getState();
  return deriveAccountId(auth.session, auth.profile);
}

export function isUnsupportedStylePlatform(platform: string): boolean {
  return platform === "podcast" || platform === "broadcast";
}

export function waitingForStyleCache(playback: PlaybackState | null, trackKey: string): boolean {
  if (!playback?.track || songStyleKeyOf(playback.track) !== trackKey || playback.cast || playback.isLocal) return false;
  if (playback.status === "loading" || playback.status === "buffering") return true;
  if (playback.status === "paused") return playback.streamCacheComplete === false;
  return playback.status === "playing" && playback.streamCacheComplete !== true;
}

export function isStyleModelReady(
  status: ipc.StyleModelStatus | null | undefined,
): boolean {
  return Boolean(
    status &&
      status.installed &&
      status.runtimeReady &&
      status.modelLoaded !== false,
  );
}

interface SaveRecordOptions {
  cacheFeature?: boolean;
}

interface ManualErrorState {
  trackKey: string;
  message: string;
}

interface ManualWaiter {
  trackKey: string;
  resolve: (record: SongStyleRecord) => void;
  reject: (error: Error) => void;
}

const pendingManualTracks = new Map<string, Track>();
const manualWaiters = new Map<number, ManualWaiter>();

export function formatStyleAnalysisError(reason: string): string {
  switch (reason) {
    case "model-not-installed":
      return t("songStyle.model.notReady");
    case "model-runtime-unavailable":
      return t("songStyle.attempt.runtimeUnavailable");
    case "no-audio-source":
    case "stream-failed":
      return t("songStyle.error.noAudioSource");
    case "silent-audio":
      return t("songStyle.error.silentAudio");
    case "cache-timeout":
    case "cache-unavailable":
      return t("songStyle.error.cacheTimeout");
    case "cache-incomplete":
      return t("songStyle.dialog.waitingForCache");
    case "track-changed":
      return t("songStyle.error.trackChanged");
    default:
      return reason;
  }
}

export function takePendingManualTrack(trackKey: string): Track | null {
  const found = pendingManualTracks.get(trackKey) ?? null;
  if (found) pendingManualTracks.delete(trackKey);
  return found;
}

export function clearPendingManualTrack(trackKey: string): void {
  pendingManualTracks.delete(trackKey);
}

export function resolveManualWaiter(sessionId: number, record: SongStyleRecord): void {
  const waiter = manualWaiters.get(sessionId);
  if (!waiter) return;
  manualWaiters.delete(sessionId);
  waiter.resolve(record);
}

export function rejectManualWaiter(sessionId: number, reason: string): void {
  const waiter = manualWaiters.get(sessionId);
  if (!waiter) return;
  manualWaiters.delete(sessionId);
  waiter.reject(new Error(reason));
}

function cancelAllManualWaiters(reason: string): void {
  for (const [sessionId, waiter] of manualWaiters.entries()) {
    manualWaiters.delete(sessionId);
    waiter.reject(new Error(reason));
  }
}

async function resolveStyleAudioUrl(track: Track): Promise<{ url: string; referer: string } | null> {
  await waitSourcePolicy();
  const saved = await preferredSource(track).catch(() => null);
  const target = saved && sourceEnabled(saved.platform) ? saved : track;
  const ladder = [...qualityFallbackLadder(target.platform, "flac", target.album)].reverse();
  for (const quality of ladder) {
    try {
      const resolved = await resolvePlayUrlDetailed(target, quality as Quality);
      if (resolved.url.length > 0) {
        return { url: resolved.url, referer: resolved.referer };
      }
    } catch (error) {
      log.debug(`[style-analysis] url resolve failed quality=${quality}`, error);
    }
  }
  return null;
}

interface SongStyleStore {
  records: Record<string, SongStyleRecord>;
  loaded: boolean;
  styleAnalysisEnabled: boolean;
  modelStatus: ipc.StyleModelStatus | null;
  modelVerified: boolean;
  modelVerifying: boolean;
  modelVerifyError: string | null;
  analyzingKey: string | null;
  manualAnalyzingKey: string | null;
  manualError: ManualErrorState | null;
  autoStyleEq: boolean;
  lastAutoEqPreset: string | null;
  lastAutoEqTrackKey: string | null;
  hydrate: () => Promise<void>;
  setModelStatus: (status: ipc.StyleModelStatus | null) => void;
  verifyStyleModel: (options?: { installIfMissing?: boolean }) => Promise<boolean>;
  setStyleAnalysisEnabled: (enabled: boolean) => Promise<boolean>;
  setAutoStyleEq: (enabled: boolean) => Promise<void>;
  applyAutoStyleEq: (style: SongStyleGroupId, trackKey?: string) => Promise<string | null>;
  saveRecord: (
    track: Track,
    record: SongStyleRecord,
    options?: SaveRecordOptions,
  ) => Promise<void>;
  setManualStyle: (track: Track, style: SongStyleGroupId) => Promise<void>;
  reanalyzeTrack: (track: Track) => Promise<void>;
  analyzeTrackOffline: (track: Track) => Promise<SongStyleRecord>;
  clearAll: () => Promise<number>;
  setAnalyzingKey: (trackKey: string | null) => void;
  setManualAnalyzingKey: (trackKey: string | null) => void;
  setManualError: (error: ManualErrorState | null) => void;
}

let hydrateTask: Promise<void> | null = null;
let toggleEpoch = 0;

async function fetchVerifiedModelStatus(): Promise<ipc.StyleModelStatus | null> {
  if (typeof ipc.styleModelVerify === "function") {
    return await ipc.styleModelVerify();
  }
  if (typeof ipc.styleModelStatus === "function") {
    return await ipc.styleModelStatus();
  }
  return null;
}

async function startOfflineManualAnalysis(
  track: Track,
  set: (partial: Partial<SongStyleStore> | ((state: SongStyleStore) => Partial<SongStyleStore>)) => void,
): Promise<number> {
  if (!useSongStyleStore.getState().styleAnalysisEnabled) {
    throw new Error(t("songStyle.error.disabled"));
  }
  const key = songStyleKeyOf(track);
  if (!key) throw new Error(t("songStyle.error.noAudioSource"));

  const initialPlayback = usePlayerStore.getState().state;
  if (waitingForStyleCache(initialPlayback, key)) throw new Error(t("songStyle.dialog.waitingForCache"));
  const wasCurrent = songStyleKeyOf(initialPlayback?.track) === key;

  const status = await fetchVerifiedModelStatus();
  if (status) {
    useSongStyleStore.getState().setModelStatus(status);
    if (!isStyleModelReady(status)) {
      throw new Error(status.error || t("songStyle.model.notReady"));
    }
  }

  let audio: { url: string | null; referer: string | null } = { url: null, referer: null };
  const playback = usePlayerStore.getState().state;
  const current = songStyleKeyOf(playback?.track) === key;
  if (wasCurrent && !current) throw new Error(t("songStyle.error.trackChanged"));
  const usePlaybackAudio = current && !playback?.cast && (
    playback?.status === "playing" || playback?.status === "loading" || playback?.status === "buffering" ||
    (playback?.status === "paused" && (playback.isLocal || playback.streamCacheComplete != null))
  );
  if (!usePlaybackAudio && track.platform !== "local") {
    const localFile = await ipc.resolveLocalFile(track).catch(() => null);
    if (!localFile?.path) {
      const resolved = await resolveStyleAudioUrl(track);
      if (!resolved) throw new Error(t("songStyle.error.noAudioSource"));
      audio = resolved;
    }
  }
  const latest = usePlayerStore.getState().state;
  if (waitingForStyleCache(latest, key)) throw new Error(t("songStyle.dialog.waitingForCache"));
  if (!useSongStyleStore.getState().styleAnalysisEnabled) throw new Error(t("songStyle.error.disabled"));
  cancelAllManualWaiters("cancelled");
  pendingManualTracks.set(key, track);
  set((state) => ({
    manualAnalyzingKey: key,
    manualError: null,
    lastAutoEqTrackKey: state.lastAutoEqTrackKey === key ? null : state.lastAutoEqTrackKey,
  }));
  try {
    return await ipc.styleAnalysisAnalyzeOffline(track, audio);
  } catch (error) {
    pendingManualTracks.delete(key);
    const message = formatStyleAnalysisError(error instanceof Error ? error.message : String(error));
    set((state) => ({
      manualAnalyzingKey: state.manualAnalyzingKey === key ? null : state.manualAnalyzingKey,
      manualError: {
        trackKey: key,
        message,
      },
    }));
    throw new Error(message, { cause: error });
  }
}

export const useSongStyleStore = create<SongStyleStore>((set, get) => ({
  records: {},
  loaded: false,
  styleAnalysisEnabled: true,
  modelStatus: null,
  modelVerified: false,
  modelVerifying: false,
  modelVerifyError: null,
  analyzingKey: null,
  manualAnalyzingKey: null,
  manualError: null,
  autoStyleEq: false,
  lastAutoEqPreset: null,
  lastAutoEqTrackKey: null,

  hydrate: async () => {
    if (get().loaded) return;
    if (hydrateTask) return hydrateTask;
    hydrateTask = (async () => {
      let rows: ipc.TrackStyleRow[] = [];
      try {
        const loadedRows = await ipc.styleGetAll();
        if (Array.isArray(loadedRows)) rows = loadedRows;
      } catch (error) {
        log.warn("[style-analysis] cache load failed", error);
      }
      let autoEqRaw: string | null;
      try {
        autoEqRaw = await ipc.getSetting(AUTO_STYLE_EQ_KEY);
      } catch {
        autoEqRaw = null;
      }
      let styleEnabledRaw: string | null;
      try {
        styleEnabledRaw = await ipc.getSetting(STYLE_ANALYSIS_ENABLED_KEY);
      } catch {
        styleEnabledRaw = null;
      }
      const nextRecords: Record<string, SongStyleRecord> = {};
      for (const row of rows) {
        const parsed = trackStyleRowToRecord(row);
        if (parsed) nextRecords[row.trackKey] = parsed;
      }
      set({
        records: nextRecords,
        autoStyleEq: autoEqRaw === "true",
        styleAnalysisEnabled: styleEnabledRaw !== "false",
        loaded: true,
      });
      log.debug(`[style-analysis] cache loaded rows=${rows.length} usable=${Object.keys(nextRecords).length}`);
      // The upload coordinator reconciles account eligibility before queuing cached features.
    })().finally(() => {
      hydrateTask = null;
    });
    return hydrateTask;
  },

  setModelStatus: (status: ipc.StyleModelStatus | null) => {
    const ready = isStyleModelReady(status);
    set((state) => ({
      modelStatus: status,
      modelVerified: ready,
      modelVerifyError: ready ? null : state.modelVerifyError,
    }));
  },

  verifyStyleModel: async (options?: { installIfMissing?: boolean }) => {
    set({ modelVerifying: true, modelVerifyError: null });
    try {
      let status = await fetchVerifiedModelStatus();
      if (!status) {
        set({
          modelVerified: false,
          modelVerifying: false,
          modelVerifyError: t("settings.sound.styleAnalysis.verifyFailed"),
        });
        return false;
      }
      if (isStyleModelReady(status)) {
        set({
          modelStatus: status,
          modelVerified: true,
          modelVerifying: false,
          modelVerifyError: null,
        });
        return true;
      }
      if (
        options?.installIfMissing &&
        !status.downloading &&
        (!status.installed || !status.runtimeReady) &&
        typeof ipc.styleModelInstall === "function"
      ) {
        const installed = await ipc.styleModelInstall();
        status = installed;
        if (!installed.downloading && !isStyleModelReady(installed)) {
          const verified = await fetchVerifiedModelStatus();
          if (verified) status = verified;
        }
      }
      const ready = isStyleModelReady(status);
      set({
        modelStatus: status,
        modelVerified: ready,
        modelVerifying: false,
        modelVerifyError: ready
          ? null
          : status.error || t("settings.sound.styleAnalysis.verifyFailed"),
      });
      return ready;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      set({
        modelVerified: false,
        modelVerifying: false,
        modelVerifyError: message || t("settings.sound.styleAnalysis.verifyFailed"),
      });
      return false;
    }
  },

  setStyleAnalysisEnabled: async (enabled: boolean) => {
    const currentEpoch = ++toggleEpoch;
    if (!enabled) {
      pendingManualTracks.clear();
      cancelAllManualWaiters("cancelled");
      set({
        styleAnalysisEnabled: false,
        modelVerified: false,
        modelVerifying: false,
        modelVerifyError: null,
        analyzingKey: null,
        manualAnalyzingKey: null,
        manualError: null,
        lastAutoEqPreset: null,
        lastAutoEqTrackKey: null,
      });
      await ipc.setSetting(STYLE_ANALYSIS_ENABLED_KEY, "false").catch(() => {});
      if (typeof ipc.styleAnalysisStop === "function") {
        await ipc.styleAnalysisStop().catch(() => {});
      }
      if (typeof ipc.styleAnalysisStopManual === "function") {
        await ipc.styleAnalysisStopManual().catch(() => {});
      }
      if (typeof ipc.styleModelCancel === "function") {
        await ipc.styleModelCancel().catch(() => {});
      }
      if (typeof ipc.styleModelUnload === "function") {
        await ipc.styleModelUnload().catch(() => {});
      }
      set((state) => ({
        modelStatus: state.modelStatus
          ? { ...state.modelStatus, modelLoaded: false, downloading: false }
          : null,
      }));
      return false;
    }

    const ready = await get().verifyStyleModel({ installIfMissing: true });
    if (currentEpoch !== toggleEpoch) return false;
    if (!ready) {
      set((state) => ({
        styleAnalysisEnabled: false,
        modelVerifyError:
          state.modelVerifyError || t("settings.sound.styleAnalysis.verifyFailed"),
      }));
      await ipc.setSetting(STYLE_ANALYSIS_ENABLED_KEY, "false").catch(() => {});
      return false;
    }
    set({
      styleAnalysisEnabled: true,
      modelVerified: true,
      modelVerifyError: null,
    });
    await ipc.setSetting(STYLE_ANALYSIS_ENABLED_KEY, "true").catch(() => {});
    return true;
  },

  setAutoStyleEq: async (enabled: boolean) => {
    set({ autoStyleEq: enabled });
    await ipc.setSetting(AUTO_STYLE_EQ_KEY, enabled ? "true" : "false").catch(() => {});
    if (enabled) {
      const currentTrack = usePlayerStore.getState().state?.track ?? null;
      if (currentTrack) {
        const key = songStyleKeyOf(currentTrack);
        const rec = get().records[key];
        if (rec && hasIdentifiedSongStyle(rec)) {
          await get().applyAutoStyleEq(rec.style, key);
        }
      }
    } else {
      set({ lastAutoEqPreset: null, lastAutoEqTrackKey: null });
    }
  },

  applyAutoStyleEq: async (style: SongStyleGroupId, trackKey?: string) => {
    if (!get().styleAnalysisEnabled || !get().autoStyleEq) return null;
    const preset = eqPresetForStyle(style);
    try {
      const fx = await ipc.getFxState();
      await ipc.setEq({
        ...fx.eq,
        enabled: true,
        gainsDb: [...preset.gains],
      });
      set({
        lastAutoEqPreset: preset.name,
        lastAutoEqTrackKey: trackKey ?? get().lastAutoEqTrackKey,
      });
      return preset.name;
    } catch {
      return null;
    }
  },

  saveRecord: async (track: Track, record: SongStyleRecord, options?: SaveRecordOptions) => {
    const key = songStyleKeyOf(track);
    if (!key) return;
    set((state) => ({
      records: { ...state.records, [key]: record },
      analyzingKey: state.analyzingKey === key ? null : state.analyzingKey,
      manualAnalyzingKey: state.manualAnalyzingKey === key ? null : state.manualAnalyzingKey,
      manualError: state.manualError?.trackKey === key ? null : state.manualError,
    }));
    const row = recordToTrackStyleRow(track, record);
    try {
      await ipc.styleSave(row);
      log.debug(`[style-analysis] saved key=${key} source=${record.source} candidates=${record.candidates.length} report=${record.reportId}`);
    } catch (error) {
      log.warn(`[style-analysis] cache save failed key=${key}`, error);
    }

    if (options?.cacheFeature === true) {
      const report = buildFeatureReport(track, record);
      if (!report) return;
      try {
        await ipc.recommendCacheTrackFeature({
          reportId: report.reportId,
          platform: report.platform,
          trackId: report.trackId,
          payloadJson: JSON.stringify(report),
        });
      } catch (error) {
        log.warn(`[style-analysis] feature enqueue failed key=${key}`, error);
      }
    }

    const playingTrack = usePlayerStore.getState().state?.track ?? null;
    if (playingTrack && songStyleKeyOf(playingTrack) === key && get().autoStyleEq && hasIdentifiedSongStyle(record)) {
      await get().applyAutoStyleEq(record.style, key);
    }
  },

  setManualStyle: async (track: Track, style: SongStyleGroupId) => {
    const key = songStyleKeyOf(track);
    if (!key) return;
    const existing = get().records[key];
    const now = Date.now();
    const manualRecord: SongStyleRecord = {
      style,
      confidence: 1,
      source: "manual",
      updatedAt: now,
      candidates: [{ value: style, score: 1 }],
      modelId: null,
      modelVersion: null,
      modelAttemptedVersion: existing?.modelAttemptedVersion ?? null,
      modelAttemptStatus: existing?.modelAttemptStatus ?? null,
      reportId: `manual_${now.toString(36)}`,
    };
    await get().saveRecord(track, manualRecord);
  },

  reanalyzeTrack: async (track: Track) => {
    if (!get().styleAnalysisEnabled) {
      throw new Error(t("songStyle.error.disabled"));
    }
    if (isUnsupportedStylePlatform(track.platform)) return;
    const key = songStyleKeyOf(track);
    if (!key) return;
    if (waitingForStyleCache(usePlayerStore.getState().state, key)) return;
    if (typeof ipc.styleAnalysisAnalyzeOffline === "function") {
      await startOfflineManualAnalysis(track, set);
      return;
    }
    const requireCurrentPlayback = (): void => {
      const playback = usePlayerStore.getState().state;
      if (songStyleKeyOf(playback?.track) !== key) throw new Error(t("songStyle.error.trackChanged"));
      if (playback?.status !== "playing") throw new Error(t("songStyle.error.notPlaying"));
      if (playback.cast) throw new Error(t("songStyle.error.castActive"));
    };
    requireCurrentPlayback();
    await ipc.styleAnalysisStop().catch(() => {});
    requireCurrentPlayback();
    const positionMs = usePlayerStore.getState().positionMs;
    const previousRecord = get().records[key];
    const resetRecord = previousRecord?.source === "model"
      ? {
          ...previousRecord,
          analysisComplete: false,
          analysisWindowCount: 0,
          analysisWindows: [],
        }
      : previousRecord;
    set((state) => ({
      ...(resetRecord ? { records: { ...state.records, [key]: resetRecord } } : {}),
      analyzingKey: key,
      lastAutoEqTrackKey: null,
    }));
    try {
      await ipc.styleAnalysisStart(key, Math.max(0, Math.round(positionMs)));
    } catch (error) {
      set((state) => {
        const records = { ...state.records };
        if (state.records[key] === resetRecord) {
          if (previousRecord) records[key] = previousRecord;
          else delete records[key];
        }
        return {
          ...(state.records[key] === resetRecord ? { records } : {}),
          analyzingKey: state.analyzingKey === key ? null : state.analyzingKey,
        };
      });
      throw error;
    }
  },

  analyzeTrackOffline: async (track: Track) => {
    if (!get().styleAnalysisEnabled) {
      throw new Error(t("songStyle.error.disabled"));
    }
    if (isUnsupportedStylePlatform(track.platform)) {
      throw new Error(t("songStyle.error.noAudioSource"));
    }
    if (typeof ipc.styleAnalysisAnalyzeOffline !== "function") {
      throw new Error(t("songStyle.model.notReady"));
    }
    const key = songStyleKeyOf(track);
    const sessionId = await startOfflineManualAnalysis(track, set);
    return await new Promise<SongStyleRecord>((resolve, reject) => {
      manualWaiters.set(sessionId, { trackKey: key, resolve, reject });
    });
  },

  clearAll: async () => {
    const removed = await ipc.styleClearAll().catch(() => 0);
    set({ records: {}, lastAutoEqPreset: null, lastAutoEqTrackKey: null });
    return removed;
  },

  setAnalyzingKey: (trackKey: string | null) => {
    set({ analyzingKey: trackKey });
  },

  setManualAnalyzingKey: (trackKey: string | null) => {
    set({ manualAnalyzingKey: trackKey });
  },

  setManualError: (error: ManualErrorState | null) => {
    set({ manualError: error });
  },
}));
