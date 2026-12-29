import { invoke } from "@tauri-apps/api/core";
import type { Locale } from "@/lib/i18n";
import type { PlaybackStatus } from "@/types";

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

export function setIslandExpanded(expanded: boolean, lyrics = false): Promise<void> {
  return invoke("set_island_expanded", { expanded, lyrics });
}

export function islandAction(action: IslandControl | "main"): Promise<void> {
  return invoke("island_action", { action });
}
