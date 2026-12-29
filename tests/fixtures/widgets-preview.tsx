import { useState } from "react";
import { createRoot } from "react-dom/client";
import "@/index.css";
import { IslandPreferences } from "@/components/settings/sections/IslandPreferences";
import { PluginRoutes } from "@/components/settings/sections/PluginRoutes";
import { useLocaleStore } from "@/lib/i18n";
import { pluginState } from "./plugins";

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
useLocaleStore.getState().setLocale("zh-CN");
const query = new URLSearchParams(location.search);
if (query.has("dark")) document.documentElement.classList.add("dark");

function Fixture() {
  const [open, setOpen] = useState(true);
  return (
    <main className="mx-auto max-w-3xl space-y-4 bg-background p-4 text-foreground sm:p-6">
      <h1 className="text-xl font-semibold">设置 · 灵动岛</h1>
      <IslandPreferences />
      {open && !query.has("settings") && <PluginRoutes state={state} manifest={wyy}
        defaults={[]} onClose={() => setOpen(false)} onSaved={() => setOpen(false)} />}
    </main>
  );
}
createRoot(document.getElementById("root")!).render(<Fixture />);
