// 音源账号开关（per-source 化）：核心要守住的是
// 1) 解析链优先级：per-source 表 → 旧全局键（升级继承）→ 双开；
// 2) 开关只影响**该源该面**——关 B 站的播放登录态不能动网易的任何面；
// 3) 坏设置只损失「记住的选择」，绝不让注入整体失效。
// v10 的官方线路档位展示走 lib/source-auth 的播放面登录态判定 +
// stores/sourceRegistry 的档位切换，无独立配置表（2026-10-25 需求澄清后撤除）。
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  store: new Map<string, string>(),
  sets: [] as { scope: "meta" | "play"; source?: string; cookie?: string }[],
  clears: [] as { scope: "meta" | "play"; source?: string }[],
  setThrows: false,
  setWait: null as Promise<void> | null,
  failMetaClear: false,
  playClearWait: null as Promise<void> | null,
}));

vi.mock("@/services/ipc", () => ({
  clearPlayUrlCache: vi.fn(async () => 0),
  getSetting: (key: string) => Promise.resolve(state.store.get(key) ?? null),
  setSetting: (key: string, value: string) => {
    state.store.set(key, value);
    return Promise.resolve();
  },
  SOURCE_PLUGINS_CHANGED_EVENT: "source-plugins-changed",
}));

vi.mock("@/source-scripts", () => ({
  authSetCredential: (scope: "meta" | "play", source: string, cookie: string) => {
    if (state.setThrows) return Promise.reject(new Error("engine not ready"));
    state.sets.push({ scope, source, cookie });
    return state.setWait ?? Promise.resolve();
  },
  authClearCredential: (scope: "meta" | "play", source?: string) => {
    state.clears.push({ scope, source });
    if (scope === "meta" && state.failMetaClear) return Promise.reject(new Error("metadata unavailable"));
    return scope === "play" && state.playClearWait ? state.playClearWait : Promise.resolve();
  },
}));

vi.mock("@/source-engine/client", () => ({
  onEnginePhaseChange: () => () => undefined,
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: async () => () => undefined,
}));

import {
  ensureSourceAuthInjected,
  markSourceAuthAccountExpired,
  readSourceAuthAccounts,
  parseSourceAuthToggles,
  readSourceAuthTogglesFor,
  removeSourceAuthAccount,
  resetSourceAuthCaches,
  saveSourceAuthAccount,
  setSourceAuthToggle,
} from "@/lib/source-auth";
import {
  SOURCE_AUTH_ACCOUNTS_KEY,
  SOURCE_AUTH_TOGGLES_KEY,
  SOURCE_AUTH_USE_META_KEY,
  SOURCE_AUTH_USE_PLAY_KEY,
} from "@/lib/storageKeys";

const USER = {
  id: "1",
  nickname: "测试用户",
  avatar: "",
  vip: false,
  vipLabel: "",
} as const;

function seedAccount(source: string): void {
  const raw = JSON.parse(state.store.get(SOURCE_AUTH_ACCOUNTS_KEY) ?? "{}");
  raw[source] = { cookie: `${source}-cookie`, user: USER, savedAt: "2026-10-24T00:00:00.000Z" };
  state.store.set(SOURCE_AUTH_ACCOUNTS_KEY, JSON.stringify(raw));
}

beforeEach(() => {
  state.store.clear();
  state.sets.length = 0;
  state.clears.length = 0;
  state.setThrows = false;
  state.setWait = null;
  state.failMetaClear = false;
  state.playClearWait = null;
  resetSourceAuthCaches();
});

describe("credential transition serialization", () => {
  it("logout waits for an older injection and leaves both scopes clear", async () => {
    let release!: () => void;
    state.setWait = new Promise<void>(resolve => { release = resolve; });
    const saving = saveSourceAuthAccount("bili", "test-session", USER);
    await vi.waitFor(() => expect(state.sets).toHaveLength(1));
    const removing = removeSourceAuthAccount("bili");
    release();
    await Promise.all([saving, removing]);
    expect(state.clears.slice(-2)).toEqual([{ scope: "meta", source: "bili" }, { scope: "play", source: "bili" }]);
    expect(JSON.parse(state.store.get(SOURCE_AUTH_ACCOUNTS_KEY)!)).toEqual({});
    const { clearPlayUrlCache } = await import("@/services/ipc");
    expect(vi.mocked(clearPlayUrlCache).mock.calls).toEqual([
      [undefined, "begin"], [undefined, "end"],
      [undefined, "begin"], [undefined, "end"],
    ]);
  });

  it.each(["logout", "expired"])("waits for play revocation despite a failed metadata clear on %s", async action => {
    const { clearPlayUrlCache } = await import("@/services/ipc");
    vi.mocked(clearPlayUrlCache).mockClear();
    seedAccount("bili");
    const { bili } = await readSourceAuthAccounts();
    state.failMetaClear = true;
    let release!: () => void;
    state.playClearWait = new Promise<void>(resolve => { release = resolve; });
    let finished = false;
    const transition = (action === "logout" ? removeSourceAuthAccount("bili") : markSourceAuthAccountExpired("bili", bili))
      .finally(() => { finished = true; });
    try {
      await vi.waitFor(() => expect(state.clears).toContainEqual({ scope: "play", source: "bili" }));
      expect(finished).toBe(false);
      expect(vi.mocked(clearPlayUrlCache).mock.calls).toEqual([[undefined, "begin"]]);
    } finally {
      release();
      await transition;
    }
    expect(vi.mocked(clearPlayUrlCache).mock.calls).toEqual([[undefined, "begin"], [undefined, "end"]]);
  });

  it("failed injection still fences in-flight results and does not block the next mutation", async () => {
    const { clearPlayUrlCache } = await import("@/services/ipc");
    vi.mocked(clearPlayUrlCache).mockClear();
    state.setThrows = true;
    await expect(saveSourceAuthAccount("bili", "test-session", USER)).rejects.toThrow("engine not ready");
    expect(state.clears).toEqual([{ scope: "play", source: "bili" }]);
    expect(vi.mocked(clearPlayUrlCache).mock.calls).toEqual([[undefined, "begin"], [undefined, "end"]]);
    state.setThrows = false;
    await removeSourceAuthAccount("bili");
    expect(state.clears.slice(-2)).toEqual([{ scope: "meta", source: "bili" }, { scope: "play", source: "bili" }]);
  });
});

describe("parseSourceAuthToggles", () => {
  it("坏输入一律归空表，不抛错", () => {
    expect(parseSourceAuthToggles(null)).toEqual({});
    expect(parseSourceAuthToggles("   ")).toEqual({});
    expect(parseSourceAuthToggles("{{{")).toEqual({});
    expect(parseSourceAuthToggles("[]")).toEqual({});
    expect(parseSourceAuthToggles('"x"')).toEqual({});
  });

  it("形状不对的源条目丢弃，正常条目保留", () => {
    const raw = JSON.stringify({
      bili: { useMeta: true, usePlay: false },
      wyy: { useMeta: "yes", usePlay: true }, // 布尔缺失
      kw: null,
      "bad source!": { useMeta: true, usePlay: true }, // 源名非法
    });
    expect(parseSourceAuthToggles(raw)).toEqual({ bili: { useMeta: true, usePlay: false } });
  });
});

describe("生效开关解析链（per-source 表 → 旧全局键 → 登录态缺省）", () => {
  it("未登录的源也用同一缺省：数据面开 / 播放面关（2026-10-27 用户定稿）", async () => {
    expect(await readSourceAuthTogglesFor("bili")).toEqual({ useMeta: true, usePlay: false });
  });

  it("已登录但什么都没配置过 = 数据面开 / 播放面关（2026-10-27 用户定稿缺省）", async () => {
    seedAccount("bili");
    expect(await readSourceAuthTogglesFor("bili")).toEqual({ useMeta: true, usePlay: false });
  });

  it("旧全局键残留双开（=旧缺省，无用户意图）不当继承源，回落新缺省", async () => {
    // 用户库里几乎必然留着这对键：旧版缺省就是双开，所以 true/true 与「从没
    // 动过」不可区分。若整体继承，新缺省（数据开/播放关）会被永久盖住。
    state.store.set(SOURCE_AUTH_USE_META_KEY, "true");
    state.store.set(SOURCE_AUTH_USE_PLAY_KEY, "true");
    expect(await readSourceAuthTogglesFor("migu")).toEqual({ useMeta: true, usePlay: false });
  });

  it("旧全局键半配置按原语义继承：缺的那面=关（与升级前 readSourceAuthToggles 完全同口径）", async () => {
    state.store.set(SOURCE_AUTH_USE_META_KEY, "false");
    seedAccount("bili");
    expect(await readSourceAuthTogglesFor("bili")).toEqual({ useMeta: false, usePlay: false });
  });

  it("旧全局键成对写入时整体继承（登录态下）", async () => {
    state.store.set(SOURCE_AUTH_USE_META_KEY, "false");
    state.store.set(SOURCE_AUTH_USE_PLAY_KEY, "true");
    seedAccount("bili");
    expect(await readSourceAuthTogglesFor("bili")).toEqual({ useMeta: false, usePlay: true });
  });

  it("per-source 表优先于旧全局键", async () => {
    state.store.set(SOURCE_AUTH_USE_META_KEY, "false");
    state.store.set(SOURCE_AUTH_USE_PLAY_KEY, "false");
    state.store.set(
      SOURCE_AUTH_TOGGLES_KEY,
      JSON.stringify({ bili: { useMeta: true, usePlay: false } }),
    );
    expect(await readSourceAuthTogglesFor("bili")).toEqual({ useMeta: true, usePlay: false });
    // 未登录的未物化源走同一条链：这里命中旧全局键 → 双关（与登录态无关）
    expect(await readSourceAuthTogglesFor("wyy")).toEqual({ useMeta: false, usePlay: false });
  });
});

describe("saveSourceAuthAccount", () => {
  it("首登物化「数据面开 / 播放面关」并只注入该开的面", async () => {
    await saveSourceAuthAccount("bili", "SESSDATA=fake", USER);
    const map = JSON.parse(state.store.get(SOURCE_AUTH_TOGGLES_KEY) ?? "{}");
    expect(map.bili).toEqual({ useMeta: true, usePlay: false });
    expect(state.sets).toEqual([{ scope: "meta", source: "bili", cookie: "SESSDATA=fake" }]);
    expect(state.clears).toEqual([{ scope: "play", source: "bili" }]);
  });

  it("升级用户全局关着 play 时，新登录的源继承关态（不绕过用户选择）", async () => {
    state.store.set(SOURCE_AUTH_USE_META_KEY, "true");
    state.store.set(SOURCE_AUTH_USE_PLAY_KEY, "false");
    await saveSourceAuthAccount("bili", "SESSDATA=fake", USER);
    const map = JSON.parse(state.store.get(SOURCE_AUTH_TOGGLES_KEY) ?? "{}");
    expect(map.bili).toEqual({ useMeta: true, usePlay: false });
    expect(state.sets.map((c) => `${c.scope}:${c.source}`)).toEqual(["meta:bili"]);
    expect(state.clears).toContainEqual({ scope: "play", source: "bili" });
  });

  it("已物化的源重新登录不覆盖开关选择", async () => {
    state.store.set(
      SOURCE_AUTH_TOGGLES_KEY,
      JSON.stringify({ bili: { useMeta: false, usePlay: false } }),
    );
    await saveSourceAuthAccount("bili", "SESSDATA=fake", USER);
    const map = JSON.parse(state.store.get(SOURCE_AUTH_TOGGLES_KEY) ?? "{}");
    expect(map.bili).toEqual({ useMeta: false, usePlay: false });
    expect(state.sets).toEqual([]);
    expect(state.clears).toEqual([
      { scope: "meta", source: "bili" },
      { scope: "play", source: "bili" },
    ]);
  });
});

describe("setSourceAuthToggle（按源独立）", () => {
  it("关一个源的 play 面只清单源单面，别的源不动", async () => {
    seedAccount("bili");
    seedAccount("wyy");
    // 缺省播放面是关的，先打开再关掉，才走得到「清单面」这条路径
    await setSourceAuthToggle("bili", "play", true);
    state.sets.length = 0;
    state.clears.length = 0;
    await setSourceAuthToggle("bili", "play", false);
    expect(state.clears).toEqual([{ scope: "play", source: "bili" }]);
    // 已成功注入的 meta 会话保持原对象，不因 PLAY-only 变化重设；wyy 也不受影响。
    expect(state.sets.map((c) => `${c.scope}:${c.source}`)).toEqual([]);
    // 开关表里只有 bili 被物化，wyy 留在解析链下一级（旧全局/缺省）
    const map = JSON.parse(state.store.get(SOURCE_AUTH_TOGGLES_KEY) ?? "{}");
    expect(map).toEqual({ bili: { useMeta: true, usePlay: false } });
  });

  it("切换把旧全局值一并物化进表（此后旧键不再影响该源）", async () => {
    state.store.set(SOURCE_AUTH_USE_META_KEY, "false");
    state.store.set(SOURCE_AUTH_USE_PLAY_KEY, "true");
    seedAccount("bili");
    await setSourceAuthToggle("bili", "play", false);
    const map = JSON.parse(state.store.get(SOURCE_AUTH_TOGGLES_KEY) ?? "{}");
    expect(map.bili).toEqual({ useMeta: false, usePlay: false });
  });

  it("值没变化时短路：不写库不注入", async () => {
    state.store.set(
      SOURCE_AUTH_TOGGLES_KEY,
      JSON.stringify({ bili: { useMeta: true, usePlay: true } }),
    );
    seedAccount("bili");
    await setSourceAuthToggle("bili", "meta", true);
    expect(state.sets).toEqual([]);
    expect(state.clears).toEqual([]);
  });
});

describe("退出登录 / 全量对账", () => {
  it("退出只清该源两面，开关选择保留", async () => {
    seedAccount("bili");
    seedAccount("wyy");
    state.store.set(
      SOURCE_AUTH_TOGGLES_KEY,
      JSON.stringify({ bili: { useMeta: false, usePlay: true } }),
    );
    await removeSourceAuthAccount("bili");
    expect(state.clears).toEqual([
      { scope: "meta", source: "bili" },
      { scope: "play", source: "bili" },
    ]);
    expect(JSON.parse(state.store.get(SOURCE_AUTH_TOGGLES_KEY) ?? "{}").bili).toEqual({
      useMeta: false,
      usePlay: true,
    });
  });

  it("ensureSourceAuthInjected 按源逐面对账：关的面显式清，引擎炸了整轮吞掉", async () => {
    seedAccount("bili"); // 数据开 / 播放关
    seedAccount("wyy"); // meta 关 / play 开
    state.store.set(
      SOURCE_AUTH_TOGGLES_KEY,
      JSON.stringify({ wyy: { useMeta: false, usePlay: true } }),
    );
    await ensureSourceAuthInjected();
    expect(state.sets.map((c) => `${c.scope}:${c.source}`).sort()).toEqual([
      "meta:bili",
      "play:wyy",
    ]);
    expect(state.clears).toEqual([
      { scope: "play", source: "bili" },
      { scope: "meta", source: "wyy" },
    ]);

    state.setThrows = true;
    state.sets.length = 0;
    await expect(ensureSourceAuthInjected()).resolves.toBeUndefined();
    expect(state.sets).toEqual([]);
  });
});

