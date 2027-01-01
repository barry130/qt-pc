import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import type { PlatformRoutes } from "@/source-scripts/source-update";
import { installed, pluginState } from "./fixtures/plugins";

const code = readFileSync("src-tauri/src/plugin_host.js", "utf8");
const host = new Function("globalThis", code + "\nreturn globalThis.QuietMusicHost;")({});

function runtime(
  routes: PlatformRoutes,
  search?: (platform: string) => unknown[],
  configure?: (state: ReturnType<typeof pluginState>) => void,
  routeOverrides: Record<string, PlatformRoutes> = {},
) {
  const state = pluginState();
  configure?.(state);
  return host.create({
    ...state,
    routes: { wyy: routes, ...routeOverrides },
    load(id: string) {
      const manifest = state.plugins.find(slot => slot.manifest.id === id)!.manifest;
      return {
        describe: () => manifest,
        create: () => ({
          data: {
            setSourcePolicy() {},
            setAuth() {},
            clearAuth() {},
            search: () => JSON.stringify({ list: search?.(manifest.platform) ?? [] }),
          },
          mergeSearchResults: (batches: { list: string[] }[]) => batches.flatMap(item => item.list),
          resolve: () => "https://audio.example.test/selected",
          probe: (_url: string, _song: unknown, quality: string) => ({
            ok: true, confirmed: true, audioEvidence: true, total: 8400000, durationSec: 210, quality,
          }),
          playbackAvailability: (_origin: string, _quality: string, _target: string, measure?: { verified: boolean }) =>
            ({ state: measure?.verified ? "playable" : "unavailable", expiresAt: Date.now() + 60_000 }),
          tiers: (quality: string) => quality === "320" ? [["320"], ["128"]] :
            manifest.platform === "wyy" && quality === "exhigh" ? [["exhigh", "320"], ["standard", "128"]] : [[quality]],
        }),
      };
    },
  });
}

function addWyyOfficialProfile(state: ReturnType<typeof pluginState>): void {
  const slot = state.plugins.find(item => item.manifest.platform === "wyy");
  if (!slot || slot.manifest.format !== "script") throw new Error("missing wyy fixture");
  slot.manifest = {
    ...slot.manifest,
    auth: {
      officialQualities: [{ id: "standard", name: "标准" }, { id: "exhigh", name: "极高" }],
      officialAliases: { "128": "standard", "320": "exhigh" },
    },
    lines: [
      { id: "official:wyy", name: "官方登录线路", kind: "official", requiresLogin: true, qualities: ["standard", "exhigh"] },
      ...slot.manifest.lines,
    ],
  };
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

it("换源候选全失败时抛错，部分成功和无匹配仍返回正常批次", async () => {
  const hits = new Map<string, unknown[] | Error>([["qq", new Error("请求超时")], ["kw", new Error("连接失败")]]);
  const engine = runtime({ fallback: [{ platform: "qq", lineId: "a" }, { platform: "kw", lineId: "a" }] }, id => {
    const result = hits.get(id);
    if (result instanceof Error) throw result;
    return result ?? [];
  }, state => {
    state.plugins.push(installed("kw"));
  });
  const song = { id: "origin", name: "春天", singer: "林", interval: 210 };
  const search = () => engine.entries.switchCandidates({ platform: "wyy", quality: "320", song });
  try {
    await expect(search()).rejects.toThrow(/所有参与搜索的音源均搜索失败/);
    expect(JSON.parse(await engine.entries.switchCandidates({ platform: "wyy", target: "missing", song })))
      .toEqual({ batches: [] });
    hits.set("qq", []);
    expect(JSON.parse(await search())).toEqual({ batches: [{ source: "qq", list: [] }] });
    hits.set("kw", [{ ...song, id: "other", name: "冬天" }]);
    expect(JSON.parse(await search())).toEqual({ batches: [
      { source: "qq", list: [] }, { source: "kw", list: [] },
    ] });
  } finally {
    engine.close();
  }
});

it("官方线路保留质量 ID 并提供原生名称，普通线路不增加名称", async () => {
  const engine = runtime({ fallback: [], disabled: ["b", "c"] }, undefined, addWyyOfficialProfile);
  try {
    await engine.entries.setAuth({ source: "wyy", scope: "play", cookie: "demo" });
    const menu = JSON.parse(await engine.entries.routeOptions({ platform: "wyy", purpose: "play", quality: "320" }));
    expect(menu.lines.find((line: { lineId: string }) => line.lineId === "official:wyy"))
      .toMatchObject({ quality: "exhigh", qualityName: "极高" });
    expect(menu.lines.find((line: { lineId: string }) => line.lineId === "a"))
      .toMatchObject({ quality: "320" });
    expect(menu.lines.find((line: { lineId: string }) => line.lineId === "a")).not.toHaveProperty("qualityName");
  } finally {
    engine.close();
  }
});

it("手选跨源候选按目标平台档位匹配普通线路并严格预检取链", async () => {
  const engine = runtime({}, undefined, addWyyOfficialProfile, {
    qq: { fallback: [{ platform: "wyy", lineId: "a" }] },
  });
  const song = { id: "target", name: "春天", singer: "林", interval: 210 };
  const preferred = { platform: "wyy", lineId: "a", targetSong: song, strict: true };
  try {
    const preview = JSON.parse(await engine.entries.routePreview({ platform: "qq", quality: "exhigh",
      purpose: "play", strictQuality: true, preferred }));
    expect(preview.lines).toEqual([{ platform: "wyy", lineId: "a", quality: "320" }]);
    const result = JSON.parse(await engine.entries.getPlayUrl({ platform: "qq", id: "origin", name: "春天",
      singer: "林", duration: 210, quality: "exhigh", strictQuality: true, preferred }));
    expect(result.line).toMatchObject({ platform: "wyy", lineId: "a", targetSong: song });
    expect(result.resolvedQuality).toBe("exhigh");
    expect(result.actualQuality).toBe("320");
    expect(result.availability.state).toBe("playable");
  } finally {
    engine.close();
  }
});
