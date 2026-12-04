// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { DiscoveryShortcuts } from "@/components/discovery/DiscoveryShortcuts";
import { KeepAliveActiveContext } from "@/components/layout/keepAliveActive";
import { useBroadcastPlayback } from "@/hooks/useBroadcastPlayback";
import { useLocaleStore } from "@/lib/i18n";
import { qtresImageSrc } from "@/lib/lrc";
import { invalidatePlaylistCoverCache } from "@/lib/playlist-cover-cache";
import * as ipc from "@/services/ipc";
import { useBroadcastStore } from "@/stores/broadcast";
import { useFavoritesStore } from "@/stores/favorites";
import { usePlayerStore } from "@/stores/player";
import { useRadioStore } from "@/stores/radio";
import type { BroadcastStation, BroadcastStatus } from "@/services/ipc";
import type { MyPlaylistSummary, PlaybackState, Track } from "@/types";

const navigation = vi.hoisted(() => ({ navigate: vi.fn(async () => {}) }));
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => navigation.navigate }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("@/services/ipc", async importOriginal => ({
  ...await importOriginal<typeof import("@/services/ipc")>(),
  listMyPlaylists: vi.fn(async () => []),
  getPlaylistCover: vi.fn(async () => null),
}));

const song: Track = {
  id: "fm-song", platform: "test", title: "夜色里的旋律", singer: "FM 歌手", album: "夜色",
  picUrl: "https://example.test/fm.jpg", duration: 200,
};
const nextSong: Track = { ...song, id: "next", title: "下一段旋律", picUrl: "https://example.test/next.jpg" };
const station: BroadcastStation = {
  id: "live-station", name: "城市音乐广播", source: "cloud", cover: "https://example.test/radio.jpg",
  region: "全国", tags: "音乐", currentProgram: "晚间现场", bitrate: 128, votes: 0,
  lines: [{ lineId: "main", name: "主线路", url: "https://example.test/radio.mp3", isHls: false }],
};
const idle: BroadcastStatus = { state: "idle", stationId: null, stationName: null, lineName: null, error: null };

function live(state: BroadcastStatus["state"]): BroadcastStatus {
  return { state, stationId: station.id, stationName: station.name, lineName: "主线路", error: state === "error" ? "超时" : null };
}

function playerStatus(status: PlaybackState["status"], track: Track = song): PlaybackState {
  return { track, status, queueIndex: 0, positionMs: 0, durationMs: 200000 } as PlaybackState;
}

function Shortcuts({ sourceLabel = "测试音源" }: { sourceLabel?: string }): React.JSX.Element {
  return <DiscoveryShortcuts sourceLabel={sourceLabel} songs={[]} playlists={[]} charts={[]}
    showLatest showPlaylists showCharts />;
}

function savedPlaylist(platform: string, pid: string, picUrl: string): MyPlaylistSummary {
  return { id: pid, pid, platform, name: pid, picUrl, isLocal: platform === ipc.LOCAL_PLATFORM,
    trackCount: 0, createdAt: 0, updatedAt: 0 };
}

beforeEach(() => {
  vi.mocked(ipc.listMyPlaylists).mockReset().mockResolvedValue([]);
  vi.mocked(ipc.getPlaylistCover).mockReset().mockResolvedValue(null);
  invalidatePlaylistCoverCache();
  useFavoritesStore.setState({ version: 0 });
  navigation.navigate.mockClear();
  useLocaleStore.setState({ locale: "zh-CN" });
  usePlayerStore.setState({
    queue: [song, nextSong], queueIndex: 0, state: playerStatus("paused"),
    toggle: vi.fn(async () => {
      const current = usePlayerStore.getState().state;
      usePlayerStore.setState({ state: { ...current!, status: current?.status === "playing" ? "paused" : "playing" } });
    }),
  });
  useRadioStore.setState({
    active: false, queueClaimed: false, loading: false, restoring: false, advancing: false, error: null,
    start: vi.fn(async () => {}),
    stop: vi.fn(() => useRadioStore.setState({ active: false, queueClaimed: false, loading: false, restoring: false })),
    next: vi.fn(async () => {}),
  });
  useBroadcastStore.setState({
    status: idle, currentStation: null, playbackError: null,
    hydratePlayback: vi.fn(async () => {}),
    pause: vi.fn(async () => { useBroadcastStore.setState({ status: live("paused") }); }),
    resume: vi.fn(async () => { useBroadcastStore.setState({ status: live("playing") }); }),
    retry: vi.fn(async () => {}),
    stop: vi.fn(() => useBroadcastStore.setState({ status: idle, currentStation: null })),
  });
});

afterEach(() => vi.restoreAllMocks());

describe("首页发现音乐卡片", () => {
  it("收藏封面从全部歌单随机选取，切换音源保持稳定，移除收藏后更新", async () => {
    const first = savedPlaylist("wyy", "first", "https://example.test/favorite-first.jpg");
    const second = savedPlaylist("qq", "second", "https://example.test/favorite-second.jpg");
    vi.spyOn(Math, "random").mockReturnValue(0.99);
    vi.mocked(ipc.listMyPlaylists).mockResolvedValue([
      first, second, savedPlaylist("local", "empty", ""),
      savedPlaylist("local", "default", "/static/icon/xxxhdpi.png"),
    ]);
    const view = render(<Shortcuts />);
    const image = () => screen.getByRole("article", { name: "我的收藏" }).querySelector("img");
    await waitFor(() => expect(image()?.getAttribute("src")).toBe(qtresImageSrc(second.picUrl)));
    vi.mocked(Math.random).mockReturnValue(0);
    view.rerender(<Shortcuts sourceLabel="其他音源" />);
    expect(image()?.getAttribute("src")).toBe(qtresImageSrc(second.picUrl));
    expect(ipc.listMyPlaylists).toHaveBeenCalledOnce();
    expect(ipc.getPlaylistCover).not.toHaveBeenCalled();
    vi.mocked(ipc.listMyPlaylists).mockResolvedValue([first]);
    act(() => useFavoritesStore.getState().bump());
    await waitFor(() => expect(image()?.getAttribute("src")).toBe(qtresImageSrc(first.picUrl)));
    vi.mocked(ipc.listMyPlaylists).mockResolvedValue([]);
    act(() => useFavoritesStore.getState().bump());
    await waitFor(() => expect(image()).toBeNull());
  });

  it("自建歌单封面使用本地图片，图片损坏时保留默认收藏入口", async () => {
    const local = savedPlaylist("local", "custom", "C:\\covers\\custom.png");
    const dataUrl = "data:image/png;base64,aGVsbG8=";
    vi.mocked(ipc.listMyPlaylists).mockResolvedValue([local]);
    vi.mocked(ipc.getPlaylistCover).mockResolvedValue(dataUrl);
    render(<Shortcuts />);
    const card = screen.getByRole("article", { name: "我的收藏" });
    await waitFor(() => expect(card.querySelector("img")?.getAttribute("src")).toBe(dataUrl));
    expect(ipc.getPlaylistCover).toHaveBeenCalledWith(local.pid);
    fireEvent.error(card.querySelector("img")!);
    expect(card.querySelector("img")).toBeNull();
    fireEvent.click(within(card).getByRole("button", { name: "我的收藏" }));
    expect(navigation.navigate).toHaveBeenLastCalledWith({ to: "/my/playlists" });
  });

  it("回首页重新读取收藏，离页后的旧请求不能覆盖新封面", async () => {
    let finishOld!: (playlists: MyPlaylistSummary[]) => void;
    vi.mocked(ipc.listMyPlaylists).mockImplementationOnce(() => new Promise(resolve => { finishOld = resolve; }));
    const view = render(<KeepAliveActiveContext.Provider value={true}><Shortcuts /></KeepAliveActiveContext.Provider>);
    view.rerender(<KeepAliveActiveContext.Provider value={false}><Shortcuts /></KeepAliveActiveContext.Provider>);
    const current = savedPlaylist("qq", "current", "https://example.test/current-favorite.jpg");
    vi.mocked(ipc.listMyPlaylists).mockResolvedValue([current]);
    view.rerender(<KeepAliveActiveContext.Provider value={true}><Shortcuts /></KeepAliveActiveContext.Provider>);
    const image = () => screen.getByRole("article", { name: "我的收藏" }).querySelector("img");
    await waitFor(() => expect(image()?.getAttribute("src")).toBe(qtresImageSrc(current.picUrl)));
    await act(async () => { finishOld([savedPlaylist("wyy", "old", "https://example.test/old-favorite.jpg")]); });
    expect(image()?.getAttribute("src")).toBe(qtresImageSrc(current.picUrl));
  });

  it("提供真实功能入口，进入首页不会自行开启 FM 或广播", () => {
    render(<Shortcuts />);
    expect(screen.getAllByRole("article")).toHaveLength(5);
    expect(screen.getAllByRole("article")[0].getAttribute("aria-label")).toBe("每日推荐");
    expect(screen.getByRole("heading", { name: "发现音乐" })).toBeTruthy();
    expect(useRadioStore.getState().start).not.toHaveBeenCalled();
    expect(useBroadcastStore.getState().resume).not.toHaveBeenCalled();
    const destinations = [
      ["我的收藏", "/my/playlists"],
      ["每日推荐", "/daily-recommend"], ["每日新歌", "/daily"], ["歌单广场", "/playlists"],
      ["排行榜", "/charts"], ["本地音乐", "/library"],
    ];
    for (const [label, destination] of destinations) {
      fireEvent.click(screen.getByRole("button", { name: label }));
      expect(navigation.navigate).toHaveBeenLastCalledWith({ to: destination });
    }
    expect(screen.queryByText(song.title)).toBeNull();
  });

  it("当前音源不支持的入口隐藏，FM 和广播仍然可用", () => {
    render(<DiscoveryShortcuts sourceLabel="测试音源" songs={[]} playlists={[]} charts={[]}
      showLatest={false} showPlaylists={false} showCharts={false} />);
    expect(screen.getAllByRole("article")).toHaveLength(5);
    expect(screen.getAllByRole("article")[0].getAttribute("aria-label")).toBe("每日推荐");
    fireEvent.click(screen.getByRole("button", { name: "我的收藏" }));
    expect(navigation.navigate).toHaveBeenLastCalledWith({ to: "/my/playlists" });
    expect(screen.queryByRole("heading", { name: "每日新歌" })).toBeNull();
    expect(screen.queryByRole("heading", { name: "歌单广场" })).toBeNull();
    expect(screen.queryByRole("heading", { name: "排行榜" })).toBeNull();
    expect(screen.getByRole("button", { name: "开始收听私人 FM" })).toBeTruthy();
    expect(screen.getByRole("article", { name: "网络广播" })).toBeTruthy();
  });

  it("开始 FM 时防止重复点击，未完成的准备过程仍然可以取消", async () => {
    let finishStart!: () => void;
    useRadioStore.setState({
      start: vi.fn(() => {
        useRadioStore.setState({ loading: true });
        return new Promise<void>(resolve => { finishStart = resolve; });
      }),
    });
    render(<Shortcuts />);
    const start = screen.getByRole("button", { name: "开始收听私人 FM" });
    fireEvent.click(start);
    fireEvent.click(start);
    expect(useRadioStore.getState().start).toHaveBeenCalledOnce();
    const cancel = screen.getByRole("button", { name: "取消" });
    expect((cancel as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(cancel);
    expect(useRadioStore.getState().stop).toHaveBeenCalledWith(false);
    expect(screen.getByRole("button", { name: "开始收听私人 FM" })).toBeTruthy();
    expect(navigation.navigate).not.toHaveBeenCalled();
    await act(async () => { finishStart(); });
  });

  it("FM 暂停和继续沿用当前队列，下一首调用 FM 动作", async () => {
    useRadioStore.setState({ active: true, queueClaimed: true });
    usePlayerStore.setState({ state: playerStatus("playing") });
    const originalQueue = usePlayerStore.getState().queue;
    render(<Shortcuts />);
    const card = within(screen.getByRole("article", { name: "私人 FM" }));
    expect(card.getByText(song.title)).toBeTruthy();
    expect(card.getByText("正在收听")).toBeTruthy();
    fireEvent.click(card.getByRole("button", { name: "暂停私人 FM" }));
    await waitFor(() => expect((card.getByRole("button", { name: "继续私人 FM" }) as HTMLButtonElement).disabled).toBe(false));
    expect(card.getByText("已暂停")).toBeTruthy();
    fireEvent.click(card.getByRole("button", { name: "继续私人 FM" }));
    await waitFor(() => expect(card.getByRole("button", { name: "暂停私人 FM" })).toBeTruthy());
    fireEvent.click(card.getByRole("button", { name: "私人 FM 下一首" }));
    expect(usePlayerStore.getState().toggle).toHaveBeenCalledTimes(2);
    expect(usePlayerStore.getState().queue).toBe(originalQueue);
    expect(useRadioStore.getState().start).not.toHaveBeenCalled();
    expect(useRadioStore.getState().next).toHaveBeenCalledOnce();
    expect(navigation.navigate).not.toHaveBeenCalled();
  });

  it("外部换歌和队列归属变化同步到卡片，不把普通歌曲误当作 FM", () => {
    useRadioStore.setState({ active: true, queueClaimed: true });
    render(<Shortcuts />);
    const card = within(screen.getByRole("article", { name: "私人 FM" }));
    act(() => usePlayerStore.setState({ queueIndex: 1, state: playerStatus("playing", nextSong) }));
    expect(card.getByText(nextSong.title)).toBeTruthy();
    expect(card.queryByText(song.title)).toBeNull();
    act(() => useRadioStore.setState({ active: false, queueClaimed: false }));
    expect(card.queryByText(nextSong.title)).toBeNull();
    expect(card.queryByRole("button", { name: "私人 FM 下一首" })).toBeNull();
    expect(card.getByRole("button", { name: "开始收听私人 FM" })).toBeTruthy();
  });

  it("广播暂停、继续和停止与全局状态同步，按钮不触发页面跳转", async () => {
    useBroadcastStore.setState({ status: live("playing"), currentStation: station });
    render(<Shortcuts />);
    const card = within(screen.getByRole("article", { name: "网络广播" }));
    expect(card.getByText(station.name)).toBeTruthy();
    expect(card.getByText(station.currentProgram!)).toBeTruthy();
    fireEvent.click(card.getByRole("button", { name: "暂停广播" }));
    await waitFor(() => expect((card.getByRole("button", { name: "继续直播" }) as HTMLButtonElement).disabled).toBe(false));
    expect(card.getByText("已暂停")).toBeTruthy();
    fireEvent.click(card.getByRole("button", { name: "继续直播" }));
    await waitFor(() => expect(card.getByRole("button", { name: "暂停广播" })).toBeTruthy());
    fireEvent.click(card.getByRole("button", { name: "停止广播" }));
    expect(useBroadcastStore.getState().pause).toHaveBeenCalledOnce();
    expect(useBroadcastStore.getState().resume).toHaveBeenCalledOnce();
    expect(useBroadcastStore.getState().stop).toHaveBeenCalledOnce();
    expect(card.queryByText(station.name)).toBeNull();
    expect(navigation.navigate).not.toHaveBeenCalled();
    expect(usePlayerStore.getState().toggle).not.toHaveBeenCalled();
  });

  it("正在连接时仍能停止，连接失败可重试，缺少线路时引导选择电台", async () => {
    useBroadcastStore.setState({ status: live("buffering"), currentStation: station });
    render(<Shortcuts />);
    const card = within(screen.getByRole("article", { name: "网络广播" }));
    expect((card.getByRole("button", { name: "正在连接…" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(card.getByRole("button", { name: "停止广播" }));
    expect(useBroadcastStore.getState().stop).toHaveBeenCalledOnce();
    act(() => useBroadcastStore.setState({ status: live("error"), currentStation: station }));
    fireEvent.click(card.getByRole("button", { name: "重新连接" }));
    await waitFor(() => expect(useBroadcastStore.getState().retry).toHaveBeenCalledOnce());
    act(() => useBroadcastStore.setState({ currentStation: null }));
    fireEvent.click(card.getByRole("button", { name: "浏览电台" }));
    expect(navigation.navigate).toHaveBeenLastCalledWith({ to: "/broadcast" });
    expect(useBroadcastStore.getState().resume).not.toHaveBeenCalled();
  });

  it("原生恢复的广播即使没有目录详情，也能显示电台名并暂停", async () => {
    useBroadcastStore.setState({ status: live("playing"), currentStation: null });
    render(<Shortcuts />);
    const card = within(screen.getByRole("article", { name: "网络广播" }));
    expect(card.getByText(station.name)).toBeTruthy();
    fireEvent.click(card.getByRole("button", { name: "暂停广播" }));
    await waitFor(() => expect(useBroadcastStore.getState().pause).toHaveBeenCalledOnce());
  });

  it("点击封面进入对应播放页，不改变播放状态", () => {
    useRadioStore.setState({ active: true, queueClaimed: true });
    useBroadcastStore.setState({ status: live("playing"), currentStation: station });
    render(<Shortcuts />);
    fireEvent.click(screen.getByRole("button", { name: "打开 FM 播放页" }));
    expect(navigation.navigate).toHaveBeenLastCalledWith({ to: "/radio/playing" });
    fireEvent.click(screen.getByRole("button", { name: "打开广播播放页" }));
    expect(navigation.navigate).toHaveBeenLastCalledWith({ to: "/broadcast/playing" });
    expect(usePlayerStore.getState().toggle).not.toHaveBeenCalled();
    expect(useBroadcastStore.getState().pause).not.toHaveBeenCalled();
  });

  it("从广播切回已暂停的 FM，沿用全局互斥逻辑停止广播", async () => {
    useRadioStore.setState({ active: true, queueClaimed: true });
    useBroadcastStore.setState({ status: live("playing"), currentStation: station });
    function HomeWithPlayback(): React.JSX.Element {
      useBroadcastPlayback();
      return <Shortcuts />;
    }
    render(<HomeWithPlayback />);
    fireEvent.click(screen.getByRole("button", { name: "继续私人 FM" }));
    await waitFor(() => expect(useBroadcastStore.getState().stop).toHaveBeenCalledOnce());
    expect(useRadioStore.getState().start).not.toHaveBeenCalled();
    expect(usePlayerStore.getState().toggle).toHaveBeenCalledOnce();
    expect(within(screen.getByRole("article", { name: "私人 FM" })).getByText("正在收听")).toBeTruthy();
    expect(within(screen.getByRole("article", { name: "网络广播" })).queryByText("直播中")).toBeNull();
  });
});
