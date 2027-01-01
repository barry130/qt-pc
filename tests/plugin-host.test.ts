import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import type { PlatformRoutes } from "@/source-scripts/source-update";
import { pluginState } from "./fixtures/plugins";

const code = readFileSync("src-tauri/src/plugin_host.js", "utf8");
const host = new Function("globalThis", code + "\nreturn globalThis.QuietMusicHost;")({});

function runtime(routes: PlatformRoutes, search?: (platform: string) => string[]) {
  const state = pluginState();
  return host.create({
    ...state,
    routes: { wyy: routes },
    load(id: string) {
      const manifest = state.plugins.find(slot => slot.manifest.id === id)!.manifest;
      return {
        describe: () => manifest,
        create: () => ({
          data: {
            setSourcePolicy() {},
            search: () => JSON.stringify({ list: search?.(manifest.platform) ?? [] }),
          },
          mergeSearchResults: (batches: { list: string[] }[]) => batches.flatMap(item => item.list),
          resolve() {},
          tiers: (quality: string) => quality === "320" ? [["320"], ["128"]] : [[quality]],
        }),
      };
    },
  });
}

it("聚合搜索区分全失败、正常空结果、部分成功和没有参与源", async () => {
  const results = new Map<string, string[]>();
  const engine = runtime({}, id => {
    const list = results.get(id);
    if (!list) throw new Error("请求超时");
    return list;
  });
  const search = async (sources?: string[]) =>
    JSON.parse(await engine.entries.searchMerged({ keyword: "风", sources }));
  try {
    await expect(search()).rejects.toThrow(/搜索失败/);
    expect(await search(["missing"])).toEqual({ list: [], full: false });
    results.set("qq", []);
    expect(await search()).toEqual({ list: [], full: false });
    results.set("qq", ["清晨的风"]);
    expect(await search()).toEqual({ list: ["清晨的风"], full: false });
  } finally {
    engine.close();
  }
});

it("降档与直接请求同一音质使用相同的用途优先级", async () => {
  const engine = runtime({
    byPurpose: { "play:320": ["a", "b"], "play:128": ["b", "a"] },
    disabled: ["c"], fallback: [],
  });
  const order = async (quality: string) => {
    const response = await engine.entries.routePreview({ platform: "wyy", purpose: "play", quality });
    return JSON.parse(response).lines.map((line: { lineId: string; quality: string }) => line.lineId + line.quality);
  };
  try {
    expect(await order("128")).toEqual(["b128", "a128"]);
    expect(await order("320")).toEqual(["a320", "b320", "b128", "a128"]);
  } finally {
    engine.close();
  }
});
