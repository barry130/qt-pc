import { invoke } from "@tauri-apps/api/core";
import type { Locale } from "@/lib/i18n";
import type { PlaybackStatus } from "@/types";

export interface IslandOptions {
  width: number;
  x: number;
  y: number;
  shape: "capsule" | "notch";
  lines: 1 | 2 | 3;
  expandedLines: 1 | 2 | 3;
  clickThrough: boolean;
  opacity: number;
  idleClock: boolean;
  fontSize: number;
  showCover: boolean;
  showWaveform: boolean;
  showTranslation: boolean;
  hoverExpand: boolean;
  calendarOnIdle: boolean;
  sundayFirst: boolean;
  hour12: boolean;
}

export const islandDefaults: IslandOptions = {
  width: 330, x: 50, y: 1, shape: "capsule", lines: 1, expandedLines: 3,
  clickThrough: false, opacity: 75, idleClock: true,
  fontSize: 14, showCover: true, showWaveform: true, showTranslation: true,
  hoverExpand: true, calendarOnIdle: false, sundayFirst: false, hour12: false,
};

export function getIslandOptions(): Promise<IslandOptions> {
  return invoke("get_island_options");
}

export function setIslandOptions(options: IslandOptions): Promise<void> {
  return invoke("set_island_options", { options });
}

export interface IslandLyric {
  previous: string;
  current: string;
  next: string;
  translation: string;
}

export interface IslandSnapshot {
  lyric?: IslandLyric | null;
  title: string;
  artist: string;
  cover: string | null;
  status: PlaybackStatus;
  live: boolean;
  canToggle: boolean;
  canSkip: boolean;
  positionMs: number;
  durationMs: number;
  locale: Locale;
  reduceMotion: boolean;
}

export type IslandControl = "ready" | "toggle" | "previous" | "next";

export function getIslandEnabled(): Promise<boolean> {
  return invoke("get_island_enabled");
}

export function setIslandEnabled(enabled: boolean): Promise<boolean> {
  return invoke("set_island_enabled", { enabled });
}

export function setIslandExpanded(expanded: boolean, lyrics = false, calendar = false): Promise<void> {
  return invoke("set_island_expanded", { expanded, lyrics, calendar });
}

export function islandAction(action: IslandControl | "main"): Promise<void> {
  return invoke("island_action", { action });
}
