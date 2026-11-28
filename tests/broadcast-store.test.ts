// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useBroadcastStore } from "@/stores/broadcast";
import * as ipc from "@/services/ipc";
import type { BroadcastLine, BroadcastStation, BroadcastStatus } from "@/services/ipc";

// 广播 store 的韧性状态机：只 mock IPC 边界与播放器让路；i18n 用真字典。
const boundary = vi.hoisted(() => ({
  plays: [] as Array<{ stationId: string; lineName: string; url: string }>,
  playResults: [] as Array<"ok" | "fail" | "cancel">,
  refreshes: [] as string[],
  refreshFails: false,
  stopCalls: 0,
  pauseForAction: vi.fn(),
}));

function idleStatus(): BroadcastStatus {
  return { state: "idle", stationId: null, stationName: null, lineName: null, error: null };
}

function freshLine(): BroadcastLine {
  return { lineId: "l1", name: "高品质专线", url: "http://fresh.example/1.mp3", isHls: false };
}

vi.mock("@/services/ipc", () => ({
  broadcastCategories: vi.fn(async () => []),
  broadcastProvinces: vi.fn(async () => []),
  broadcastStations: vi.fn(async () => []),
  broadcastPublicStations: vi.fn(async () => []),
  broadcastCctvPresets: vi.fn(async () => []),
  broadcastStatus: vi.fn(async () => idleStatus()),
  broadcastPlay: vi.fn(async (args: Record<string, unknown>) => {
    boundary.plays.push({
      stationId: String(args.stationId),
      lineName: String(args.lineName),
      url: String(args.url),
    });
    const outcome = boundary.playResults.shift() ?? "ok";
    if (outcome === "cancel") throw new Error("broadcast_playback_cancelled");
    if (outcome === "fail") throw new Error("直播流读取失败：超时");
    return {
      state: "playing",
      stationId: String(args.stationId),
      stationName: String(args.stationName),
      lineName: String(args.lineName),
      error: null,
    };
  }),
  broadcastPause: vi.fn(async () => idleStatus()),
  broadcastResume: vi.fn(async () => idleStatus()),
  broadcastStop: vi.fn(async () => {
    boundary.stopCalls += 1;
    return idleStatus();
  }),
  broadcastSetVolume: vi.fn(async () => true),
  broadcastRefreshLines: vi.fn(async (stationId: string) => {
    boundary.refreshes.push(stationId);
    if (boundary.refreshFails) throw new Error("云听列表中找不到该电台");
    return [freshLine()];
  }),
}));

vi.mock("@/stores/player", () => ({
  usePlayerStore: {
    getState: () => ({ pauseForAction: boundary.pauseForAction }),
  },
}));

function twoLineStation(): BroadcastStation {
  return {
    id: "cloud_1",
    name: "测试广播",
    cover: null,
    region: "全国",
    tags: "官方专线",
    currentProgram: null,
    source: "cloud",
    lines: [
      { lineId: "l1", name: "高品质专线", url: "http://a.example/1.mp3", isHls: false },
      { lineId: "l2", name: "极速备用", url: "http://b.example/2.mp3", isHls: false },
    ],
    bitrate: null,
    votes: 1,
  };
}

describe("broadcast store 播放韧性", () => {
  beforeEach(() => {
    boundary.plays = [];
    boundary.playResults = [];
    boundary.refreshes = [];
    boundary.refreshFails = false;
    boundary.stopCalls = 0;
    boundary.pauseForAction.mockReset();
    vi.mocked(ipc.broadcastResume).mockClear();
    vi.mocked(ipc.broadcastCategories).mockReset().mockResolvedValue([]);
    vi.mocked(ipc.broadcastProvinces).mockReset().mockResolvedValue([]);
    vi.mocked(ipc.broadcastStations).mockReset().mockResolvedValue([]);
    vi.mocked(ipc.broadcastPublicStations).mockReset().mockResolvedValue([]);
    vi.mocked(ipc.broadcastStatus).mockReset().mockResolvedValue(idleStatus());
    window.localStorage.clear();
    useBroadcastStore.getState().stop();
    useBroadcastStore.setState({
      tab: "cloud",
      categories: [{ id: 1, name: "新闻" }, { id: 5, name: "音乐" }],
      provinces: [{ code: 0, name: "全国" }, { code: 110000, name: "北京" }, { code: 340000, name: "安徽" }],
      categoryId: 1,
      provinceCode: 110000,
      cloudStations: [],
      cloudLoading: false,
      cloudError: null,
      browserProvinceCode: 0,
      browserStations: [],
      browserLoading: false,
      browserError: null,
      cctvStations: [],
      favorites: [],
      playbackError: null,
      volume: 0.9,
    });
  });

  it.each([
    [{ code: 0, name: "国家" }, { code: 340000, name: "安徽" }],
    [{ code: 340000, name: "安徽" }],
  ].map(provinces => ({ provinces })))("首次云听请求默认全国，兼容地区目录 $provinces", async ({ provinces }) => {
    useBroadcastStore.setState({ categories: [], provinces: [], categoryId: 0, provinceCode: 0 });
    vi.mocked(ipc.broadcastCategories).mockResolvedValueOnce([{ id: 0, name: "全部" }, { id: 5, name: "音乐" }]);
    vi.mocked(ipc.broadcastProvinces).mockResolvedValueOnce(provinces);
    vi.mocked(ipc.broadcastStations).mockResolvedValueOnce([twoLineStation()]);
    await useBroadcastStore.getState().loadCloud();
    expect(ipc.broadcastStations).toHaveBeenCalledExactlyOnceWith(5, 0, false);
    expect(useBroadcastStore.getState().provinceCode).toBe(0);
    expect(useBroadcastStore.getState().provinces).toEqual([{ code: 0, name: "全国" }, { code: 340000, name: "安徽" }]);
    expect(useBroadcastStore.getState().cloudStations).toEqual([twoLineStation()]);
    expect(useBroadcastStore.getState().cloudError).toBeNull();
  });

  it.each([
    { selected: 340000, expected: 340000 },
    { selected: 999999, expected: 0 },
  ])("重载地区保留有效选择，无效选择回到全国：$selected", async ({ selected, expected }) => {
    useBroadcastStore.setState({ categories: [], provinces: [], categoryId: 5, provinceCode: selected });
    vi.mocked(ipc.broadcastCategories).mockResolvedValueOnce([{ id: 5, name: "音乐" }]);
    vi.mocked(ipc.broadcastProvinces).mockResolvedValueOnce([{ code: 340000, name: "安徽" }]);
    await useBroadcastStore.getState().loadCloud();
    expect(ipc.broadcastStations).toHaveBeenCalledExactlyOnceWith(5, expected, false);
    expect(useBroadcastStore.getState().provinceCode).toBe(expected);
  });

  it("分类目录未加载时提示重试", async () => {
    useBroadcastStore.setState({ categories: [], provinces: [], categoryId: 0, provinceCode: 0 });
    await useBroadcastStore.getState().loadCloud();
    expect(ipc.broadcastStations).not.toHaveBeenCalled();
    expect(useBroadcastStore.getState().cloudError).toContain("请重试");
  });

  it("从具体省份切回全国并刷新电台", async () => {
    useBroadcastStore.setState({ provinceCode: 340000, cloudStations: [{ ...twoLineStation(), region: "安徽" }] });
    vi.mocked(ipc.broadcastStations).mockResolvedValueOnce([twoLineStation()]);
    useBroadcastStore.getState().setProvince(0);
    expect(useBroadcastStore.getState().cloudStations).toEqual([]);
    expect(ipc.broadcastStations).toHaveBeenCalledExactlyOnceWith(1, 0, false);
    await vi.waitFor(() => expect(useBroadcastStore.getState().cloudStations).toEqual([twoLineStation()]));
    expect(useBroadcastStore.getState().cloudError).toBeNull();
    await useBroadcastStore.getState().loadCloud(true);
    expect(ipc.broadcastStations).toHaveBeenLastCalledWith(1, 0, true);
  });

  it("切换分类和地区清空旧列表，迟到结果不覆盖最终筛选", async () => {
    let resolveOld!: (stations: BroadcastStation[]) => void;
    let resolveNew!: (stations: BroadcastStation[]) => void;
    vi.mocked(ipc.broadcastStations)
      .mockImplementationOnce(() => new Promise(resolve => { resolveOld = resolve; }))
      .mockImplementationOnce(() => new Promise(resolve => { resolveNew = resolve; }));
    useBroadcastStore.setState({ cloudStations: [twoLineStation()] });
    useBroadcastStore.getState().setCategory(5);
    expect(useBroadcastStore.getState().cloudStations).toEqual([]);
    useBroadcastStore.getState().setProvince(340000);
    expect(ipc.broadcastStations).toHaveBeenLastCalledWith(5, 340000, false);
    const anhui = { ...twoLineStation(), id: "cloud_anhui", region: "安徽" };
    resolveNew([anhui]);
    await vi.waitFor(() => expect(useBroadcastStore.getState().cloudStations).toEqual([anhui]));
    resolveOld([twoLineStation()]);
    await Promise.resolve();
    expect(useBroadcastStore.getState().cloudStations).toEqual([anhui]);
    expect(useBroadcastStore.getState().cloudLoading).toBe(false);
  });

  it("旧分类请求失败不能提前结束新分类的加载状态", async () => {
    let rejectOld!: (error: Error) => void;
    let resolveNew!: (stations: BroadcastStation[]) => void;
    vi.mocked(ipc.broadcastStations)
      .mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectOld = reject; }))
      .mockImplementationOnce(() => new Promise(resolve => { resolveNew = resolve; }));
    const previous = useBroadcastStore.getState().loadCloud();
    useBroadcastStore.getState().setCategory(5);
    rejectOld(new Error("旧请求失败"));
    await previous;
    expect(useBroadcastStore.getState().cloudLoading).toBe(true);
    expect(useBroadcastStore.getState().cloudError).toBeNull();
    resolveNew([]);
    await vi.waitFor(() => expect(useBroadcastStore.getState().cloudLoading).toBe(false));
  });

  it("公网切换地区忽略旧响应，国家选项不作为省份传给公网搜索", async () => {
    let resolveOld!: (stations: BroadcastStation[]) => void;
    vi.mocked(ipc.broadcastPublicStations)
      .mockImplementationOnce(() => new Promise(resolve => { resolveOld = resolve; }));
    useBroadcastStore.setState({
      categories: [{ id: 0, name: "全部" }],
      provinces: [{ code: 0, name: "国家" }, { code: 340000, name: "安徽" }],
      browserStations: [twoLineStation()],
    });
    const previous = useBroadcastStore.getState().loadBrowser(0);
    await vi.waitFor(() => expect(ipc.broadcastPublicStations).toHaveBeenCalledWith(null, 200));
    const anhui = { ...twoLineStation(), id: "browser_anhui", source: "browser" as const };
    vi.mocked(ipc.broadcastPublicStations).mockResolvedValueOnce([anhui]);
    const next = useBroadcastStore.getState().loadBrowser(340000);
    expect(useBroadcastStore.getState().browserStations).toEqual([]);
    await next;
    expect(ipc.broadcastPublicStations).toHaveBeenLastCalledWith("安徽", 200);
    resolveOld([twoLineStation()]);
    await previous;
    expect(useBroadcastStore.getState().browserStations).toEqual([anhui]);
  });

  it("云听纯 HLS 电台在音乐播放时也能发起直播", async () => {
    const station = twoLineStation();
    station.lines = [{ lineId: "h", name: "高品质专线", url: "https://ytcast2.radio.cn/live.m3u8", isHls: true }];
    await useBroadcastStore.getState().play(station);
    expect(boundary.pauseForAction).toHaveBeenCalledOnce();
    expect(boundary.plays.map(call => call.url)).toEqual([station.lines[0].url]);
    expect(useBroadcastStore.getState().status.state).toBe("playing");
  });

  it("起播前把音乐播放器让路", async () => {
    await useBroadcastStore.getState().play(twoLineStation());
    expect(boundary.pauseForAction).toHaveBeenCalled();
    expect(boundary.plays).toHaveLength(1);
    expect(useBroadcastStore.getState().status.state).toBe("playing");
  });

  it("恢复广播也必须先等音乐暂停完成", async () => {
    await useBroadcastStore.getState().play(twoLineStation());
    useBroadcastStore.setState({ status: { ...useBroadcastStore.getState().status, state: "paused" } });
    let finishPause!: () => void;
    boundary.pauseForAction.mockImplementationOnce(() => new Promise<void>(resolve => { finishPause = resolve; }));
    const resume = useBroadcastStore.getState().resume();
    expect(ipc.broadcastResume).not.toHaveBeenCalled();
    finishPause();
    await resume;
    expect(ipc.broadcastResume).toHaveBeenCalledOnce();
  });

  it("恢复广播等待音乐让路期间停止，不再发出迟到的恢复请求", async () => {
    await useBroadcastStore.getState().play(twoLineStation());
    useBroadcastStore.setState({ status: { ...useBroadcastStore.getState().status, state: "paused" } });
    let finishPause!: () => void;
    boundary.pauseForAction.mockImplementationOnce(() => new Promise<void>(resolve => { finishPause = resolve; }));
    const resume = useBroadcastStore.getState().resume();
    useBroadcastStore.getState().stop();
    finishPause();
    await resume;
    expect(ipc.broadcastResume).not.toHaveBeenCalled();
    expect(useBroadcastStore.getState().status.state).toBe("idle");
  });

  it("音乐暂停失败时不启动广播，也不通过换线绕过暂停", async () => {
    boundary.pauseForAction.mockRejectedValueOnce(new Error("音乐暂停失败"));
    await useBroadcastStore.getState().play(twoLineStation());
    expect(boundary.plays).toHaveLength(0);
    expect(boundary.refreshes).toHaveLength(0);
    expect(useBroadcastStore.getState().status.state).toBe("error");
    expect(useBroadcastStore.getState().playbackError).toBe("音乐暂停失败");
  });

  it("音乐暂停失败时广播保持暂停", async () => {
    await useBroadcastStore.getState().play(twoLineStation());
    useBroadcastStore.setState({ status: { ...useBroadcastStore.getState().status, state: "paused" } });
    boundary.pauseForAction.mockRejectedValueOnce(new Error("音乐暂停失败"));
    await useBroadcastStore.getState().resume();
    expect(ipc.broadcastResume).not.toHaveBeenCalled();
    expect(useBroadcastStore.getState().status.state).toBe("paused");
    expect(useBroadcastStore.getState().playbackError).toBe("音乐暂停失败");
  });

  it("音乐接管后取消的广播请求不换线重试", async () => {
    boundary.playResults = ["cancel"];
    await useBroadcastStore.getState().play(twoLineStation());
    expect(boundary.plays).toHaveLength(1);
    expect(boundary.refreshes).toHaveLength(0);
    expect(useBroadcastStore.getState().status.state).toBe("idle");
    expect(useBroadcastStore.getState().playbackError).toBeNull();
    expect(useBroadcastStore.getState().currentStation).toBeNull();
  });

  it("恢复广播被音乐接管取消时清除直播会话", async () => {
    await useBroadcastStore.getState().play(twoLineStation());
    useBroadcastStore.setState({ status: { ...useBroadcastStore.getState().status, state: "paused" } });
    vi.mocked(ipc.broadcastResume).mockRejectedValueOnce(new Error("broadcast_playback_cancelled"));
    await useBroadcastStore.getState().resume();
    expect(useBroadcastStore.getState().status.state).toBe("idle");
    expect(useBroadcastStore.getState().currentStation).toBeNull();
    expect(useBroadcastStore.getState().playbackError).toBeNull();
    expect(boundary.plays).toHaveLength(1);
  });

  it("失败后顺序换线（不回绕）", async () => {
    boundary.playResults = ["fail", "ok"];
    await useBroadcastStore.getState().play(twoLineStation());
    await vi.waitFor(() => {
      expect(boundary.plays).toHaveLength(2);
    });
    expect(boundary.plays[0].url).toBe("http://a.example/1.mp3");
    expect(boundary.plays[1].url).toBe("http://b.example/2.mp3");
    expect(boundary.refreshes).toHaveLength(0);
    expect(useBroadcastStore.getState().status.state).toBe("playing");
  });

  it("线路耗尽后云听强制刷新最多两轮，仍失败则放弃并报错", async () => {
    boundary.playResults = ["fail", "fail", "fail", "fail"];
    await useBroadcastStore.getState().play(twoLineStation());
    await vi.waitFor(() => {
      expect(boundary.refreshes).toHaveLength(2);
    });
    expect(boundary.plays).toHaveLength(4);
    const state = useBroadcastStore.getState();
    expect(state.status.state).toBe("error");
    expect(state.playbackError).toContain("直播流读取失败");
    expect(boundary.pauseForAction).toHaveBeenCalledTimes(4);
  });

  it("刷新拿到新线路后能恢复播放", async () => {
    boundary.playResults = ["fail", "fail", "ok"];
    await useBroadcastStore.getState().play(twoLineStation());
    await vi.waitFor(() => {
      expect(boundary.refreshes).toHaveLength(1);
    });
    await vi.waitFor(() => {
      expect(useBroadcastStore.getState().status.state).toBe("playing");
    });
    expect(boundary.plays[2].url).toBe("http://fresh.example/1.mp3");
  });

  it("公网电台线路耗尽不走云听刷新（source 不是 cloud）", async () => {
    boundary.playResults = ["fail", "fail", "fail"];
    const station = twoLineStation();
    station.source = "browser";
    station.id = "browser_x";
    await useBroadcastStore.getState().play(station);
    await vi.waitFor(() => {
      expect(useBroadcastStore.getState().status.state).toBe("error");
    });
    expect(boundary.refreshes).toHaveLength(0);
    expect(boundary.plays).toHaveLength(2);
  });

  it("后端 error 状态事件同样触发换线", async () => {
    await useBroadcastStore.getState().play(twoLineStation());
    await vi.waitFor(() => {
      expect(useBroadcastStore.getState().status.state).toBe("playing");
    });
    useBroadcastStore
      .getState()
      .onStatus({ state: "error", stationId: "cloud_1", stationName: "测试广播", lineName: "高品质专线", error: "直播流已中断" });
    await vi.waitFor(() => {
      expect(boundary.plays).toHaveLength(2);
    });
    expect(boundary.plays[1].url).toBe("http://b.example/2.mp3");
  });

  it("stop 让在途重试链失效并调用后端停止", async () => {
    boundary.playResults = ["fail", "fail", "fail"];
    const playPromise = useBroadcastStore.getState().play(twoLineStation());
    useBroadcastStore.getState().stop();
    await playPromise;
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(boundary.stopCalls).toBeGreaterThanOrEqual(2);
    expect(useBroadcastStore.getState().status.state).toBe("idle");
    const before = boundary.plays.length;
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(boundary.plays.length).toBeLessThanOrEqual(before + 1);
  });

  it("收藏写入并读回 localStorage", () => {
    const station = twoLineStation();
    useBroadcastStore.getState().toggleFavorite(station);
    expect(useBroadcastStore.getState().favorites).toHaveLength(1);
    const raw = window.localStorage.getItem("quietmusic.broadcast.favorites");
    expect(raw).toContain("cloud_1");
    useBroadcastStore.getState().toggleFavorite(station);
    expect(useBroadcastStore.getState().favorites).toHaveLength(0);
    expect(window.localStorage.getItem("quietmusic.broadcast.favorites")).toBe("[]");
  });

  it("keeps the selected station after failure, retries it and ignores stopped-session events", async () => {
    const station = { ...twoLineStation(), source: "browser" as const };
    boundary.playResults = ["fail", "fail"];
    await useBroadcastStore.getState().play(station);
    await vi.waitFor(() => expect(useBroadcastStore.getState().status.state).toBe("error"));
    expect(useBroadcastStore.getState().currentStation).toEqual(station);
    useBroadcastStore.getState().onStatus({ state: "playing", stationId: station.id, stationName: station.name, lineName: "高品质专线", error: null });
    expect(useBroadcastStore.getState().status.state).toBe("error");
    await useBroadcastStore.getState().retry();
    expect(useBroadcastStore.getState().status.state).toBe("playing");
    useBroadcastStore.getState().stop();
    useBroadcastStore.getState().onStatus({ state: "playing", stationId: station.id, stationName: station.name, lineName: "高品质专线", error: null });
    expect(useBroadcastStore.getState().status.state).toBe("idle");
    expect(useBroadcastStore.getState().currentStation).toBeNull();
  });

  it("native idle while switching streams does not discard the pending station", async () => {
    await useBroadcastStore.getState().play(twoLineStation());
    useBroadcastStore.getState().onStatus({ state: "idle", stationId: null, stationName: null, lineName: null, error: null });
    expect(useBroadcastStore.getState().status.stationId).toBe("cloud_1");
    useBroadcastStore.getState().onStatus({ state: "playing", stationId: "old", stationName: "Old station", lineName: "old", error: null });
    expect(useBroadcastStore.getState().status.stationId).toBe("cloud_1");
  });

  it("unavailable station cancels the previous pending stream and retains the selected station", async () => {
    let release!: () => void;
    boundary.pauseForAction.mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }));
    const previous = useBroadcastStore.getState().play(twoLineStation());
    const unavailable = { ...twoLineStation(), id: "unavailable", lines: [] };
    await useBroadcastStore.getState().play(unavailable);
    release();
    await previous;
    expect(boundary.plays).toHaveLength(0);
    expect(useBroadcastStore.getState().currentStation?.id).toBe("unavailable");
    useBroadcastStore.getState().onStatus(idleStatus());
    expect(useBroadcastStore.getState().status.state).toBe("error");
    await useBroadcastStore.getState().play({ ...unavailable, id: "empty", lines: [] });
    expect(useBroadcastStore.getState().currentStation?.id).toBe("empty");
    expect(useBroadcastStore.getState().status.stationId).toBe("empty");
    expect(useBroadcastStore.getState().status.state).toBe("error");
  });

  it("restores native live controls without opening the directory and ignores a read completed after stop", async () => {
    const station = twoLineStation();
    const native: BroadcastStatus = { state: "playing", stationId: station.id, stationName: station.name, lineName: station.lines[0].name, error: null };
    useBroadcastStore.setState({ favorites: [station] });
    vi.mocked(ipc.broadcastStatus).mockResolvedValueOnce(native);
    await useBroadcastStore.getState().hydratePlayback();
    expect(useBroadcastStore.getState().status).toEqual(native);
    expect(useBroadcastStore.getState().currentStation).toEqual(station);
    expect(boundary.plays).toHaveLength(0);
    useBroadcastStore.getState().stop();
    let release!: (value: BroadcastStatus) => void;
    vi.mocked(ipc.broadcastStatus).mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const reading = useBroadcastStore.getState().hydratePlayback();
    useBroadcastStore.getState().stop();
    release(native);
    await reading;
    expect(useBroadcastStore.getState().status.state).toBe("idle");
    expect(useBroadcastStore.getState().currentStation).toBeNull();
  });
});
