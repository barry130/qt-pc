import { invoke } from "@tauri-apps/api/core";
import { getSetting, setSetting } from "@/services/ipc";
import { LIVE_SUBTITLE_ENGINE_KEY } from "@/lib/storageKeys";
export type LiveSubtitleEngine = "auto" | "sensevoice" | "whisper";
export const LIVE_SUBTITLE_ENGINES: LiveSubtitleEngine[] = ["auto", "sensevoice", "whisper"];
export function parseLiveSubtitleEngine(value: string | null): LiveSubtitleEngine {
  return LIVE_SUBTITLE_ENGINES.includes(value as LiveSubtitleEngine) ? value as LiveSubtitleEngine : "auto";
}
export async function liveSubtitleEnginePreference(): Promise<LiveSubtitleEngine> {
  return parseLiveSubtitleEngine(await getSetting(LIVE_SUBTITLE_ENGINE_KEY));
}
export async function setLiveSubtitleEnginePreference(value: LiveSubtitleEngine): Promise<void> {
  await setSetting(LIVE_SUBTITLE_ENGINE_KEY, value);
}

export interface LiveStatus { active: boolean; sessionId: number | null; language: string; windowMs: number; windowsDone: number; windowsFailed: number; lastComputeMs: number | null }
export interface LiveModel { installed: boolean; downloading: boolean; progressBytes: number; totalBytes: number | null; modelPath: string; tokensPath: string; enginePath: string; engineReady: boolean; error: string | null }
export interface LiveCue { startMs: number; endMs: number; text: string }
export interface LiveWindow { sessionId: number; windowIndex: number; startMs: number; endMs: number; cues: LiveCue[]; audioMs: number; computeMs: number; droppedMs: number }
export interface LiveError { sessionId: number; windowIndex: number; message: string }
export interface LiveState { sessionId: number | null; active: boolean }
export const liveStatus = (): Promise<LiveStatus> => invoke("live_subtitles_status");
export const liveStart = (language: string): Promise<LiveStatus> => invoke("live_subtitles_start", { language, windowMs: 6000 });
export const liveStop = (sessionId: number): Promise<LiveStatus> => invoke("live_subtitles_stop", { sessionId });
export const liveModelStatus = (): Promise<LiveModel> => invoke("live_subtitles_model_status");
export const liveModelInstall = (force = false): Promise<LiveModel> => invoke("live_subtitles_model_install", { force });
export const liveModelCancel = (): Promise<void> => invoke("live_subtitles_model_cancel");
export const liveModelPickEngine = (): Promise<LiveModel> => invoke("live_subtitles_model_pick_engine");
export const liveModelResetEngine = (): Promise<LiveModel> => invoke("live_subtitles_model_reset_engine");
export const liveModelUninstall = (): Promise<LiveModel> => invoke("live_subtitles_model_uninstall");
