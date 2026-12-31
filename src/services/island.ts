import { invoke } from "@tauri-apps/api/core";
import type { Locale } from "@/lib/i18n";
import type { PlaybackStatus } from "@/types";

export type MonitorMetric = "cpu" | "memory" | "gpu" | "network";
export type RankMetric = Exclude<MonitorMetric, "network">;

export interface MonitorOptions {
  enabled: boolean;
  cpu: boolean;
  memory: boolean;
  gpu: boolean;
  network: boolean;
  app: boolean;
  top: boolean;
  count: 3 | 5;
  interval: 2 | 5 | 10;
  compact: "off" | MonitorMetric;
  openFirst: boolean;
}

export interface MonitorSnapshot {
  warming: boolean;
  cpu: number | null;
  memory: { used: number; total: number } | null;
  gpu: number | null;
  network: { down: number; up: number } | null;
  app: { cpu: number | null; memory: number; gpu: number | null } | null;
  top: Record<RankMetric, { pid: number; name: string; value: number }[]> | null;
}

export interface IslandOptions {
  monitor: MonitorOptions;
  width: number;
  expandedWidth: number;
  matchCompact: boolean;
  scrollLyrics: boolean;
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
  width: 330, expandedWidth: 440, matchCompact: false, scrollLyrics: true,
  x: 50, y: 1, shape: "capsule", lines: 1, expandedLines: 3,
  clickThrough: false, opacity: 75, idleClock: true,
  fontSize: 14, showCover: true, showWaveform: true, showTranslation: true,
  hoverExpand: true, calendarOnIdle: false, sundayFirst: false, hour12: false,
  monitor: {
    enabled: false, cpu: true, memory: true, gpu: false, network: true,
    app: true, top: false, count: 3, interval: 5, compact: "off", openFirst: false,
  },
};

export function getIslandOptions(): Promise<IslandOptions> {
  return invoke("get_island_options");
}

export function previewIslandOptions(options: IslandOptions): Promise<void> {
  return invoke("preview_island_options", { options });
}

export function setIslandOptions(options: IslandOptions): Promise<void> {
  return invoke("set_island_options", { options });
}

export interface IslandLyric {
  timeMs?: number;
  remainingMs?: number;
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

export function setIslandExpanded(expanded: boolean, lyrics = false, calendar = false, monitor = false): Promise<void> {
  return invoke("set_island_expanded", { expanded, lyrics, calendar, monitor });
}

export function sampleIslandMonitor(compact: boolean): Promise<MonitorSnapshot> {
  return invoke("sample_island_monitor", { compact });
}

export function islandAction(action: IslandControl | "main"): Promise<void> {
  return invoke("island_action", { action });
}
