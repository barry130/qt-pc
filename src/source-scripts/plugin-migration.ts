import { engineInvoke } from "@/source-engine/client";
import { useSourceUpdateStore } from "@/stores/source-update";
import {
  applyLegacyMigration, discoverPlugins, getSourceState, OFFICIAL_PLATFORMS, previewPlugin,
  type CatalogEntry, type SourceStateVo,
} from "./source-update";

let migration: Promise<void> | undefined;

function candidates(state: SourceStateVo, entries: CatalogEntry[]): CatalogEntry[] {
  const pending = new Set(state.legacyPending);
  const result: CatalogEntry[] = [];
  for (const platform of OFFICIAL_PLATFORMS) {
    if (!pending.has(platform) || state.plugins.some(slot => slot.manifest.platform === platform)) continue;
    const offer = entries.filter(item => item.repository === null && item.format === "script" &&
      item.platform === platform && item.id === "quietmusic." + platform &&
      !state.revokedVersions?.[item.id]?.includes(item.versionCode))
      .sort((a, b) => b.versionCode - a.versionCode)[0];
    if (offer) result.push(offer);
  }
  return result;
}

async function verifiedToken(offer: CatalogEntry): Promise<string | null> {
  const item = await previewPlugin(offer);
  if (!item || "pending" in item || item.installed) return null;
  const result = await engineInvoke("validatePluginManifest", { manifest: item.manifest });
  return result?.ok === true ? item.token : null;
}

async function restore(): Promise<void> {
  const store = useSourceUpdateStore.getState();
  const initial = await getSourceState();
  store.setLocal(initial);
  if (!initial.legacyPending?.length) return;
  useSourceUpdateStore.setState({ migration: "running", failedPlatforms: [] });
  try {
    // The old pack counter and third-party directories have no authority over an official plugin.
    const { local, entries, errors } = await discoverPlugins(initial, true);
    store.setLocal(local);
    if (!local.repositories.length) store.setCatalog(local.revision, entries, errors);
    const offers = candidates(local, entries);
    const tokens: string[] = [];
    const failedPlatforms: string[] = [];
    // Bound concurrent downloads, then commit once so that the engine sees a consistent catalog.
    for (let i = 0; i < offers.length; i += 2) {
      if (useSourceUpdateStore.getState().local?.revision !== local.revision) return;
      const providers = offers.slice(i, i + 2);
      const batch = await Promise.allSettled(providers.map(verifiedToken));
      batch.forEach((item, index) => {
        if (item.status === "fulfilled" && item.value) tokens.push(item.value);
        else failedPlatforms.push(providers[index]!.platform);
      });
    }
    if (useSourceUpdateStore.getState().local?.revision !== local.revision) return;
    useSourceUpdateStore.setState({ failedPlatforms });
    if (tokens.length) await applyLegacyMigration(local.revision, tokens, false);
  } finally {
    try { store.setLocal(await getSourceState()); }
    finally {
      const pending = useSourceUpdateStore.getState().local?.legacyPending;
      useSourceUpdateStore.setState({ migration: pending?.length ? "incomplete" : "idle" });
    }
  }
}

export function migrateLegacyPlugins(): Promise<void> {
  migration ??= restore().finally(() => { migration = undefined; });
  return migration;
}

export async function stopLegacyMigration(revision: number): Promise<void> {
  await applyLegacyMigration(revision, [], true);
  useSourceUpdateStore.getState().setLocal(await getSourceState());
  useSourceUpdateStore.setState({ migration: "idle" });
}

/** Wait only for an online track whose provider is being restored. */
export async function waitForMigratingPlatform(platform: string): Promise<void> {
  if (!migration || !OFFICIAL_PLATFORMS.some(id => id === platform)) return;
  const pending = useSourceUpdateStore.getState().local?.legacyPending;
  if (pending && !pending.includes(platform)) return;
  // The native URL bridge times out in 14 seconds. Leave time for the URL request itself.
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([migration, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("平台插件仍在迁移")), 6000);
    })]);
  } finally { clearTimeout(timer); }
}
