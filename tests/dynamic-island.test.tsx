// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { DynamicIsland } from "@/components/player/DynamicIsland";
import { IslandBridge } from "@/components/player/IslandBridge";
import { IslandSetting } from "@/components/settings/sections/GeneralSection";
import { searchSettings } from "@/lib/settings-search";
import { useLocaleStore } from "@/lib/i18n";
import { usePlayerStore } from "@/stores/player";
import { useBroadcastStore } from "@/stores/broadcast";
import type { IslandSnapshot } from "@/services/island";
import type { Track } from "@/types";

const bus = vi.hoisted(() => {
  const listeners = new Map<string, Set<(event: { payload: unknown }) => void>>();
  function send(name: string, payload: unknown) {
    listeners.get(name)?.forEach(callback => callback({ payload }));
  }
  return {
    listeners, send,
    get: vi.fn(async () => true),
    set: vi.fn(async (enabled: boolean) => enabled),
    resize: vi.fn(async (_expanded: boolean) => {}),
    action: vi.fn(async (name: string) => send("island-control", name)),
    emitTo: vi.fn(async (_label: string, name: string, payload: unknown) => send(name, payload)),
  };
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
vi.mock("@/services/island", () => ({
  getIslandEnabled: bus.get,
  setIslandEnabled: bus.set,
  setIslandExpanded: bus.resize,
  islandAction: bus.action,
}));

beforeEach(() => {
  vi.clearAllMocks();
  bus.listeners.clear();
  useLocaleStore.getState().setLocale("zh-CN");
  usePlayerStore.setState(usePlayerStore.getInitialState());
  useBroadcastStore.setState(useBroadcastStore.getInitialState());
});

const button = (name: string) => screen.getByRole("button", { name });

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

it("设置可搜索，托盘和小窗的切换优先于迟到的初始值，操作失败保持原状态", async () => {
  const delayed = deferred<boolean>();
  bus.get.mockReturnValueOnce(delayed.promise);
  expect(searchSettings("灵动岛")[0]).toMatchObject({ section: "general", focus: "settings.general.island.title" });
  render(<IslandSetting />);
  const control = screen.getByRole("switch", { name: "灵动岛" });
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
  const delayed = deferred<void>();
  bus.resize.mockReturnValueOnce(delayed.promise);
  fireEvent.mouseEnter(island);
  await waitFor(() => expect(bus.resize).toHaveBeenCalledWith(true));
  fireEvent.mouseLeave(island);
  await waitFor(() => expect(bus.resize).toHaveBeenCalledWith(false));
  await act(async () => delayed.resolve());
  expect(island.dataset.expanded).toBe("false");
});
