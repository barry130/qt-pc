// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DynamicIsland } from "@/components/player/DynamicIsland";
import { IslandBridge } from "@/components/player/IslandBridge";
import { IslandPreferences } from "@/components/settings/sections/IslandPreferences";
import { searchSettings } from "@/lib/settings-search";
import { useLocaleStore } from "@/lib/i18n";
import { usePlayerStore } from "@/stores/player";
import { useBroadcastStore } from "@/stores/broadcast";
import {
  islandDefaults, type IslandOptions, type IslandSnapshot, type MonitorOptions, type MonitorSnapshot,
} from "@/services/island";
import type { Track } from "@/types";

const lookup = vi.hoisted(() => vi.fn());
const cacheEvents = vi.hoisted(() => new Set<(track: Track, cross: null, lyric: { lrc: string; translation: string }) => void>());
vi.mock("@/lib/localOnline", async importOriginal => ({
  ...await importOriginal<typeof import("@/lib/localOnline")>(),
  getPlaybackLyric: lookup,
  onPlaybackLyricCached(listener: Parameters<typeof cacheEvents.add>[0]) {
    cacheEvents.add(listener);
    return () => { cacheEvents.delete(listener); };
  },
}));

const bus = vi.hoisted(() => {
  const listeners = new Map<string, Set<(event: { payload: unknown }) => void>>();
  function send(name: string, payload: unknown) {
    listeners.get(name)?.forEach(callback => callback({ payload }));
  }
  return {
    listeners, send,
    get: vi.fn(async () => true),
    set: vi.fn(async (enabled: boolean) => enabled),
    getOptions: vi.fn(async (): Promise<IslandOptions> => islandDefaults),
    setOptions: vi.fn(async (_options: IslandOptions) => {}),
    previewOptions: vi.fn(async (_options: IslandOptions) => {}),
    sample: vi.fn<(compact: boolean) => Promise<MonitorSnapshot>>(),
    resize: vi.fn(async (_expanded: boolean, _lyrics: boolean, _calendar?: boolean, _monitor?: boolean) => {}),
    action: vi.fn(async (name: string) => send("island-control", name)),
    emitTo: vi.fn(async (_label: string, name: string, payload: unknown) => send(name, payload)),
  };
});

it("直接应用控件变化，保存失败保留新值，重试后可以一键恢复", async () => {
  render(<IslandPreferences />);
  const width = await screen.findByRole("slider", { name: "收起宽度" });
  expect(screen.queryByRole("button", { name: "保存" })).toBeNull();
  expect(screen.queryByRole("button", { name: "取消" })).toBeNull();
  bus.setOptions.mockRejectedValueOnce(new Error("保存失败"));
  fireEvent.change(width, { target: { value: "420" } });
  fireEvent.click(screen.getByRole("switch", { name: "展开时显示译文" }));
  expect((await screen.findByRole("alert")).textContent).toBe("保存失败");
  expect(width.getAttribute("aria-valuetext")).toBe("420 px");
  fireEvent.click(button("重试"));
  await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
  expect(bus.setOptions.mock.calls).toEqual([
    [{ ...islandDefaults, width: 420, showTranslation: false }],
    [{ ...islandDefaults, width: 420, showTranslation: false }],
  ]);
  fireEvent.click(button("恢复默认"));
  await waitFor(() => expect(bus.setOptions).toHaveBeenLastCalledWith(islandDefaults));
  expect(width.getAttribute("aria-valuetext")).toBe("330 px");
});

it("收起和展开能分别调整，也能同步并在取消同步后恢复原来的宽度和行数", async () => {
  render(<IslandPreferences />);
  const expanded = await screen.findByRole("slider", { name: "展开宽度" });
  fireEvent.change(expanded, { target: { value: "516" } });
  fireEvent.pointerUp(expanded);
  const link = screen.getByRole("switch", { name: "展开时沿用收起宽度和行数" });
  fireEvent.click(link);
  expect(expanded.getAttribute("aria-valuetext")).toBe("330 px");
  expect(expanded.hasAttribute("disabled")).toBe(true);
  const lines = screen.getByRole("radiogroup", { name: "展开时的歌词行数" });
  expect(lines.querySelector("[aria-checked=true]")?.textContent).toBe("1");
  expect(lines.getAttribute("aria-disabled")).toBe("true");
  fireEvent.click(link);
  expect(expanded.getAttribute("aria-valuetext")).toBe("516 px");
  expect(lines.querySelector("[aria-checked=true]")?.textContent).toBe("3");
  await waitFor(() => expect(bus.setOptions).toHaveBeenLastCalledWith({ ...islandDefaults, expandedWidth: 516 }));
});

it("拖动合并预览，松手前暂停也会保存，切页立即提交末值", async () => {
  const view = render(<IslandPreferences />);
  const width = await screen.findByRole("slider", { name: "收起宽度" });
  vi.useFakeTimers();
  try {
    for (let value = 401; value <= 430; value++) {
      fireEvent.change(width, { target: { value: String(value) } });
    }
    await act(() => vi.advanceTimersByTimeAsync(40));
    expect(bus.previewOptions.mock.calls).toEqual([[{ ...islandDefaults, width: 430 }]]);
    expect(bus.setOptions).not.toHaveBeenCalled();
    await act(() => vi.advanceTimersByTimeAsync(300));
    expect(bus.setOptions.mock.calls).toEqual([[{ ...islandDefaults, width: 430 }]]);
    fireEvent.change(width, { target: { value: "510" } });
    view.unmount();
    await act(() => vi.advanceTimersByTimeAsync(500));
    expect(bus.setOptions).toHaveBeenCalledTimes(2);
    expect(bus.setOptions).toHaveBeenLastCalledWith({ ...islandDefaults, width: 510 });
    expect(bus.previewOptions).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});

it("慢预览与封面、时钟等连续更改串行，返回设置时读到最后一项", async () => {
  const pending = deferred<void>();
  bus.previewOptions.mockReturnValueOnce(pending.promise);
  const view = render(<IslandPreferences />);
  const width = await screen.findByRole("slider", { name: "收起宽度" });
  fireEvent.change(width, { target: { value: "455" } });
  await waitFor(() => expect(bus.previewOptions).toHaveBeenCalledOnce());
  fireEvent.click(screen.getByRole("switch", { name: "显示封面" }));
  fireEvent.click(screen.getByRole("radio", { name: "12 小时" }));
  view.unmount();
  const last = { ...islandDefaults, width: 455, showCover: false, hour12: true };
  bus.getOptions.mockResolvedValueOnce(last);
  render(<IslandPreferences />);
  expect(bus.getOptions).toHaveBeenCalledOnce();
  expect(bus.setOptions).not.toHaveBeenCalled();
  await act(async () => pending.resolve());
  expect(bus.setOptions).toHaveBeenLastCalledWith(last);
  expect((await screen.findByRole("slider", { name: "收起宽度" })).getAttribute("aria-valuetext")).toBe("455 px");
});

it.each(["macos", "linux"])("%s 不显示灵动岛导航与搜索，不启动 IPC", platform => {
  vi.stubEnv("TAURI_ENV_PLATFORM", platform);
  render(<IslandBridge />);
  expect(searchSettings("灵动岛").filter(match => match.section === "island")).toEqual([]);
  expect(searchSettings("").filter(match => match.section === "island")).toEqual([]);
  expect(bus.listeners.size).toBe(0);
  expect(bus.get).not.toHaveBeenCalled();
});

it("收起穿透时只用快捷操作展开，空闲时打开以周日起始的日历", async () => {
  bus.getOptions.mockResolvedValueOnce({ ...islandDefaults, clickThrough: true, calendarOnIdle: true, sundayFirst: true });
  render(<DynamicIsland />);
  const island = screen.getByRole("main");
  await waitFor(() => expect(island.style.opacity).toBe("0.75"));
  fireEvent.mouseEnter(island);
  expect(bus.resize).not.toHaveBeenCalled();
  act(() => bus.send("island-toggle-panel", null));
  const calendar = await screen.findByRole("region", { name: "日历" });
  expect(calendar.querySelector(".island-days b")?.textContent).toBe("日");
  expect(bus.resize).toHaveBeenCalledWith(true, false, true);
  fireEvent.click(button("下个月"));
  fireEvent.click(button("今天"));
  expect(calendar.querySelector('[aria-current="date"]')).toBeTruthy();
  fireEvent.keyDown(document.body, { key: "Escape" });
  await screen.findByRole("button", { name: "展开灵动岛" });
  expect(document.activeElement).toBe(button("展开灵动岛"));
  expect(island.style.opacity).toBe("0.75");
});

vi.mock("@tauri-apps/api/event", () => ({
  emitTo: bus.emitTo,
  emit: vi.fn(async () => {}),
  listen: async (name: string, listener: (event: { payload: unknown }) => void) => {
    if (!bus.listeners.has(name)) bus.listeners.set(name, new Set());
    const group = bus.listeners.get(name)!;
    group.add(listener);
    return () => group.delete(listener);
  },
}));
vi.mock("@/services/island", async importOriginal => ({
  ...await importOriginal<typeof import("@/services/island")>(),
  getIslandOptions: bus.getOptions,
  setIslandOptions: bus.setOptions,
  previewIslandOptions: bus.previewOptions,
  getIslandEnabled: bus.get,
  setIslandEnabled: bus.set,
  setIslandExpanded: bus.resize,
  sampleIslandMonitor: bus.sample,
  islandAction: bus.action,
}));

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("TAURI_ENV_PLATFORM", "windows");
  lookup.mockResolvedValue({ lrc: "", translation: "" });
  bus.listeners.clear();
  useLocaleStore.getState().setLocale("zh-CN");
  usePlayerStore.setState(usePlayerStore.getInitialState());
  useBroadcastStore.setState(useBroadcastStore.getInitialState());
});

afterEach(() => vi.unstubAllEnvs());

const button = (name: string) => screen.getByRole("button", { name });

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

it("设置可搜索，托盘和小窗的切换优先于迟到的初始值，操作失败保持原状态", async () => {
  const delayed = deferred<boolean>();
  bus.get.mockReturnValueOnce(delayed.promise);
  expect(searchSettings("开启灵动岛")).toContainEqual(expect.objectContaining({ section: "island", focus: "island.enable" }));
  render(<IslandPreferences />);
  const control = screen.getByRole("switch", { name: "开启灵动岛" });
  await waitFor(() => expect(bus.get).toHaveBeenCalled());
  await act(async () => {
    bus.send("island-window-changed", true);
    delayed.resolve(false);
  });
  expect(control.getAttribute("aria-checked")).toBe("true");
  bus.set.mockRejectedValueOnce(new Error("写入失败"));
  fireEvent.click(control);
  await screen.findByRole("alert");
  expect(control.getAttribute("aria-checked")).toBe("true");
  fireEvent.click(control);
  await waitFor(() => expect(control.getAttribute("aria-checked")).toBe("false"));
  fireEvent.click(control);
  await waitFor(() => expect(control.getAttribute("aria-checked")).toBe("true"));
  expect(bus.set.mock.calls).toEqual([[false], [false], [true]]);
  act(() => bus.send("island-window-changed", false));
  expect(control.getAttribute("aria-checked")).toBe("false");
});

it("小窗先启动也能收到主窗快照，收起后释放进度监听，关闭后主窗停止转发", async () => {
  const toggle = vi.fn(async () => {});
  const prevTrack = vi.fn(async () => {});
  const nextTrack = vi.fn(async () => {});
  usePlayerStore.setState({
    state: {
      ...usePlayerStore.getState().state!,
      track: { title: "月光", singer: "弦乐团", platform: "local", id: "track" } as Track,
      queueLen: 3, status: "playing", playUrl: "private-url",
    },
    durationMs: 120000, positionMs: 30000, toggle, prevTrack, nextTrack,
  });
  render(<DynamicIsland />);
  await waitFor(() => expect(bus.action).toHaveBeenCalledWith("ready"));
  render(<IslandBridge />);
  await screen.findByText("月光");
  expect(bus.listeners.get("position-changed")?.size ?? 0).toBe(0);
  expect(JSON.stringify(bus.emitTo.mock.calls)).not.toContain("private-url");
  fireEvent.click(button("展开灵动岛"));
  await screen.findByText("弦乐团");
  await waitFor(() => expect(bus.listeners.get("position-changed")?.size).toBe(1));
  expect(screen.getByText("0:30")).toBeTruthy();
  act(() => bus.send("position-changed", { positionMs: 61000, durationMs: 120000 }));
  expect(screen.getByText("1:01")).toBeTruthy();
  for (const label of ["暂停", "上一首", "下一首", "显示主窗口"]) fireEvent.click(button(label));
  for (const method of [toggle, prevTrack, nextTrack]) expect(method).toHaveBeenCalledTimes(1);
  expect(bus.action).toHaveBeenCalledWith("main");
  fireEvent.keyDown(button("暂停"), { key: "Escape" });
  await screen.findByRole("button", { name: "展开灵动岛" });
  expect(bus.listeners.get("position-changed")?.size).toBe(0);
  fireEvent.click(button("展开灵动岛"));
  fireEvent.click(await screen.findByRole("button", { name: "关闭灵动岛" }));
  expect(bus.set).toHaveBeenCalledWith(false);
  act(() => bus.send("island-window-changed", false));
  expect(bus.listeners.get("island-control")?.size).toBe(0);
});

it("无曲目时能返回主窗，广播时只控制广播，切回后遵守投屏暂停权限", async () => {
  const pause = vi.fn(async () => {});
  const toggle = vi.fn(async () => {});
  render(<><IslandBridge /><DynamicIsland /></>);
  await waitFor(() => expect(bus.emitTo).toHaveBeenCalled());
  fireEvent.click(button("展开灵动岛"));
  const play = await screen.findByRole("button", { name: "播放" });
  expect(play.hasAttribute("disabled")).toBe(true);
  expect(button("显示主窗口").hasAttribute("disabled")).toBe(false);
  act(() => {
    usePlayerStore.setState({
      state: {
        ...usePlayerStore.getState().state!,
        track: { title: "本地歌曲", id: "track", platform: "local" } as Track, status: "playing",
        cast: { deviceId: "a", deviceName: "A", sessionId: 1, generation: 1,
          capabilities: { pause: false, volume: false, seek: false } },
      },
      toggle,
    });
    useBroadcastStore.setState({
      status: { ...useBroadcastStore.getState().status, stationName: "现场广播", state: "playing" },
      pause,
    });
  });
  await screen.findByText("现场广播");
  expect(screen.queryByRole("button", { name: "下一首" })).toBeNull();
  fireEvent.click(button("暂停"));
  expect(pause).toHaveBeenCalledOnce();
  expect(toggle).not.toHaveBeenCalled();
  act(() => useBroadcastStore.setState({ status: useBroadcastStore.getInitialState().status }));
  await screen.findByText("本地歌曲");
  expect(button("暂停").hasAttribute("disabled")).toBe(true);
});

it("关掉时不转发，悬停展开与离开收起不会被迟到的回执反转", async () => {
  bus.get.mockResolvedValueOnce(false);
  render(<><IslandBridge /><DynamicIsland /></>);
  await waitFor(() => expect(bus.get).toHaveBeenCalled());
  expect(bus.emitTo).not.toHaveBeenCalled();
  const summary: IslandSnapshot = {
    title: "独奏", artist: "音乐家", cover: null, status: "paused", live: false,
    canToggle: true, canSkip: true, durationMs: 5000, positionMs: 0, locale: "zh-CN", reduceMotion: true,
  };
  act(() => bus.send("island-playback", summary));
  const island = screen.getByRole("main");
  expect(island.dataset.motion).toBe("off");
  expect(screen.getByText("独奏 - 音乐家")).toBeTruthy();
  const delayed = deferred<void>();
  bus.resize.mockReturnValueOnce(delayed.promise);
  fireEvent.mouseEnter(island);
  await waitFor(() => expect(bus.resize).toHaveBeenCalledWith(true, false));
  fireEvent.mouseLeave(island);
  await waitFor(() => expect(bus.resize).toHaveBeenCalledWith(false, false));
  await act(async () => delayed.resolve());
  expect(island.dataset.expanded).toBe("false");
});

it("按句同步，拖动可回退，悬停显示译文和前后句，切歌丢弃迟到的歌词", async () => {
  const late = deferred<{ lrc: string; translation: string }>();
  lookup.mockReturnValueOnce(late.promise).mockResolvedValueOnce({
    lrc: "[00:01.00]第一行\n[00:04.00]第二行\n[00:08.00]第三行",
    translation: "[00:04.00]Second line",
  });
  const play = (id: string) => usePlayerStore.setState({
    state: {
      ...usePlayerStore.getState().state!,
      track: { id, title: id, platform: "local", singer: "演示" } as Track,
      status: "playing",
    },
    positionMs: 4100, durationMs: 12000,
  });
  play("旧曲");
  render(<><IslandBridge /><DynamicIsland /></>);
  await waitFor(() => expect(lookup).toHaveBeenCalledTimes(1));
  act(() => play("新曲"));
  await screen.findByText("第二行");
  await act(async () => late.resolve({ lrc: "[00:00.00]旧词", translation: "" }));
  expect(screen.queryByText("旧词")).toBeNull();
  bus.emitTo.mockClear();
  act(() => usePlayerStore.setState({ positionMs: 5500 }));
  expect(bus.emitTo).not.toHaveBeenCalled();
  fireEvent.mouseEnter(screen.getByRole("main"));
  await screen.findByText("Second line");
  const snap = bus.emitTo.mock.calls.find(call => call[1] === "island-playback")?.[2] as IslandSnapshot;
  expect(snap.lyric).toMatchObject({ timeMs: 4000, remainingMs: 2500 });
  expect(bus.resize).toHaveBeenCalledWith(true, true);
  expect(screen.getByText("第一行")).toBeTruthy();
  expect(screen.getByText("第三行")).toBeTruthy();
  bus.emitTo.mockClear();
  act(() => usePlayerStore.setState({ positionMs: 1500 }));
  expect(screen.getByText("第一行").tagName).toBe("STRONG");
  expect(bus.emitTo.mock.calls.map(call => call[1])).toEqual(["island-lyric"]);
  expect(bus.resize).toHaveBeenCalledTimes(1);
  act(() => usePlayerStore.setState({ positionMs: 0 }));
  await waitFor(() => expect(bus.resize).toHaveBeenLastCalledWith(true, false));
  expect(screen.getByText("新曲")).toBeTruthy();
});

it("溢出才滚动，两端留出阅读空间，逐句重置并遵循减弱动效", async () => {
  const width = vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(160);
  const content = vi.spyOn(HTMLElement.prototype, "scrollWidth", "get").mockReturnValue(400);
  try {
    render(<DynamicIsland />);
    await waitFor(() => expect(bus.getOptions).toHaveBeenCalled());
    const lyric = { previous: "较长的上一句", current: "一段比容器长的歌词", next: "较长的下一句",
      translation: "较长的译文", timeMs: 1200, remainingMs: 2000 };
    const song = { title: "测试曲", artist: "歌手", status: "playing", lyric, locale: "zh-CN" };
    act(() => bus.send("island-options", { ...islandDefaults, lines: 3 }));
    act(() => bus.send("island-playback", song));
    const first = screen.getByText(lyric.current);
    expect(first.parentElement?.dataset.scroll).toBe("true");
    expect(first.parentElement?.style.getPropertyValue("--mq-d")).toBe("256px");
    expect(first.parentElement?.style.getPropertyValue("--mq-time")).toBe("1760ms");
    expect(screen.getByText(lyric.previous).parentElement?.dataset.scroll).toBe("false");
    expect(screen.getByText(lyric.next).parentElement?.dataset.scroll).toBe("false");
    act(() => bus.send("island-lyric", { ...lyric, timeMs: 3200 }));
    expect(screen.getByText(lyric.current)).not.toBe(first);
    fireEvent.click(button("展开灵动岛"));
    const translation = await screen.findByText(lyric.translation);
    expect(translation.parentElement?.style.getPropertyValue("--mq-time")).toBe("1760ms");
    expect(screen.getByText(lyric.next).parentElement?.dataset.scroll).toBe("false");
    act(() => bus.send("island-playback", { ...song, reduceMotion: true }));
    expect(screen.getByText(lyric.current).parentElement?.dataset.scroll).toBe("false");
    act(() => bus.send("island-options", { ...islandDefaults, scrollLyrics: false }));
    act(() => bus.send("island-playback", song));
    expect(screen.getByText(lyric.current).parentElement?.dataset.scroll).toBe("false");
    content.mockReturnValue(140);
    act(() => bus.send("island-options", islandDefaults));
    act(() => bus.send("island-lyric", { current: "很短" }));
    expect(screen.getByText("很短").parentElement?.dataset.scroll).toBe("false");
  } finally {
    width.mockRestore();
    content.mockRestore();
  }
});

it("手选歌词优先，逐曲偏移同步，暂停回到标题，关闭后退订", async () => {
  const delayed = deferred<{ lrc: string; translation: string }>();
  lookup.mockReturnValueOnce(delayed.promise);
  const track = { platform: "local", id: "offset", title: "偏移测试" } as Track;
  usePlayerStore.setState({
    state: { ...usePlayerStore.getState().state!, track, status: "playing" },
    positionMs: 4200,
  });
  render(<><IslandBridge /><DynamicIsland /></>);
  await waitFor(() => expect(lookup).toHaveBeenCalled());
  act(() => cacheEvents.forEach(fn => fn(track, null, {
    lrc: "[00:01.00]手选首行\n[00:04.00]手选次行", translation: "",
  })));
  await screen.findByText("手选次行");
  await act(async () => delayed.resolve({ lrc: "[00:00.00]迟到", translation: "" }));
  expect(screen.getByText("手选次行")).toBeTruthy();
  act(() => bus.send("lyric-offset-changed", { trackId: "local:offset", offsetMs: 500 }));
  await screen.findByText("手选首行");
  act(() => usePlayerStore.setState({ state: { ...usePlayerStore.getState().state!, status: "paused" } }));
  await screen.findByText("偏移测试");
  act(() => bus.send("island-window-changed", false));
  expect(cacheEvents.size).toBe(0);
});

const sample: MonitorSnapshot = {
  warming: false, cpu: 0, memory: { used: 1024, total: 2048 }, gpu: null,
  network: { down: 1024, up: 0 }, app: { memory: 2048, cpu: 1.3, gpu: null },
  top: {
    cpu: [{ name: "worker", pid: 1, value: 32 }],
    memory: [{ name: "renderer", pid: 2, value: 3072 }],
    gpu: [],
  },
};

it("监控默认关闭，按需选择展示、排行和常驻项，并清理已取消的指标", async () => {
  expect(searchSettings("GPU")).toContainEqual(expect.objectContaining({ section: "island", focus: "island.monitorEnable" }));
  render(<IslandPreferences />);
  const enable = await screen.findByRole("switch", { name: "开启系统监控" });
  expect(enable.getAttribute("aria-checked")).toBe("false");
  fireEvent.click(enable);
  fireEvent.click(enable);
  expect(enable.getAttribute("aria-checked")).toBe("false");
  fireEvent.click(enable);
  fireEvent.click(screen.getByRole("checkbox", { name: "进程排行" }));
  fireEvent.click(screen.getByRole("radio", { name: "Top 5" }));
  fireEvent.click(screen.getByRole("radio", { name: "10 秒" }));
  const compact = screen.getByRole("combobox", { name: "收起时显示" }) as HTMLSelectElement;
  expect(screen.getByText("展开时刷新间隔")).toBeTruthy();
  fireEvent.change(compact, { target: { value: "network" } });
  expect(compact.value).toBe("network");
  expect(screen.getByText("每秒刷新，仅采集所选指标")).toBeTruthy();
  fireEvent.click(screen.getByRole("checkbox", { name: "网速" }));
  expect(compact.value).toBe("off");
  expect(screen.queryByText("每秒刷新，仅采集所选指标")).toBeNull();
  await waitFor(() => expect(bus.setOptions).toHaveBeenLastCalledWith({
    ...islandDefaults,
    monitor: { ...islandDefaults.monitor, enabled: true, network: false, top: true, interval: 10, count: 5 },
  }));
  expect(bus.sample).not.toHaveBeenCalled();
});

it("监控只在选中的页面采样，区分零和缺失，切换排行复用采样", async () => {
  bus.sample.mockResolvedValue(sample);
  render(<DynamicIsland />);
  await waitFor(() => expect(bus.getOptions).toHaveBeenCalled());
  fireEvent.click(button("展开灵动岛"));
  await screen.findByRole("button", { name: "日历" });
  expect(screen.queryByRole("button", { name: "系统监控" })).toBeNull();
  expect(bus.sample).not.toHaveBeenCalled();
  act(() => bus.send("island-options", { ...islandDefaults, monitor: {
    ...islandDefaults.monitor, enabled: true, gpu: true, top: true,
  } }));
  fireEvent.click(button("系统监控"));
  await screen.findByText("worker");
  expect(bus.resize).toHaveBeenCalledWith(true, false, false, true);
  expect(screen.getByText("0%")).toBeTruthy();
  expect(screen.getByText("50%")).toBeTruthy();
  expect(screen.getByText("1.0 KB/s")).toBeTruthy();
  expect(screen.getByText("0 B/s")).toBeTruthy();
  const memory = screen.getByRole("radio", { name: "内存" });
  fireEvent.click(memory);
  expect(screen.getByText("renderer")).toBeTruthy();
  fireEvent.keyDown(memory, { key: "ArrowRight" });
  expect(document.activeElement).toBe(screen.getByRole("radio", { name: "GPU" }));
  expect(screen.getAllByText("不可用").length).toBeGreaterThan(1);
  act(() => bus.send("island-options", { ...islandDefaults, monitor: {
    ...islandDefaults.monitor, enabled: true, gpu: true, top: true, compact: "cpu", openFirst: true,
  } }));
  expect(screen.getByRole("radio", { name: "GPU", checked: true })).toBeTruthy();
  expect(bus.sample.mock.calls.filter(([compact]) => !compact)).toHaveLength(1);
  act(() => bus.send("island-options", islandDefaults));
  expect(screen.queryByRole("region", { name: "系统监控" })).toBeNull();
  expect(screen.queryByRole("button", { name: "系统监控" })).toBeNull();
});

it("面板设为十秒时，收起网速仍每秒刷新，首次采样和缺失均不显示零", async () => {
  const monitor: MonitorOptions = { ...islandDefaults.monitor, enabled: true, compact: "network", interval: 10 };
  bus.sample.mockResolvedValueOnce({ ...sample, warming: true, network: null })
    .mockResolvedValueOnce({ ...sample, network: null })
    .mockResolvedValueOnce({ ...sample, network: { down: 0.2, up: 1572864 } });
  render(<DynamicIsland />);
  await waitFor(() => expect(bus.getOptions).toHaveBeenCalled());
  vi.useFakeTimers();
  try {
    act(() => bus.send("island-options", { ...islandDefaults, monitor }));
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(screen.getByText("采样中")).toBeTruthy();
    await act(() => vi.advanceTimersByTimeAsync(1000));
    expect(screen.getByText("不可用")).toBeTruthy();
    expect(screen.queryByText("0 B/s")).toBeNull();
    await act(() => vi.advanceTimersByTimeAsync(999));
    expect(bus.sample).toHaveBeenCalledTimes(2);
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(bus.sample).toHaveBeenCalledTimes(3);
    expect(screen.getByText("<1 B/s")).toBeTruthy();
    expect(screen.getByText("1.5 MB/s")).toBeTruthy();
  } finally {
    vi.useRealTimers();
  }
});

it("展开后只按面板间隔采样，收起时保留上次网速并恢复每秒刷新", async () => {
  const monitor: MonitorOptions = {
    ...islandDefaults.monitor, enabled: true, compact: "network", interval: 10, openFirst: true,
  };
  bus.sample.mockResolvedValue(sample);
  render(<DynamicIsland />);
  await waitFor(() => expect(bus.getOptions).toHaveBeenCalled());
  vi.useFakeTimers();
  try {
    act(() => bus.send("island-options", { ...islandDefaults, monitor }));
    await act(() => vi.advanceTimersByTimeAsync(1000));
    expect(bus.sample).toHaveBeenCalledTimes(2);
    await act(async () => { fireEvent.click(button("展开灵动岛")); });
    const calls = (compact: boolean) => bus.sample.mock.calls.filter(([micro]) => micro === compact).length;
    await act(() => vi.advanceTimersByTimeAsync(9999));
    expect(screen.getByRole("region", { name: "系统监控" })).toBeTruthy();
    expect(calls(false)).toBe(1);
    expect(calls(true)).toBe(2);
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(calls(false)).toBe(2);
    expect(calls(true)).toBe(2);
    bus.sample.mockResolvedValueOnce({ ...sample, warming: true, network: null });
    await act(async () => { fireEvent.click(button("收起灵动岛")); });
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(screen.getByText("1.0 KB/s")).toBeTruthy();
    expect(screen.queryByText("采样中")).toBeNull();
    await act(() => vi.advanceTimersByTimeAsync(2000));
    expect(calls(true)).toBe(5);
    act(() => bus.send("island-options", { ...islandDefaults, monitor: { ...monitor, compact: "off" } }));
    await act(() => vi.advanceTimersByTimeAsync(12000));
    expect(calls(false)).toBe(2);
    expect(calls(true)).toBe(5);
  } finally {
    vi.useRealTimers();
  }
});

it("音乐和日历不采样，收起后立即刷新网速，切换指标后不会显示旧值", async () => {
  const monitor: MonitorOptions = { ...islandDefaults.monitor, enabled: true, compact: "network", top: true };
  let down = 1024;
  bus.sample.mockImplementation(async compact => compact ? { ...sample, network: { down, up: 0 } } : sample);
  render(<DynamicIsland />);
  await waitFor(() => expect(bus.getOptions).toHaveBeenCalled());
  vi.useFakeTimers();
  try {
    act(() => bus.send("island-options", { ...islandDefaults, monitor }));
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(screen.getByText("1.0 KB/s")).toBeTruthy();
    await act(async () => { fireEvent.click(button("展开灵动岛")); });
    expect(button("系统监控").hasAttribute("title")).toBe(false);
    expect(screen.queryByText("1.0 KB/s")).toBeNull();
    await act(() => vi.advanceTimersByTimeAsync(4500));
    await act(async () => { fireEvent.click(button("日历")); });
    await act(() => vi.advanceTimersByTimeAsync(1500));
    expect(bus.sample).toHaveBeenCalledOnce();
    await act(async () => { fireEvent.click(button("系统监控")); });
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(screen.getByText("worker")).toBeTruthy();
    down = 4096;
    await act(() => vi.advanceTimersByTimeAsync(1000));
    await act(async () => { fireEvent.click(button("收起灵动岛")); });
    expect(screen.getByText("1.0 KB/s")).toBeTruthy();
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(screen.getByText("4.0 KB/s")).toBeTruthy();
    expect(screen.queryByText("采样中")).toBeNull();
    expect(screen.queryByText("worker")).toBeNull();
    act(() => bus.send("island-options", { ...islandDefaults, monitor: { ...monitor, compact: "memory" } }));
    expect(screen.queryByText("4.0 KB/s")).toBeNull();
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(screen.getByText("50%")).toBeTruthy();
  } finally {
    vi.useRealTimers();
  }
});

it("慢采样不并发，切到日历后不会采纳晚到的结果或继续刷新", async () => {
  const late = deferred<MonitorSnapshot>();
  bus.sample.mockReturnValueOnce(late.promise);
  bus.getOptions.mockResolvedValueOnce({ ...islandDefaults, monitor: {
    ...islandDefaults.monitor, enabled: true, openFirst: true, interval: 2,
  } });
  render(<DynamicIsland />);
  await waitFor(() => expect(bus.getOptions).toHaveBeenCalled());
  fireEvent.click(button("展开灵动岛"));
  await waitFor(() => expect(bus.sample).toHaveBeenCalledOnce());
  vi.useFakeTimers();
  try {
    await act(() => vi.advanceTimersByTimeAsync(5000));
    expect(bus.sample).toHaveBeenCalledOnce();
    await act(async () => { fireEvent.click(button("日历")); });
    expect(screen.getByRole("region", { name: "日历" })).toBeTruthy();
    await act(async () => late.resolve(sample));
    await act(() => vi.advanceTimersByTimeAsync(10000));
    expect(bus.sample).toHaveBeenCalledOnce();
    expect(screen.queryByText("50%")).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

it("收起只显示指定的指标，歌词消息不会重启定时器，隐藏与卸载停止刷新", async () => {
  const monitor: MonitorOptions = { ...islandDefaults.monitor, enabled: true, compact: "memory", interval: 2 };
  bus.sample.mockResolvedValue(sample);
  const view = render(<DynamicIsland />);
  await waitFor(() => expect(bus.getOptions).toHaveBeenCalled());
  vi.useFakeTimers();
  try {
    act(() => bus.send("island-options", { ...islandDefaults, monitor }));
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(screen.getByText("50%")).toBeTruthy();
    expect(screen.queryByText("0%")).toBeNull();
    await act(() => vi.advanceTimersByTimeAsync(900));
    act(() => bus.send("island-lyric", { current: "测试" }));
    act(() => bus.send("island-options", { ...islandDefaults, monitor: {
      ...monitor, interval: 10, gpu: true, top: true, count: 5,
    } }));
    expect(screen.getByText("50%")).toBeTruthy();
    await act(() => vi.advanceTimersByTimeAsync(100));
    expect(bus.sample).toHaveBeenCalledTimes(2);
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    document.dispatchEvent(new Event("visibilitychange"));
    await act(() => vi.advanceTimersByTimeAsync(10000));
    expect(bus.sample).toHaveBeenCalledTimes(2);
    hidden.mockReturnValue(false);
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    expect(bus.sample).toHaveBeenCalledTimes(3);
    view.unmount();
    await act(() => vi.advanceTimersByTimeAsync(10000));
    expect(bus.sample).toHaveBeenCalledTimes(3);
  } finally {
    vi.restoreAllMocks();
    vi.useRealTimers();
  }
});
