import type { CatalogEntry, OfficialPlugin, PluginSlot, SourceStateVo } from "@/source-scripts/source-update";

export function installed(platform = "wyy", code = 1): PluginSlot {
  const manifest: OfficialPlugin = {
    id: "quietmusic." + platform, apiVersion: 2, platform, name: platform, format: "script",
    permissions: ["network", "account"], systems: [1103], versionName: String(code), versionCode: code,
    features: { search: true, lyric: true },
    lines: ["a", "b", "c"].map(id => ({ id, name: id, qualities: ["128", "320"] })),
  };
  return { manifest, sha256: "a".repeat(64), sourceUrl: null, previous: null, enabled: true, pinned: false, error: null };
}

export function pluginState(): SourceStateVo {
  return { schema: 4, revision: 12, migrated: true, legacyDetected: false, platform: 1103, repositories: [],
    routes: {}, plugins: [installed(), installed("qq")] };
}

export function entry(platform = "wyy", code = 2): CatalogEntry {
  return { ...installed(platform, code).manifest, size: 1234, sha256: "b".repeat(64),
    url: "https://example.org/" + platform + ".qtplugin", repository: null };
}
