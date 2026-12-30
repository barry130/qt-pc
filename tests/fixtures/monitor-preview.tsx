import { createRoot } from "react-dom/client";
import { createRootRoute, createRoute, createRouter, createMemoryHistory, Outlet, RouterProvider } from "@tanstack/react-router";
import "@/index.css";
import { DiscoverPage } from "@/components/discovery/DiscoverPage";
import { useListPreferences } from "@/stores/listPreferences";
import { SettingsPage } from "@/components/SettingsPage";
import { AppearancePage } from "@/components/AppearancePage";
import { useLocaleStore } from "@/lib/i18n";
import { entry, installed, pluginState } from "./plugins";

const state = pluginState();
const wyy = state.plugins[0]!.manifest;
if (wyy.format !== "script") throw new Error("fixture");
wyy.name = "网易云音乐";
state.plugins[1]!.manifest.name = "QQ 音乐";
wyy.features = { search: true, artist: true, album: true, latest: true, hotWords: true, playlists: true, charts: true, lyric: true, cover: true, account: true };
const levels = ["standard", "higher", "exhigh", "lossless", "hires", "jyeffect", "jymaster"];
wyy.auth = { officialQualities: levels.map((id, i) => ({ id, name: ["标准", "较高", "极高", "无损", "高解析度无损", "高清臻音", "超清母带"][i]! })) };
wyy.lines = [
  { id: "official:wyy", name: "官方登录线路", kind: "official", requiresLogin: true, qualities: [...levels, "128", "320", "flac", "flac24bit"] },
  ...["念心（网易原 ID 单接口）", "雷栈（网易原 ID 接口备用）", "独立线路"].map((name, index) => ({ id: "line" + index, name, qualities: ["128", "320", "flac", "flac24bit"] })),
];
useLocaleStore.getState().setLocale(location.search.includes("english") ? "en-US" : "zh-CN");
const query = new URLSearchParams(location.search);
if (query.has("dark")) document.documentElement.classList.add("dark");

{
  const qq = state.plugins[1]!;
  qq.enabled = false;
  qq.pinned = true;
  qq.previous = installed("qq", 1);
  qq.manifest.versionName = "2026.12.28.1";
  qq.manifest.versionCode = 2;
  wyy.versionName = "2026.12.28.1";
  const locked = installed("sample");
  locked.manifest = { id: "musicfree.sample", platform: "musicfree_sample", apiVersion: 2, systems: [1103],
    name: "用户导入的 MusicFree 插件", versionName: "1.0.0", versionCode: 1, format: "musicfree",
    permissions: ["network"], author: "Test", features: {}, lines: [] };
  locked.locked = true;
  locked.encrypted = true;
  state.plugins.push(locked);
  state.repositories = ["https://example.org/plugins.json"];
  Object.assign(window, { pluginState: state, pluginEntries: [
    { ...entry("wyy", 2), name: "网易云音乐", versionName: "2026.12.29.2" },
    { ...entry("kw"), name: "酷我音乐", versionName: "2026.12.28.1", sha256: "d".repeat(64) },
    { ...entry("bili"), name: "哔哩哔哩", versionName: "2026.12.28.1", sha256: "e".repeat(64) },
  ] });
}


if (query.has("codex")) document.documentElement.dataset.uiTheme = "codex";
const root = createRootRoute({ component: Outlet });
const settings = createRoute({
  getParentRoute: () => root, path: "/settings/$section",
  validateSearch: (search: Record<string, unknown>) => ({focus: typeof search.focus === "string" ? search.focus : undefined}),
  component: function ActualPage() {
    return <SettingsPage section={settings.useParams().section} focus={settings.useSearch().focus} />;
  },
});
const appearance = createRoute({getParentRoute: () => root, path: "/appearance", component: AppearancePage});
const section = query.get("section") ?? "general";
const discover = createRoute({ getParentRoute: () => root, path: "/discover", component: DiscoverPage });
if (section === "discover") useListPreferences.setState({
  order: ["latest", "playlists", "charts", "shortcuts", "mix"], hidden: ["shortcuts", "mix"],
});
const router = createRouter({
  routeTree: root.addChildren([settings, appearance, discover]),
  history: createMemoryHistory({ initialEntries: [section === "discover" ? "/discover" : section === "appearance" ? "/appearance" : "/settings/" + section] }),
});
createRoot(document.getElementById("root")!).render(
  <main className="@container/workspace h-screen w-full bg-background text-foreground">
    <RouterProvider router={router} />
  </main>
);
