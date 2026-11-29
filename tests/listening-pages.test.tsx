// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createMemoryHistory, createRootRoute, createRoute, createRouter, Outlet, RouterProvider } from "@tanstack/react-router";
import { RadioPlayingPage } from "@/components/player/RadioPlayingPage";
import { BroadcastPlayingPage } from "@/components/player/BroadcastPlayingPage";
import { BroadcastPage } from "@/components/discovery/BroadcastPage";
import { BroadcastBar } from "@/components/player/BroadcastBar";
import { ScrollTopLayer } from "@/components/layout/ScrollTopLayer";
import { usePlayerStore } from "@/stores/player";
import { beginFmRestore, useRadioStore } from "@/stores/radio";
import { useBroadcastStore } from "@/stores/broadcast";
import { usePlayingStyleStore } from "@/stores/playingStyle";
import { playbackPage } from "@/lib/playback-page";
import { qtresImageSrc } from "@/lib/lrc";
import { useTransportKeys } from "@/hooks/useTransportKeys";
import { useBroadcastPlayback } from "@/hooks/useBroadcastPlayback";
import type { PlaybackState, Track } from "@/types";
import type { BroadcastStation } from "@/services/ipc";

vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => ({ isMaximized: async () => false, onResized: async () => () => {} }) }));
vi.mock("@/services/ipc", async importOriginal => ({ ...await importOriginal<object>(), listPlaylists: async () => [], getSetting: async () => null, setSetting: vi.fn(async () => {}), broadcastSetVolume: vi.fn(async () => {}) }));
const getPlaybackLyric = vi.hoisted(() => vi.fn(async () => ({ lrc: "", translation: "" })));
vi.mock("@/lib/localOnline", async importOriginal => ({ ...await importOriginal<object>(), getPlaybackLyric }));
const song: Track = { id: "one", platform: "local", title: "雨中的旋律", singer: "测试歌手", album: "夜间电台", picUrl: "", duration: 120 };
const station: BroadcastStation = { id: "live", name: "城市广播", source: "browser", cover: null, region: "全国", tags: "音乐", currentProgram: "晚间音乐", bitrate: 128, votes: 0, lines: [{ lineId: "l1", name: "主线路", url: "https://example.test/live.mp3", isHls: false }] };

beforeEach(() => {
  window.scrollTo = vi.fn();
  HTMLElement.prototype.scrollTo = vi.fn();
  getPlaybackLyric.mockResolvedValue({ lrc: "", translation: "" });
  usePlayingStyleStore.setState({ style: "classic", loaded: true, saveError: false });
  usePlayerStore.setState({ state: { track: song, status: "playing", volume: 0.5, muted: false } as PlaybackState, queue: [song, { ...song, id: "two", title: "下一个推荐" }], queueIndex: 0,
    durationMs: 120000, positionMs: 1000, toggle: vi.fn(async () => {}), seekTo: vi.fn(async () => true) });
  useRadioStore.setState({ active: true, queueClaimed: true, restoring: false, loading: false, advancing: false, exhausted: false, error: null, account: null,
    start: vi.fn(async () => {}), next: vi.fn(async () => {}), dislike: vi.fn(async () => {}), stop: vi.fn() });
  useBroadcastStore.setState({ currentStation: station, status: { state: "idle", stationId: null, stationName: null, lineName: null, error: null },
    favorites: [], playbackError: null, pause: vi.fn(async () => {}), resume: vi.fn(async () => {}), retry: vi.fn(async () => {}), stop: vi.fn() });
});
async function mount(initial: string, component: () => React.JSX.Element) {
  const root = createRootRoute({ component: () => <Outlet /> });
  const routes = ["/radio", "/radio/playing", "/broadcast", "/broadcast/playing", "/playing"].map(path => createRoute({
    getParentRoute: () => root, path, component: path === initial ? component : () => <p>浏览内容</p>,
  }));
  const router = createRouter({ routeTree: root.addChildren(routes), history: createMemoryHistory({ initialEntries: [initial.startsWith("/broadcast") ? "/broadcast" : "/radio", initial] }) });
  render(<RouterProvider router={router} />);
  await act(() => router.load());
  return router;
}
function live(state: "playing" | "paused" | "error" = "playing") {
  useBroadcastStore.setState({ status: { state, stationId: station.id, stationName: station.name, lineName: "主线路", error: state === "error" ? "连接超时" : null } });
}
describe("dedicated listening pages", () => {
  it.each([
    { entry: "电台列表", path: "/broadcast", component: BroadcastPage },
    { entry: "电台播放页", path: "/broadcast/playing", component: BroadcastPlayingPage },
    { entry: "广播播放条", path: "/broadcast", component: BroadcastBar },
  ])("$entry 使用应用内代理显示电台封面", async ({ path, component }) => {
    const cover = "https://cdn.example/station.jpg";
    const currentStation = { ...station, cover };
    useBroadcastStore.setState({ currentStation, tab: "favorites", favorites: [currentStation], loadCloud: vi.fn(async () => {}) });
    live();
    await mount(path, component);
    expect(screen.getByAltText("").getAttribute("src")).toBe(qtresImageSrc(cover));
  });

  it("cloud filters include national stations and specific provinces without duplicate all options", async () => {
    const setCategory = vi.fn();
    const setProvince = vi.fn();
    useBroadcastStore.setState({
      tab: "cloud", categoryId: 5, provinceCode: 340000,
      categories: [{ id: 0, name: "全部" }, { id: 5, name: "音乐" }],
      provinces: [{ code: 0, name: "国家" }, { code: 340000, name: "安徽" }],
      setCategory, setProvince, cloudStations: [], cloudLoading: false, cloudError: null,
      ensureCatalog: vi.fn(async () => {}), loadCloud: vi.fn(async () => {}),
    });
    await mount("/broadcast", BroadcastPage);
    const category = screen.getByRole("combobox", { name: "电台分类" });
    const region = screen.getByRole("combobox", { name: "电台地区" });
    expect(within(category).getAllByRole("option").map(option => option.textContent)).toEqual(["音乐"]);
    expect(within(region).getAllByRole("option").map(option => option.textContent)).toEqual(["全国", "安徽"]);
    expect(screen.queryByText("全部省份")).toBeNull();
    expect(screen.queryByText("全部分类")).toBeNull();
    expect(screen.getByText("浏览全国台，或按省份和分类查找电台。")).toBeTruthy();
    fireEvent.change(category, { target: { value: "5" } });
    fireEvent.change(region, { target: { value: "340000" } });
    expect(setCategory).toHaveBeenCalledWith(5);
    expect(setProvince).toHaveBeenCalledWith(340000);
    fireEvent.change(region, { target: { value: "0" } });
    expect(setProvince).toHaveBeenLastCalledWith(0);
    act(() => useBroadcastStore.setState({ provinceCode: 0 }));
    expect((region as HTMLSelectElement).value).toBe("0");
    expect(screen.getByText("全国 · 0 个电台")).toBeTruthy();
    act(() => useBroadcastStore.setState({ tab: "browser" }));
    expect(within(screen.getByRole("combobox")).getAllByRole("option").map(option => option.textContent)).toEqual(["各地热门", "安徽"]);
  });

  it("routes by session, including live playback over a paused FM queue", () => {
    expect(playbackPage(false, false)).toBe("/playing");
    expect(playbackPage(true, false)).toBe("/radio/playing");
    expect(playbackPage(true, true)).toBe("/broadcast/playing");
  });
  it("FM controls use the FM queue and back leaves the session playing", async () => {
    const router = await mount("/radio/playing", RadioPlayingPage);
    expect(screen.getByText("雨中的旋律")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "不喜欢" }));
    expect(useRadioStore.getState().dislike).toHaveBeenCalledWith(song);
    fireEvent.click(screen.getByRole("button", { name: "返回" }));
    await waitFor(() => expect(router.state.location.pathname).toBe("/radio"));
    expect(useRadioStore.getState().stop).not.toHaveBeenCalled();
    expect(usePlayerStore.getState().toggle).not.toHaveBeenCalled();
  });
  it("FM 重连期间显示恢复提示，确认原队列后自动显示正在播放的歌曲", async () => {
    useRadioStore.setState({ active: false, queueClaimed: false, restoring: true });
    const originalQueue = usePlayerStore.getState().queue;
    const originalPosition = usePlayerStore.getState().positionMs;
    await mount("/radio/playing", RadioPlayingPage);
    expect(screen.getByText("正在恢复私人 FM…")).toBeTruthy();
    expect(screen.queryByText("私人 FM 尚未开始")).toBeNull();
    act(() => useRadioStore.setState({ active: true, queueClaimed: true, restoring: false }));
    expect(screen.getByText("雨中的旋律")).toBeTruthy();
    expect(screen.queryByText("正在恢复私人 FM…")).toBeNull();
    expect(usePlayerStore.getState().queue).toBe(originalQueue);
    expect(usePlayerStore.getState().positionMs).toBe(originalPosition);
    expect(usePlayerStore.getState().toggle).not.toHaveBeenCalled();
    expect(useRadioStore.getState().start).not.toHaveBeenCalled();
  });
  it("旧恢复流程结束不能清掉新恢复流程的提示", () => {
    useRadioStore.setState({ active: false, queueClaimed: false });
    const finishPrevious = beginFmRestore();
    const finishCurrent = beginFmRestore();
    finishPrevious();
    expect(useRadioStore.getState().restoring).toBe(true);
    finishCurrent();
    expect(useRadioStore.getState().restoring).toBe(false);
  });
  it("FM 播放页支持取消恢复，不操作当前播放器", async () => {
    useRadioStore.setState({ active: false, queueClaimed: false, restoring: true });
    await mount("/radio/playing", RadioPlayingPage);
    fireEvent.click(screen.getByRole("button", { name: "取消恢复" }));
    expect(useRadioStore.getState().stop).toHaveBeenCalledWith(false);
    expect(usePlayerStore.getState().toggle).not.toHaveBeenCalled();
    expect(useRadioStore.getState().start).not.toHaveBeenCalled();
  });
  it("FM reuses the song playing page: lyrics area, FM label, upcoming and exit FM", async () => {
    useRadioStore.setState({ taste: "heart" });
    const router = await mount("/radio/playing", RadioPlayingPage);
    expect(screen.getByText("私人 FM · 心动模式")).toBeTruthy();
    // 与普通播放页同一套歌词区：本地歌没有词时给出空态与手动搜词入口
    await waitFor(() => expect(screen.queryByText("歌词加载中…")).toBeNull());
    expect(screen.getByTestId("lyric-search-entry")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "接下来" }));
    expect(screen.getByTestId("fm-upcoming").textContent).toContain("下一个推荐");
    fireEvent.click(screen.getByRole("button", { name: "退出 FM" }));
    expect(useRadioStore.getState().stop).toHaveBeenCalledOnce();
    await waitFor(() => expect(router.state.location.pathname).toBe("/radio"));
  });
  it("FM switches all four song layouts without changing the session or queue", async () => {
    getPlaybackLyric.mockResolvedValue({ lrc: "[00:00.00]第一句\n[00:05.00]第二句", translation: "[00:00.00]First line" });
    await mount("/radio/playing", RadioPlayingPage);
    await waitFor(() => expect(screen.queryByText("歌词加载中…")).toBeNull());
    expect(document.querySelector(".vinyl-spin")).not.toBeNull();
    const queue = usePlayerStore.getState().queue;
    async function choose(name: string, style: string) {
      fireEvent.click(screen.getByRole("button", { name: "播放页风格" }));
      fireEvent.click(screen.getByRole("button", { name }));
      await waitFor(() => expect(usePlayingStyleStore.getState().style).toBe(style));
    }
    await choose("专辑画廊", "gallery");
    expect(document.querySelector(".vinyl-spin")).toBeNull();
    expect(document.querySelector(".qt-gallery-cover")).not.toBeNull();
    await choose("歌词律动", "rhythm");
    expect(document.querySelector(".qt-gallery-cover")).toBeNull();
    expect(screen.getByRole("region", { name: "歌词律动" })).toBeTruthy();
    await choose("纯净歌词", "focus");
    expect(document.querySelector(".qt-focus-lyrics")).not.toBeNull();
    expect(document.querySelector(".vinyl-spin, .qt-gallery-cover, .qt-rhythm-stage")).toBeNull();
    await choose("经典唱片", "classic");
    expect(document.querySelector(".vinyl-spin")).not.toBeNull();
    expect(screen.getByRole("button", { name: "不喜欢" })).toBeTruthy();
    expect(usePlayerStore.getState().queue).toBe(queue);
    expect(usePlayerStore.getState().toggle).not.toHaveBeenCalled();
    expect(useRadioStore.getState().stop).not.toHaveBeenCalled();
    expect(useRadioStore.getState().next).not.toHaveBeenCalled();
  });
  it("account FM omits local dislike; losing queue ownership clears unrelated song controls", async () => {
    useRadioStore.setState({ account: { sourceName: "平台 FM" } as NonNullable<ReturnType<typeof useRadioStore.getState>["account"]> });
    await mount("/radio/playing", RadioPlayingPage);
    expect(screen.queryByRole("button", { name: "不喜欢" })).toBeNull();
    act(() => useRadioStore.setState({ active: false, queueClaimed: false }));
    expect(screen.queryByRole("button", { name: "下一首" })).toBeNull();
    expect(screen.getByText("私人 FM 尚未开始")).toBeTruthy();
  });
  it("broadcast uses its own pause, favorites, retry and volume without a song timeline", async () => {
    live();
    await mount("/broadcast/playing", BroadcastPlayingPage);
    expect(screen.queryByRole("button", { name: "下一首" })).toBeNull();
    expect(screen.getAllByRole("slider")).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "暂停" }));
    expect(useBroadcastStore.getState().pause).toHaveBeenCalledOnce();
    expect(usePlayerStore.getState().toggle).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "收藏电台" }));
    expect(useBroadcastStore.getState().favorites[0].id).toBe(station.id);
    act(() => live("error"));
    fireEvent.click(screen.getByRole("button", { name: "重新连接" }));
    expect(useBroadcastStore.getState().retry).toHaveBeenCalledOnce();
    expect(screen.getByRole("alert").textContent).toContain("连接超时");
  });
  it("opens an HLS-only cloud station from the directory while music is playing", async () => {
    const cloud = { ...station, source: "cloud" as const, name: "中国之声",
      lines: [{ ...station.lines[0], url: "https://example.test/live.m3u8", isHls: true }] };
    const play = vi.fn(async () => {});
    useBroadcastStore.setState({ tab: "cloud", cloudStations: [cloud], play,
      ensureCatalog: vi.fn(async () => {}), loadCloud: vi.fn(async () => {}) });
    const router = await mount("/broadcast", BroadcastPage);
    fireEvent.click(screen.getByTitle("播放"));
    expect(play).toHaveBeenCalledWith(cloud);
    await waitFor(() => expect(router.state.location.pathname).toBe("/broadcast/playing"));
    expect(usePlayerStore.getState().queue.map(track => track.id)).toEqual(["one", "two"]);
  });
  it("scrolls long broadcast lists without moving the tabs, filters or live controls", async () => {
    const tabs = ["云听官方", "公网电台", "央视伴音", "我的收藏"];
    const stationsFor = (label: string) => Array.from({ length: 24 }, (_, index) => ({
      ...station, id: `${label}-${index}`, name: `${label} ${index + 1}`,
    }));
    useBroadcastStore.setState({
      tab: "cloud", cloudStations: stationsFor(tabs[0]), browserStations: stationsFor(tabs[1]),
      cctvStations: stationsFor(tabs[2]), favorites: stationsFor(tabs[3]),
      ensureCatalog: vi.fn(async () => {}), loadCloud: vi.fn(async () => {}),
    });
    live();
    await mount("/broadcast", () => (
      <>
        <main className="h-full overflow-hidden">
          <style>{".overflow-y-auto { overflow-y: auto; }"}</style>
          <BroadcastPage /><ScrollTopLayer />
        </main>
        <BroadcastBar />
      </>
    ));
    for (const label of tabs) {
      fireEvent.click(screen.getByRole("radio", { name: label }));
      const list = screen.getByRole("region", { name: "电台列表" });
      expect(list.matches(".min-h-0.flex-1")).toBe(true);
      expect(list.closest(".h-full.flex-col")).not.toBeNull();
      expect(list.contains(screen.getByText(`${label} 24`))).toBe(true);
      expect(list.contains(screen.getByRole("radiogroup"))).toBe(false);
      for (const filter of screen.queryAllByRole("combobox")) expect(list.contains(filter)).toBe(false);
      expect(screen.getByRole("main").contains(screen.getByRole("button", { name: "打开广播播放页" }))).toBe(false);
      expect(list.scrollTop).toBe(0);
      fireEvent.wheel(screen.getByText(`${label} 1`), { deltaY: 180 });
      expect(list.scrollTop).toBeGreaterThan(0);
      if (label === tabs[0]) {
        Object.defineProperties(list, { clientHeight: { value: 320 }, scrollHeight: { value: 1440 } });
        list.scrollTo = vi.fn();
        fireEvent.scroll(list);
        fireEvent.click(await screen.findByRole("button", { name: "回到顶部" }));
        expect(list.scrollTo).toHaveBeenCalledWith({ top: 0, behavior: "smooth" });
      }
    }
    expect(useBroadcastStore.getState().stop).not.toHaveBeenCalled();
  });
  it("broadcast global entry and keyboard operate live audio while old music stays paused", async () => {
    live();
    function Bar() { useTransportKeys(); return <BroadcastBar />; }
    const router = await mount("/broadcast", Bar);
    fireEvent.change(screen.getByRole("slider", { name: "广播音量" }), { target: { value: "0.35" } });
    expect(useBroadcastStore.getState().volume).toBe(0.35);
    fireEvent.keyDown(document.body, { key: " " });
    expect(useBroadcastStore.getState().pause).toHaveBeenCalledOnce();
    fireEvent.keyDown(document.body, { key: "ArrowRight" });
    expect(usePlayerStore.getState().seekTo).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "打开广播播放页" }));
    await waitFor(() => expect(router.state.location.pathname).toBe("/broadcast/playing"));
  });
  it("music resuming releases the live output once", () => {
    live();
    usePlayerStore.setState({ state: { ...usePlayerStore.getState().state!, status: "paused" } });
    function Host() { useBroadcastPlayback(); return null; }
    render(<Host />);
    act(() => usePlayerStore.setState({ state: { ...usePlayerStore.getState().state!, status: "playing" } }));
    expect(useBroadcastStore.getState().stop).toHaveBeenCalledOnce();
  });
});
