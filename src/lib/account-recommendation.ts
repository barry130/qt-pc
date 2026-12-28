import { listen } from "@tauri-apps/api/event";
import type { AccountFmOptions, AccountFmSelection, Track } from "@/types";
import * as sources from "@/source-scripts";
import { engineSnapshot, onEnginePhaseChange, queryEnginePlugin, type EnginePluginSnapshot } from "@/source-engine/client";
import { sourceState, SOURCE_PLUGINS_CHANGED_EVENT } from "@/services/ipc";
import { markSourceAuthAccountExpired, prepareSourceMetaAuth, readSourceAuthAccountsSync, sourceMetaAuthSnapshotIsCurrent, onSourceMetaAuthChange, type SourceMetaAuthSnapshot } from "@/lib/source-auth";
import { useRecommendationSourceStore, type RecommendationFeature } from "@/stores/recommendation-source";
import { AccountRecommendationError, safeAccountRecommendationError } from "./account-recommendation-error";
import { sourceEnabled, waitSourcePolicy, SOURCE_POLICY_CHANGED_EVENT } from "./source-policy";

export interface AccountRecommendationContext extends SourceMetaAuthSnapshot {
  feature: RecommendationFeature;
  sourceName: string;
  selectionRevision: number;
  engineRevision: number;
  packVersion: string;
  accountFmOptions?: AccountFmOptions;
}
export interface AccountRecommendationPage {
  tracks: Track[];
  cursor?: string;
  expiresAt?: number;
  fetchedAt: number;
  exhausted: boolean;
}
type ContextListener = (feature?: RecommendationFeature) => void;
let engineRevision = 0;
const versions = new Map<string, string>();
let binding: Promise<void> | null = null;
const listeners = new Set<ContextListener>();
function notify(feature?: RecommendationFeature): void {
  for (const listener of listeners) { try { listener(feature); } catch { /* Revocation cannot be blocked by UI. */ } }
}
function versionOf(plugin: EnginePluginSnapshot): string {
  return `${plugin.id}@${plugin.code}:${plugin.revision}`;
}
function invalidateEngine(): void {
  versions.clear();
  engineRevision += 1;
  notify();
}
function bindEpochs(): Promise<void> {
  if (binding) return binding;
  onSourceMetaAuthChange((sourceId) => {
    const state = useRecommendationSourceStore.getState();
    for (const feature of ["daily", "fm"] as const) {
      if (state[feature].origin === "account" && (sourceId === undefined || state[feature].sourceId === sourceId)) notify(feature);
    }
  });
  useRecommendationSourceStore.subscribe((state, previous) => {
    if (state.dailyRevision !== previous.dailyRevision || state.daily !== previous.daily) notify("daily");
    if (state.fmRevision !== previous.fmRevision || state.fm !== previous.fm) notify("fm");
  });
  onEnginePhaseChange(invalidateEngine);
  if (typeof window !== "undefined") window.addEventListener(SOURCE_POLICY_CHANGED_EVENT, invalidateEngine);
  binding = Promise.all([
    listen(SOURCE_PLUGINS_CHANGED_EVENT, invalidateEngine),
    listen<{ revision: number }>("source-engine-status", event => {
      if (Array.from(versions.values()).some(value => !value.endsWith(":" + event.payload.revision))) invalidateEngine();
    }),
  ]).then(() => undefined).catch(() => { throw new AccountRecommendationError("ENGINE_UNAVAILABLE"); });
  return binding;
}
export function onAccountRecommendationContextChange(listener: ContextListener): () => void {
  listeners.add(listener);
  void bindEpochs().catch(() => undefined);
  return () => listeners.delete(listener);
}
function selectionIsCurrent(feature: RecommendationFeature, sourceId: string, revision: number): boolean {
  const state = useRecommendationSourceStore.getState();
  return state.loaded && state[feature].origin === "account" && state[feature].sourceId === sourceId &&
    state[feature === "daily" ? "dailyRevision" : "fmRevision"] === revision;
}
/** Confirm that the installed plugin revision has been applied by the engine. */
async function liveEngine(source: string): Promise<{ engineRevision: number; packVersion: string }> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const revision = engineRevision;
    const state = await sourceState().catch(() => { throw new AccountRecommendationError("ENGINE_UNAVAILABLE"); });
    const target = state.plugins.find(slot => slot.enabled && slot.manifest.platform === source)?.manifest;
    if (!target) throw new AccountRecommendationError("UNSUPPORTED");
    const loaded = await queryEnginePlugin(source);
    if (revision !== engineRevision) continue;
    if (!loaded || loaded.id !== target.id || loaded.code !== target.versionCode || loaded.revision !== state.revision) {
      throw new AccountRecommendationError("PACK_LOADING");
    }
    const packVersion = versionOf(loaded);
    versions.set(source, packVersion);
    return { engineRevision, packVersion };
  }
  throw new AccountRecommendationError("STALE_CONTEXT");
}
export async function getAccountRecommendationContext(feature: RecommendationFeature): Promise<AccountRecommendationContext> {
  try {
    await bindEpochs();
    await waitSourcePolicy();
    await useRecommendationSourceStore.getState().load();
    const state = useRecommendationSourceStore.getState();
    const selection = state[feature];
    const selectionRevision = state[feature === "daily" ? "dailyRevision" : "fmRevision"];
    if (selection.origin !== "account" || !selection.sourceId) throw new AccountRecommendationError("UNSUPPORTED");
    if (!sourceEnabled(selection.sourceId)) throw new AccountRecommendationError("SOURCE_DISABLED");
    const engine = await liveEngine(selection.sourceId);
    const registry = await sources.getSourceRegistry();
    const source = registry?.sources.find(item => item.id === selection.sourceId);
    if (source?.accountRecommendations?.[feature] !== true) throw new AccountRecommendationError("UNSUPPORTED");
    const auth = await prepareSourceMetaAuth(selection.sourceId);
    const context = { ...auth, feature, sourceName: source.name, selectionRevision, ...engine, ...(source.accountFmOptions ? { accountFmOptions: source.accountFmOptions } : {}) };
    if (!accountRecommendationContextIsCurrent(context)) throw new AccountRecommendationError("STALE_CONTEXT");
    return context;
  } catch (error) { throw safeAccountRecommendationError(error); }
}
export function accountRecommendationContextIsCurrent(context: AccountRecommendationContext): boolean {
  return sourceEnabled(context.sourceId) && engineSnapshot().phase === "ready" && engineRevision === context.engineRevision &&
    versions.get(context.sourceId) === context.packVersion && selectionIsCurrent(context.feature, context.sourceId, context.selectionRevision) &&
    sourceMetaAuthSnapshotIsCurrent(context);
}
export function assertAccountRecommendationContextCurrent(context: AccountRecommendationContext): void {
  if (!accountRecommendationContextIsCurrent(context)) throw new AccountRecommendationError("STALE_CONTEXT");
}
export async function fetchAccountRecommendation(context: AccountRecommendationContext, cursor?: string, selection?: AccountFmSelection): Promise<AccountRecommendationPage> {
  try {
    assertAccountRecommendationContextCurrent(context);
    const batch = context.feature === "daily" ? await sources.accountDailySongs(context.sourceId, context.accountId)
      : await sources.accountFmNext(context.sourceId, context.accountId, cursor, selection);
    assertAccountRecommendationContextCurrent(context);
    return { tracks: batch.items.map(item => sources.toAppTrack(item, context.sourceId)), fetchedAt: batch.fetchedAt,
      ...(batch.cursor === undefined ? {} : { cursor: batch.cursor }),
      ...(batch.expiresAt === undefined ? {} : { expiresAt: batch.expiresAt }), exhausted: batch.exhausted === true };
  } catch (error) {
    // Preserve explicit backend revocation; discard unrelated failures from an old context.
    const safe = safeAccountRecommendationError(error);
    if (safe.code !== "AUTH_CHANGED") assertAccountRecommendationContextCurrent(context);
    if (safe.code === "AUTH_EXPIRED") {
      const account = readSourceAuthAccountsSync()[context.sourceId];
      if (account) await markSourceAuthAccountExpired(context.sourceId, account);
    }
    throw safe;
  }
}
