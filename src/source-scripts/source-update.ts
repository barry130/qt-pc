import { invoke } from "@tauri-apps/api/core";
import { sourceState } from "@/services/ipc";
import { engineInvoke } from "@/source-engine/client";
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
  kind?: "native" | "official" | "http" | "lx" | "musicfree";
  targetPlatform?: string;
  lxSource?: string;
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

export interface CustomLineRef extends LineRef {
  quality?: string;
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
  customOrder?: CustomLineRef[];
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
  auth?: {
    officialQualities?: { id: string; name: string; min?: string }[];
    officialAliases?: Record<string, string>;
  };
  lines: LineDescriptor[];
  sheetHosts?: string[];
}

export interface ExternalPlugin extends PluginIdentity {
  format: "lx" | "musicfree";
  permissions: ["network"];
  lines: LineDescriptor[];
  features: Partial<Record<DataCapability, boolean>>;
  data?: Record<string, boolean>;
  methods?: string[];
}

export type PluginManifest = HttpPlugin | OfficialPlugin | ExternalPlugin;

interface PluginVersion {
  manifest: PluginManifest;
  encrypted?: boolean;
  managed?: boolean;
  sha256: string;
  sourceUrl: string | null;
}

export interface PluginSlot extends PluginVersion {
  previous: PluginVersion | null;
  locked?: boolean;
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

/** A MusicFree feed does not attest to a plugin ID, platform or capabilities. */
export interface MusicFreeItem {
  name: string;
  url: string;
  versionName: string;
  sha256: string;
}

export interface MusicFreeSubscription {
  pending: "subscription";
  plugins: MusicFreeItem[];
  repository: string | null;
}

export interface CatalogEntry {
  id: string;
  apiVersion: number;
  platform: string;
  versionCode: number;
  versionName: string;
  name: string;
  format: PluginManifest["format"];
  systems: number[];
  url: string;
  sha256: string;
  size: number;
  notes?: string[];
  seal?: "QTENC1" | null;
  grantVersion?: number | null;
  repository: string | null;
  offline?: boolean;
  permissions?: string[];
}

export type PluginAction = "lock" | "enable" | "disable" | "pin" | "unpin" | "rollback" | "uninstall";

export const getSourceState = (): Promise<SourceStateVo> => sourceState();

export function isPluginLink(text: string): boolean {
  try {
    const url = new URL(text);
    return url.protocol === "https:" && !url.username && !url.password &&
      /\.(?:qtplugin|json|js)$/i.test(url.pathname);
  } catch { return false; }
}

function validEntry(entry: CatalogEntry, platform: number, offline: boolean): boolean {
  if (!entry || entry.apiVersion !== HOST_API_VERSION || typeof entry.id !== "string" ||
      typeof entry.platform !== "string" || typeof entry.name !== "string" || !entry.name.trim() ||
      typeof entry.versionName !== "string" || !Number.isSafeInteger(entry.versionCode) || entry.versionCode <= 0 ||
      !["http", "script", "lx", "musicfree"].includes(entry.format) || !Array.isArray(entry.systems) || !entry.systems.includes(platform) ||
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
    invoke<MusicFreeSubscription | { plugins: CatalogEntry[]; stateChanged?: boolean; offline?: boolean; invalid?: string[] }>(
      "source_plugin_catalog", { url })));
  const official = results[0];
  const local = official?.status === "fulfilled" && !("pending" in official.value) && official.value.stateChanged ? await getSourceState() : state;
  const entries: CatalogEntry[] = [];
  const subscriptions: MusicFreeSubscription[] = [];
  const errors: string[] = [];
  const seen = new Set<string>();
  results.forEach((result, index) => {
    if (result.status === "rejected") {
      errors.push(stripErrorUrls(String(result.reason)));
      return;
    }
    if ("pending" in result.value) {
      const repository = repositories[index];
      if (repository) subscriptions.push({ ...result.value, repository });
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
  return { local, entries, errors, offers: pluginUpdates(local, entries), ...(subscriptions.length ? { subscriptions } : {}) };
}

export interface LockedPreview {
  pending: "unlock";
  token: string;
  entry?: CatalogEntry | MusicFreeItem;
}
type NativePreview = PluginPreview | LockedPreview | { pending: "inspect"; token: string };

export async function discardPreview(token: string): Promise<void> {
  await invoke("source_plugin_discard", { token }).catch(() => undefined);
}

async function identify(file: PluginPreview | { pending: "inspect"; token: string }, entry?: CatalogEntry | MusicFreeItem) {
  let preview: PluginPreview;
  if ("pending" in file) {
    try {
      const result = await engineInvoke("inspectExternalPlugin", { token: file.token }, 12000);
      if (!result?.manifest || typeof result.token !== "string") throw new Error("无法识别脚本，请确认插件引擎已就绪");
      preview = result as unknown as PluginPreview;
    } catch (error) {
      await discardPreview(file.token);
      throw error;
    }
  } else preview = file;
  const { manifest } = preview;
  if (entry && !("id" in entry)) {
    if (manifest.format !== "musicfree" || (entry.sha256 && entry.sha256 !== preview.sha256) ||
        (entry.versionName && entry.versionName !== manifest.versionName)) {
      await discardPreview(preview.token);
      throw new Error("MusicFree 插件类型、版本或摘要与订阅不一致，请刷新订阅");
    }
    return preview;
  }
  if (entry && (entry.id !== manifest.id || entry.platform !== manifest.platform ||
    entry.format !== manifest.format || entry.versionCode !== manifest.versionCode ||
    entry.versionName !== manifest.versionName || (entry.permissions !== undefined &&
      JSON.stringify(entry.permissions) !== JSON.stringify(manifest.permissions)))) {
    if (preview.token) await discardPreview(preview.token);
    throw new Error("目录描述与插件身份不一致，请刷新");
  }
  return preview;
}

/** Validate the downloaded bytes before displaying permissions, also after unlocking. */
type PreviewSource = CatalogEntry | MusicFreeItem | string | null;
type PreviewResult = PluginPreview | LockedPreview | null;
export function previewPlugin(source: CatalogEntry | MusicFreeItem): Promise<PreviewResult>;
export function previewPlugin(source: PreviewSource): Promise<PreviewResult | MusicFreeSubscription>;
export async function previewPlugin(source: PreviewSource): Promise<PreviewResult | MusicFreeSubscription> {
  const entry = source && typeof source !== "string" ? source : undefined;
  const file = source === null ? await invoke<NativePreview | MusicFreeSubscription | null>("source_plugin_file") :
    await invoke<NativePreview | MusicFreeSubscription>("source_plugin_stage",
      typeof source === "string" ? { url: source.trim() } :
      !("id" in source) ? { url: source.url, sha256: source.sha256 || undefined } :
      { url: source.url, size: source.size, sha256: source.sha256,
        ...(source.offline && source.repository === null ? { offlinePlatform: source.platform } : {}),
        ...(!source.offline && source.repository === null && source.format === "script" && source.seal === "QTENC1"
          && source.grantVersion === 1 ? { official: { id: source.id, versionCode: source.versionCode } } : {}) });
  if (!file) return null;
  if ("pending" in file && file.pending === "subscription") {
    if (entry) throw new Error("目录条目必须指向插件文件");
    return { ...file, repository: typeof source === "string" ? source.trim() : null };
  }
  if ("pending" in file && file.pending === "unlock") return { ...file, entry };
  return identify(file, entry);
}

export async function decryptPreview(file: LockedPreview, code: string): Promise<PluginPreview> {
  const opened = await invoke<PluginPreview | { pending: "inspect"; token: string }>("source_plugin_decrypt", { token: file.token, code });
  return identify(opened, file.entry);
}

export function unlockPlugin(id: string, revision: number, code: string): Promise<number> {
  return invoke("source_plugin_unlock", { id, revision, code });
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
