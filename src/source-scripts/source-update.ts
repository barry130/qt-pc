import { invoke } from "@tauri-apps/api/core";
import { sourceState } from "@/services/ipc";
import { stripErrorUrls } from "@/lib/utils";
import type { MusicInfo } from "./qt-contract/contract";

export const HOST_API_VERSION = 2;
export const OFFICIAL_PLATFORMS = ["wyy", "qq", "kw", "kg", "bili", "migu", "bd", "qs"] as const;
export type PluginSystem = 1101 | 1102 | 1103 | 1104 | 1105 | 1106;

export type PlayPurpose = "play" | "download" | "preload";
export type DataCapability = "search" | "lyric" | "cover" | "hotWords" | "charts" | "playlists" | "artist" | "album" | "latest" | "account";

export interface HttpEndpoint {
  url: string;
  method?: "GET" | "POST";
  body?: Record<string, string>;
  path?: string;
  fields?: Record<string, string>;
  qualityMap?: Record<string, string>;
}

export interface LineDescriptor {
  id: string;
  name: string;
  qualities: string[];
  kind?: "native" | "official" | "http";
  systems?: PluginSystem[];
  requiresLogin?: boolean;
  borrow?: boolean;
  download?: boolean;
}

export interface HttpLine extends LineDescriptor {
  kind?: "http";
  requiresLogin?: false;
  request: HttpEndpoint;
}

export interface LineRef {
  platform: string;
  lineId: string;
}

export interface PreferredLine extends LineRef {
  targetSong?: MusicInfo;
  strict?: boolean;
}

export interface PlatformRoutes {
  strategy?: "original" | "quality" | "strict" | "custom";
  order?: string[];
  byQuality?: Record<string, string[]>;
  byPurpose?: Record<string, string[]>;
  customLines?: HttpLine[];
  disabled?: string[];
  noBorrow?: string[];
  noDownload?: string[];
  disabledData?: DataCapability[];
  hideAggregate?: boolean;
  allowMatch?: boolean;
  fallback?: LineRef[];
  customOrder?: (LineRef & { quality?: string })[];
  dataOrder?: Partial<Record<"lyric" | "cover", string[]>>;
}

interface PluginIdentity {
  apiVersion: 2;
  id: string;
  platform: string;
  name: string;
  short?: string;
  color?: string;
  versionCode: number;
  versionName: string;
  author?: string;
  systems: PluginSystem[];
  notes?: string[];
}

export interface HttpPlugin extends PluginIdentity {
  format: "http";
  permissions: ["network"];
  domains: string[];
  data?: Partial<Record<"search" | "lyric" | "cover", HttpEndpoint>>;
  lines: HttpLine[];
}

export interface OfficialPlugin extends PluginIdentity {
  format: "script";
  permissions: ("network" | "account")[];
  features: Partial<Record<DataCapability, boolean>>;
  lines: LineDescriptor[];
  sheetHosts?: string[];
}

export type PluginManifest = HttpPlugin | OfficialPlugin;

interface PluginVersion {
  manifest: PluginManifest;
  sha256: string;
  sourceUrl: string | null;
}

export interface PluginSlot extends PluginVersion {
  previous: PluginVersion | null;
  enabled: boolean;
  pinned: boolean;
  error: string | null;
}

export interface SourceStateVo {
  schema: 4;
  revision: number;
  platform: PluginSystem;
  plugins: PluginSlot[];
  routes: Record<string, PlatformRoutes>;
  repositories: string[];
  migrated: boolean;
  legacyDetected: boolean;
  legacyPending?: string[];
  legacyCustom?: boolean;
  revokedVersions?: Record<string, number[]>;
}

export interface PluginPreview extends PluginVersion {
  installed: boolean;
  recovery?: boolean;
  token: string;
  size: number;
}

export interface CatalogEntry {
  id: string;
  apiVersion: number;
  platform: string;
  versionCode: number;
  versionName: string;
  name: string;
  format: "http" | "script";
  systems: number[];
  url: string;
  sha256: string;
  size: number;
  notes?: string[];
  repository: string | null;
  offline?: boolean;
  permissions?: string[];
}

export type PluginAction = "enable" | "disable" | "pin" | "unpin" | "rollback" | "uninstall";

export const getSourceState = (): Promise<SourceStateVo> => sourceState();

export function isPluginLink(text: string): boolean {
  try {
    const url = new URL(text);
    return url.protocol === "https:" && !url.username && !url.password &&
      /\.(?:qtplugin|json)$/i.test(url.pathname);
  } catch { return false; }
}

function validEntry(entry: CatalogEntry, platform: number, offline: boolean): boolean {
  if (!entry || entry.apiVersion !== HOST_API_VERSION || typeof entry.id !== "string" ||
      typeof entry.platform !== "string" || typeof entry.name !== "string" || !entry.name.trim() ||
      typeof entry.versionName !== "string" || !Number.isSafeInteger(entry.versionCode) || entry.versionCode <= 0 ||
      !["http", "script"].includes(entry.format) || !Array.isArray(entry.systems) || !entry.systems.includes(platform) ||
      !Number.isSafeInteger(entry.size) || entry.size < 1 || entry.size > 4194304 ||
      !/^[\da-f]{64}$/i.test(entry.sha256) || typeof entry.url !== "string") return false;
  if (offline) {
    return entry.url === "" && entry.format === "script" && entry.id === "quietmusic." + entry.platform &&
      OFFICIAL_PLATFORMS.some(id => id === entry.platform);
  }
  try {
    const url = new URL(entry.url);
    return url.protocol === "https:" && !url.username && !url.password;
  } catch { return false; }
}

export function revokedPlugin(state: SourceStateVo, manifest: PluginManifest): boolean {
  return manifest.format === "script" && !!state.revokedVersions?.[manifest.id]?.includes(manifest.versionCode);
}

export function pluginUpdates(state: SourceStateVo, entries: CatalogEntry[]): CatalogEntry[] {
  const offers: CatalogEntry[] = [];
  for (const slot of state.plugins) {
    const current = slot.manifest;
    const recovery = revokedPlugin(state, current);
    if (slot.pinned && !recovery) continue;
    const matches = entries.filter(entry => !(recovery && entry.offline) && entry.id === current.id && entry.platform === current.platform &&
      entry.format === current.format && (recovery || entry.versionCode > current.versionCode) &&
      !state.revokedVersions?.[entry.id]?.includes(entry.versionCode) &&
      (current.format === "script" ? entry.repository === null : slot.sourceUrl === entry.url));
    const offer = matches.sort((a, b) => b.versionCode - a.versionCode)[0];
    if (offer) offers.push(offer);
  }
  return offers;
}

export async function discoverPlugins(state: SourceStateVo, officialOnly = false) {
  const repositories = officialOnly ? [null] : [null, ...state.repositories];
  const results = await Promise.allSettled(repositories.map(url =>
    invoke<{ plugins: CatalogEntry[]; stateChanged?: boolean; offline?: boolean; invalid?: string[] }>("source_plugin_catalog", { url })));
  const official = results[0];
  const local = official?.status === "fulfilled" && official.value.stateChanged ? await getSourceState() : state;
  const entries: CatalogEntry[] = [];
  const errors: string[] = [];
  const seen = new Set<string>();
  results.forEach((result, index) => {
    if (result.status === "rejected") {
      errors.push(stripErrorUrls(String(result.reason)));
      return;
    }
    const offline = index === 0 && result.value.offline === true;
    if (offline && result.value.invalid?.length) {
      errors.push("部分离线插件未通过校验，请重新解压配套文件（" + result.value.invalid.join("、") + "）");
    }
    for (const entry of result.value.plugins) {
      if (!validEntry(entry, local.platform, offline) || seen.has(entry.sha256) ||
          local.revokedVersions?.[entry.id]?.includes(entry.versionCode)) continue;
      seen.add(entry.sha256);
      const offer = { ...entry, repository: repositories[index] ?? null };
      if (offline) offer.offline = true;
      else delete offer.offline;
      entries.push(offer);
    }
  });
  return { local, entries, errors, offers: pluginUpdates(local, entries) };
}

/** Show permissions from the downloaded file, never from an untrusted directory. */
export async function previewPlugin(source: CatalogEntry | string | null): Promise<PluginPreview | null> {
  if (source === null) return invoke("source_plugin_file");
  const request = typeof source === "string" ? { url: source.trim() } :
    { url: source.url, size: source.size, sha256: source.sha256,
      ...(source.offline && source.repository === null ? { offlinePlatform: source.platform } : {}) };
  const preview = await invoke<PluginPreview>("source_plugin_stage", request);
  const { manifest } = preview;
  if (typeof source !== "string" && (source.id !== manifest.id || source.platform !== manifest.platform ||
    source.format !== manifest.format || source.versionCode !== manifest.versionCode ||
    source.versionName !== manifest.versionName || (source.permissions !== undefined &&
      JSON.stringify(source.permissions) !== JSON.stringify(manifest.permissions)))) {
    throw new Error("目录描述与插件身份不一致，请刷新");
  }
  return preview;
}

export function applyLegacyMigration(revision: number, tokens: string[], skip: boolean): Promise<number> {
  return invoke("source_plugin_migrate", { revision, tokens, skip });
}

export function installPlugin(token: string): Promise<number> {
  return invoke("source_plugin_install", { token });
}

export function changePlugin(id: string, action: PluginAction, revision: number): Promise<number> {
  return invoke("source_plugin_change", { id, action, revision });
}

export function saveRepositories(repositories: string[], revision: number): Promise<number> {
  return invoke("source_plugin_repositories", { repositories: [...new Set(repositories)], revision });
}

export function saveRoutes(routes: SourceStateVo["routes"], revision: number): Promise<number> {
  return invoke("source_plugin_routes", { routes, revision });
}

export interface RouteSession {
  platform: string;
  revision: number;
  sessionEpoch: number;
  uid: string;
}

export interface SharedPreferences {
  schema: 1;
  revision: number;
  routes: Record<string, PlatformRoutes>;
}

export function syncPluginRoutes(
  context: RouteSession,
  upload: { revision: number; route: PlatformRoutes } | null = null,
): Promise<SharedPreferences> {
  return invoke("source_plugin_sync", { ...context, upload });
}
