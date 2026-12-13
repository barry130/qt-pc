// @vitest-environment jsdom
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { Track } from "@/types";
import { useListPreferences } from "@/stores/listPreferences";
import { personalTracks } from "@/hooks/useLibrarySearch";
import { useDownloadsStore } from "@/stores/downloads";
import type { DownloadTask } from "@/types";

const mocks = vi.hoisted(() => ({
  play: vi.fn(async () => undefined),
  playQueue: vi.fn(async (_tracks: Track[], _index: number) => ({ applied: true, ticket: 0, target: null })),
  queueAppend: vi.fn(async () => undefined),
  navigate: vi.fn(),
  startDownload: vi.fn(async (_track: Track, _quality: string) => undefined),
  getDownloadQuality: vi.fn(async () => "320k"),
  listMyPlaylists: vi.fn(async () => [{ pid: "p1", name: "回归歌单", platform: "local", trackCount: 0 }]),
  getPlaylistTracks: vi.fn(async (): Promise<Track[]> => []),
  addTracksToPlaylist: vi.fn(async (_pid: string, tracks: Track[]) => tracks.length),
  removeTracksFromPlaylist: vi.fn(async () => undefined),
  getPlaylistDetail: vi.fn(),
  getCharts: vi.fn(async () => [{ id: "chart", platform: "qq", name: "回归榜单", picUrl: "" }]),
  getChartDetail: vi.fn(),
  getArtistSongs: vi.fn(),
  artistRoute: { platform: "qq", id: "artist", name: "回归歌手", artistId: "artist-id" },
  getLocalTracks: vi.fn(async (): Promise<Track[]> => []),
  listDownloads: vi.fn(async (): Promise<DownloadTask[]> => []),
  deleteLocalTracks: vi.fn(async (_paths: string[], _deleteFile: boolean) => undefined),
}));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => vi.fn()) }));
vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => mocks.navigate,
  useRouter: () => ({ history: { back: vi.fn() } }),
  useParams: () => ({ platform: mocks.artistRoute.platform, id: mocks.artistRoute.id }),
  useSearch: () => ({ name: mocks.artistRoute.name, id: mocks.artistRoute.artistId }),
}));
vi.mock("@/services/ipc", () => ({
  LOCAL_PLATFORM: "local",
  queueAppend: mocks.queueAppend,
  startDownload: mocks.startDownload,
  getDownloadQuality: mocks.getDownloadQuality,
  listMyPlaylists: mocks.listMyPlaylists,
  getPlaylistTracks: mocks.getPlaylistTracks,
  addTracksToPlaylist: mocks.addTracksToPlaylist,
  removeTracksFromPlaylist: mocks.removeTracksFromPlaylist,
  likeSessionEpoch: vi.fn(async () => 1),
  checkFavoriteFlags: vi.fn(async (tracks: Track[]) => tracks.map(() => false)),
  checkDisliked: vi.fn(async (tracks: Track[]) => tracks.map(() => false)),
  isPlaylistFavorited: vi.fn(async () => false),
  getLocalCover: vi.fn(async () => null),
  getLocalTracks: mocks.getLocalTracks,
  listDownloads: mocks.listDownloads,
  listDownloadedTrackIds: vi.fn(async () => []),
  getScanDirs: vi.fn(async () => []),
  getMissingLocalTracks: vi.fn(async () => []),
  getLocalTrackFiles: vi.fn(async () => []),
  getScanMinDuration: vi.fn(async () => 60),
  getScanMinSize: vi.fn(async () => 1048576),
  getLibraryWatch: vi.fn(async () => true),
  setLibraryWatch: vi.fn(async () => undefined),
  deleteLocalTracks: mocks.deleteLocalTracks,
  LIBRARY_SCAN_PROGRESS_EVENT: "library-scan-progress",
  LIBRARY_CHANGED_EVENT: "library-changed",
}));
vi.mock("@/source-scripts", () => ({
  getPlaylistDetail: mocks.getPlaylistDetail,
  getCharts: mocks.getCharts,
  getChartDetail: mocks.getChartDetail,
  getArtistSongs: mocks.getArtistSongs,
  DEFAULT_SEARCH_PAGE_MAX: 50,
}));

import { TrackList } from "@/components/discovery/TrackList";
import { BatchBar } from "@/components/discovery/BatchBar";
import { PlaylistDetailPage } from "@/components/discovery/PlaylistDetailPage";
import { LibraryPage } from "@/components/library/LibraryPage";
import { ArtistPage } from "@/components/discovery/ArtistPage";
import { clearChartDetailCache, loadChartDetail } from "@/lib/chart-detail";
import { clearPagedAllJobs } from "@/lib/paged-all";
import { filterTracks, retainTrackSelection, trackSelectionKey } from "@/lib/track-selection";
import { usePlayerStore } from "@/stores/player";
import { useSourceRegistryStore } from "@/stores/sourceRegistry";

function track(id: string, title = `曲目${id}`, platform: Track["platform"] = "qq"): Track {
  return { id, title, platform, singer: "Singer", album: "Album", picUrl: "", duration: 180, musicId: null };
}
const songs = [track("same", "Alpha"), track("same", "Beta", "wyy"), track("3", "Gamma"), track("4", "Delta")];
function SelectionHarness({ tracks = songs, local = false }: { tracks?: Track[]; local?: boolean }) {
  const [ids, setIds] = useState(new Set<string>());
  return <>
    <output data-testid="keys">{[...ids].join(",")}</output>
    <TrackList tracks={tracks} selection={{ ids, onToggle: () => {}, onChange: setIds, keyOf: local ? (t) => t.id : undefined }} />
  </>;
}
function row(title: string): HTMLElement {
  return screen.getByText(title).closest<HTMLElement>("[data-track-row='true']")!;
}
function keys(): string { return screen.getByTestId("keys").textContent ?? ""; }

beforeEach(() => {
  vi.clearAllMocks();
  usePlayerStore.setState({ play: mocks.play, playQueue: mocks.playQueue });
  mocks.getPlaylistDetail.mockResolvedValue({ name: "回归歌单", picUrl: "", playCount: "", tracks: songs });
  mocks.getChartDetail.mockResolvedValue(songs);
  mocks.getArtistSongs.mockReset().mockResolvedValue({ songs, picUrl: "", hasMore: false });
  mocks.artistRoute = { platform: "qq", id: "artist", name: "回归歌手", artistId: "artist-id" };
  mocks.getPlaylistTracks.mockResolvedValue([]);
  mocks.getLocalTracks.mockResolvedValue([
    track("F:/alpha.mp3", "本地Alpha", "local"),
    track("F:/beta.mp3", "本地Beta", "local"),
    track("F:/gamma.mp3", "本地Gamma", "local"),
  ]);
});

afterEach(() => {
  clearChartDetailCache();
  clearPagedAllJobs();
});

describe("曲目多选交互", () => {
  it("紧凑双击只播放一次，键盘仍可直接播放", () => {
    useListPreferences.setState({ doubleClick: true, density: "compact" });
    try {
      render(<TrackList tracks={songs} />);
      const first = row("Alpha");
      expect(first.style.minHeight).toBe("2.875rem");
      fireEvent.click(first, { detail: 1 });
      expect(mocks.play).not.toHaveBeenCalled();
      fireEvent.click(first, { detail: 2 });
      expect(mocks.play).toHaveBeenCalledOnce();
      fireEvent.keyDown(first, { key: "Enter" });
      expect(mocks.play).toHaveBeenCalledTimes(2);
    } finally { act(() => useListPreferences.setState({ doubleClick: false, density: "standard" })); }
  });

  it("普通点击播放，Ctrl/Meta 切换只选对应平台，Shift 按可见顺序替换范围", () => {
    render(<SelectionHarness />);
    fireEvent.click(row("Alpha"));
    expect(mocks.play).toHaveBeenCalledWith(songs[0]);
    mocks.play.mockClear();
    fireEvent.click(row("Alpha"), { ctrlKey: true });
    expect(keys()).toBe("qq:same");
    fireEvent.click(row("Gamma"), { shiftKey: true });
    expect(keys()).toBe("qq:same,wyy:same,qq:3");
    fireEvent.click(row("Beta"), { metaKey: true });
    expect(keys()).toBe("qq:same,qq:3");
    fireEvent.click(row("Delta"), { shiftKey: true });
    expect(keys()).toBe("wyy:same,qq:3,qq:4");
    expect(mocks.play).not.toHaveBeenCalled();
  });

  it("复选框 Shift 范围、本地 keyOf 裸路径兼容且不会触发行播放", () => {
    render(<SelectionHarness tracks={[track("F:/a.mp3", "本地A", "local"), track("F:/b.mp3", "本地B", "local")]} local />);
    fireEvent.click(screen.getByLabelText("选择 本地A"));
    fireEvent.click(screen.getByLabelText("选择 本地B"), { shiftKey: true });
    expect(keys()).toBe("F:/a.mp3,F:/b.mp3");
    expect((screen.getByLabelText("选择 本地A") as HTMLInputElement).checked).toBe(true);
    expect(mocks.play).not.toHaveBeenCalled();
  });

  it("键盘 Shift 方向 / Ctrl+A / Escape 可选可清，子按钮 Enter 不会误播放", () => {
    render(<SelectionHarness />);
    row("Alpha").focus();
    fireEvent.keyDown(row("Alpha"), { key: "ArrowDown", shiftKey: true });
    expect(document.activeElement).toBe(row("Beta"));
    expect(keys()).toBe("qq:same,wyy:same");
    fireEvent.keyDown(row("Beta"), { key: "ArrowDown", shiftKey: true });
    expect(keys()).toBe("qq:same,wyy:same,qq:3");
    fireEvent.keyDown(row("Gamma"), { key: "a", ctrlKey: true });
    expect(keys()).toBe("qq:same,wyy:same,qq:3,qq:4");
    fireEvent.keyDown(row("Gamma"), { key: "Escape" });
    expect(keys()).toBe("");
    fireEvent.keyDown(row("Gamma").querySelector("button")!, { key: "Enter" });
    expect(mocks.play).not.toHaveBeenCalled();
    fireEvent.keyDown(row("Gamma"), { key: "Enter" });
    expect(mocks.play).toHaveBeenCalledWith(songs[2]);
  });

  it("锚点被过滤后从当前项重新选择，批量只保留可见键", () => {
    const view = render(<SelectionHarness />);
    fireEvent.click(row("Alpha"), { ctrlKey: true });
    view.rerender(<SelectionHarness tracks={[songs[1], songs[3]]} />);
    fireEvent.click(row("Delta"), { shiftKey: true });
    expect(keys()).toBe("qq:4");
    expect([...retainTrackSelection([songs[3]], new Set(["qq:same", "qq:4"]))]).toEqual(["qq:4"]);
  });
});

describe("批量管理边界", () => {
  it("半选用原生 indeterminate，全选和下载只操作当前传入的可见歌曲", async () => {
    const change = vi.fn();
    render(<BatchBar tracks={[songs[0], songs[2]]} selected={new Set(["qq:same", "wyy:same"])} selectionKey={trackSelectionKey} onSelectedChange={change} />);
    const all = screen.getByLabelText("全选") as HTMLInputElement;
    expect(all.indeterminate).toBe(true);
    expect(all.getAttribute("aria-checked")).toBe("mixed");
    fireEvent.click(all);
    expect(change).toHaveBeenCalledWith(new Set(["qq:same", "qq:3"]));
    fireEvent.click(screen.getByLabelText("批量下载（1）"));
    await waitFor(() => expect(mocks.startDownload).toHaveBeenCalledTimes(1));
    expect(mocks.startDownload.mock.calls[0][0]).toEqual(songs[0]);
  });

  it("查重等待期间改变筛选会取消旧批次，旧请求不能恢复确认或收藏隐藏歌曲", async () => {
    let resolveOld!: (tracks: Track[]) => void;
    const visible = [songs[0]];
    const ids = new Set([trackSelectionKey(songs[0])]);
    const view = render(<BatchBar tracks={visible} selected={ids} selectionKey={trackSelectionKey} onSelectedChange={() => {}} />);
    fireEvent.click(screen.getByLabelText("批量收藏（1）"));
    await waitFor(() => expect(screen.getByText("回归歌单")).toBeTruthy());
    mocks.getPlaylistTracks.mockImplementationOnce(() => new Promise((resolve) => { resolveOld = resolve; }));
    fireEvent.click(screen.getByText("回归歌单"));
    await waitFor(() => expect(resolveOld).toBeTypeOf("function"));
    view.rerender(<BatchBar tracks={[songs[1]]} selected={new Set([trackSelectionKey(songs[1])])} selectionKey={trackSelectionKey} onSelectedChange={() => {}} />);
    await act(async () => { resolveOld([]); });
    expect(mocks.addTracksToPlaylist).not.toHaveBeenCalled();
    expect(screen.queryByText("继续收藏")).toBeNull();
  });
});

describe("本地曲库检索的批量删除范围", () => {
  it("下载期间合并连续刷新，完成后曲库立即展示新文件，失败保留上次结果", async () => {
    useDownloadsStore.setState({ ...useDownloadsStore.getInitialState(), loaded: true });
    let finish!: (tasks: DownloadTask[]) => void;
    const task = { id: "current", track: songs[0], status: "done", filePath: "F:/current.mp3" } as DownloadTask;
    mocks.listDownloads.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; })).mockResolvedValueOnce([task]);
    render(<LibraryPage />);
    await screen.findByText("本地Alpha");
    fireEvent.change(screen.getByLabelText("搜索范围"), { target: { value: "downloads" } });
    const { refresh } = useDownloadsStore.getState();
    await act(async () => {
      const updates = [refresh(), refresh(), refresh(), refresh()];
      expect(mocks.listDownloads).toHaveBeenCalledOnce();
      finish([]);
      await Promise.all(updates);
    });
    expect(mocks.listDownloads).toHaveBeenCalledTimes(2);
    expect(screen.getByText("Alpha")).toBeTruthy();
    mocks.listDownloads.mockRejectedValueOnce(new Error("offline"));
    await act(refresh);
    expect(screen.getByText("下载读取失败，重试")).toBeTruthy();
    expect(screen.getByText("Alpha")).toBeTruthy();
  });

  it("一万个歌手只挂载当前页分组，翻页后的全选只影响这个歌手", async () => {
    mocks.getLocalTracks.mockResolvedValueOnce(Array.from({ length: 10000 }, (_, index) => ({ ...track(`F:/music/${index}.flac`, `本地${index}`, "local"), singer: `歌手${index}` })));
    render(<LibraryPage />);
    await screen.findByLabelText("搜索本地歌曲");
    fireEvent.click(screen.getByText("歌手", { selector: "button" }));
    const groups = screen.getByLabelText("选择分组") as HTMLSelectElement;
    expect(groups.options).toHaveLength(100);
    const first = groups.value;
    fireEvent.click(screen.getByText("下一页"));
    expect(groups.value).not.toBe(first);
    fireEvent.click(screen.getByLabelText("全选"));
    expect(screen.getByText("已选 1 首")).toBeTruthy();
  });

  it("跨库搜索保留本地文件、下载路径和不同平台的同 ID 收藏", () => {
    const local = track("D:/local.flac", "本地", "local");
    const download = { status: "done", filePath: "D:/download.mp3", track: songs[0] } as DownloadTask;
    const results = personalTracks("all", [local], [download, { ...download, status: "failed" }], [songs[0], songs[1]]);
    expect(results.map((item) => [item.platform, item.id])).toEqual([["local", local.id], ["local", download.filePath], ["wyy", songs[1].id]]);
  });

  it("拼音首字母与全拼都能找到本地歌名", async () => {
    mocks.getLocalTracks.mockResolvedValueOnce([track("D:/name.flac", "稻香", "local")]);
    render(<LibraryPage />);
    await screen.findByText("稻香");
    const search = screen.getByLabelText("搜索本地歌曲");
    fireEvent.change(search, { target: { value: "daoxiang" } });
    expect(await screen.findByText("稻香", {}, { timeout: 3500 })).toBeTruthy();
    fireEvent.change(search, { target: { value: "dx" } });
    expect(screen.getByText("稻香")).toBeTruthy();
  });

  it("路由搜索聚焦输入框，按文件名和歌手组合查找，返回时不覆盖手动修改", async () => {
    mocks.getLocalTracks.mockResolvedValueOnce([
      track("F:\\音乐\\Record-001.mp3", "试录", "local"),
      track("F:/音乐/demo.mp3", "演示", "local"),
    ]);
    const view = render(<LibraryPage searchQuery="Singer 001.MP3" searchKey="first" />);
    const input = await screen.findByRole("searchbox");
    expect(document.activeElement).toBe(input);
    expect(screen.getByText("试录")).toBeTruthy();
    expect(screen.queryByText("演示")).toBeNull();
    fireEvent.change(input, { target: { value: "demo" } });
    view.rerender(<LibraryPage />);
    view.rerender(<LibraryPage searchQuery="Singer 001.MP3" searchKey="first" />);
    expect(screen.getByText("演示")).toBeTruthy();
    view.rerender(<LibraryPage searchQuery="Singer 001.MP3" searchKey="second" />);
    expect(screen.getByText("试录")).toBeTruthy();
    expect(screen.queryByText("演示")).toBeNull();
  });

  it("大曲库只挂载附近行，检索和播放仍使用所有匹配曲目", async () => {
    mocks.getLocalTracks.mockResolvedValueOnce(Array.from({ length: 1500 }, (_, index) => track(`F:/mix/${index}.flac`, `曲目${index}`, "local")));
    const view = render(<LibraryPage />);
    const search = await screen.findByLabelText("搜索本地歌曲");
    expect(view.container.querySelectorAll("[data-track-row]").length).toBeLessThan(60);
    fireEvent.change(search, { target: { value: "1499.flac" } });
    expect(screen.getByText("曲目1499")).toBeTruthy();
    fireEvent.change(search, { target: { value: "flac" } });
    fireEvent.click(screen.getByLabelText("播放当前列表全部歌曲"));
    expect(mocks.playQueue.mock.calls[0]?.[0]).toHaveLength(1500);
  });

  it("读取失败有单独的重试入口，不显示空库", async () => {
    mocks.getLocalTracks.mockRejectedValueOnce(new Error("unavailable"));
    render(<LibraryPage />);
    const retry = await screen.findByText("重新读取");
    expect(screen.queryByText("暂无本地歌曲")).toBeNull();
    fireEvent.click(retry);
    expect(await screen.findByText("本地Alpha")).toBeTruthy();
  });

  it("全选后搜索会裁剪隐藏路径，删除 IPC 仅收到当前可见选中项", async () => {
    render(<LibraryPage />);
    await screen.findByText("本地Alpha");
    fireEvent.click(screen.getByLabelText("全选"));
    expect(screen.getByText("已选 3 首")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("搜索本地歌曲"), { target: { value: "beta" } });
    expect(screen.queryByText("本地Alpha")).toBeNull();
    expect(screen.getByText("已选 1 首")).toBeTruthy();
    fireEvent.click(screen.getByLabelText("批量删除（1）"));
    fireEvent.click(screen.getByText("仅删除记录（保留文件）"));
    await waitFor(() => expect(mocks.deleteLocalTracks).toHaveBeenCalledWith(["F:/beta.mp3"], false));
  });

  it("清空检索不恢复隐藏选择，半选与无结果计数匹配可见范围", async () => {
    render(<LibraryPage />);
    await screen.findByText("本地Alpha");
    fireEvent.click(screen.getByLabelText("全选"));
    const search = screen.getByLabelText("搜索本地歌曲");
    fireEvent.change(search, { target: { value: "alpha" } });
    fireEvent.change(search, { target: { value: "" } });
    expect(screen.getByText("已选 1 首")).toBeTruthy();
    expect((screen.getByLabelText("选择 本地Alpha") as HTMLInputElement).checked).toBe(true);
    expect((screen.getByLabelText("选择 本地Beta") as HTMLInputElement).checked).toBe(false);
    const all = screen.getByLabelText("全选") as HTMLInputElement;
    expect(all.indeterminate).toBe(true);
    expect(all.getAttribute("aria-checked")).toBe("mixed");
    fireEvent.change(search, { target: { value: "no-match" } });
    expect(screen.getByText("匹配拼音…")).toBeTruthy();
    expect(screen.queryByText("没有匹配的歌曲")).toBeNull();
    expect(await screen.findByText("没有匹配的歌曲", {}, { timeout: 3500 })).toBeTruthy();
    expect((screen.getByLabelText("批量删除") as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByLabelText("全选") as HTMLInputElement).indeterminate).toBe(false);
    fireEvent.change(search, { target: { value: "" } });
    expect((screen.getByLabelText("选择 本地Alpha") as HTMLInputElement).checked).toBe(false);
    expect(screen.queryByText(/已选 \d+ 首/)).toBeNull();
  });
});

describe("歌手歌曲内检索", () => {
  it("筛选联动播放和批量下载，清空不会恢复隐藏选择，输入不会重新请求", async () => {
    render(<ArtistPage />);
    await screen.findByText("Alpha");
    const input = screen.getByRole("searchbox", { name: "歌手歌曲内搜索" });
    fireEvent.click(screen.getByLabelText("全选"));
    fireEvent.change(input, { target: { value: " bETA sINGER alBUM " } });
    expect(screen.queryByText("Alpha")).toBeNull();
    expect(screen.getByText("显示 1 / 4 首")).toBeTruthy();
    expect(screen.getByText("已选 1 首")).toBeTruthy();
    fireEvent.click(screen.getByLabelText("播放筛选出的 1 首并替换队列"));
    expect(mocks.playQueue).toHaveBeenCalledWith([songs[1]], 0);
    fireEvent.click(screen.getByLabelText("批量下载（1）"));
    await waitFor(() => expect(mocks.startDownload).toHaveBeenCalledTimes(1));
    expect(mocks.startDownload.mock.calls[0][0]).toEqual(songs[1]);
    fireEvent.keyDown(input, { key: "Escape" });
    expect((input as HTMLInputElement).value).toBe("");
    expect(screen.getByText("Alpha")).toBeTruthy();
    expect((screen.getByLabelText("选择 Alpha") as HTMLInputElement).checked).toBe(false);
    expect((screen.getByLabelText("选择 Beta") as HTMLInputElement).checked).toBe(true);
    fireEvent.change(input, { target: { value: "no-match" } });
    expect(screen.getByText(/没有匹配的歌曲/)).toBeTruthy();
    expect((screen.getByLabelText("播放筛选出的 0 首并替换队列") as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByLabelText("批量下载") as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "清空搜索" }));
    expect(screen.getByText("已选 0 首")).toBeTruthy();
    expect(screen.getByText("共 4 首歌")).toBeTruthy();
    expect(mocks.getArtistSongs).toHaveBeenCalledTimes(1);
  });

  it("后台追加页继续按当前关键词筛选，计数与播放范围同步更新", async () => {
    let finish!: (value: { songs: Track[]; picUrl: string; hasMore: boolean }) => void;
    mocks.getArtistSongs
      .mockResolvedValueOnce({ songs: [songs[0]], picUrl: "", hasMore: true })
      .mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    render(<ArtistPage />);
    await screen.findByText("Alpha");
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "beta" } });
    expect(screen.getByText(/显示 0 \/ 1 首/)).toBeTruthy();
    expect(screen.getByRole("progressbar")).toBeTruthy();
    await act(async () => { finish({ songs: [songs[1]], picUrl: "", hasMore: false }); });
    expect(screen.getByText("Beta")).toBeTruthy();
    expect(screen.queryByText("Alpha")).toBeNull();
    expect(screen.getByText("显示 1 / 2 首")).toBeTruthy();
    expect(screen.queryByRole("progressbar")).toBeNull();
    fireEvent.click(screen.getByLabelText("全选"));
    fireEvent.click(screen.getByLabelText("播放筛选出的 1 首并替换队列"));
    expect(screen.getByText("已选 1 首")).toBeTruthy();
    expect(mocks.playQueue).toHaveBeenCalledWith([songs[1]], 0);
    expect(mocks.getArtistSongs).toHaveBeenCalledTimes(2);
  });

  it("切换歌手复位搜索和选择，上一位歌手的迟到响应不污染新页面", async () => {
    const view = render(<ArtistPage />);
    await screen.findByText("Alpha");
    fireEvent.click(screen.getByLabelText("全选"));
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "alpha" } });
    let finish!: (value: { songs: Track[]; picUrl: string; hasMore: boolean }) => void;
    mocks.getArtistSongs.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    mocks.artistRoute = { platform: "qq", id: "slow", name: "慢歌手", artistId: "slow" };
    view.rerender(<ArtistPage />);
    expect(screen.queryByText("Alpha")).toBeNull();
    mocks.artistRoute = { platform: "wyy", id: "final", name: "新歌手", artistId: "final" };
    view.rerender(<ArtistPage />);
    await screen.findByText("Beta");
    expect((screen.getByRole("searchbox") as HTMLInputElement).value).toBe("");
    expect(screen.getByText("已选 0 首")).toBeTruthy();
    await act(async () => { finish({ songs: [track("old", "旧歌曲")], picUrl: "", hasMore: false }); });
    expect(screen.queryByText("旧歌曲")).toBeNull();
    expect(screen.getByText("Beta")).toBeTruthy();
  });
});

describe("歌单与榜单内检索", () => {
  const chart = { platform: "qq", id: "chart", name: "回归榜单", picUrl: "", description: null } as const;

  it.each(["chart", "playlist"] as const)("%s 长列表跨屏选区、检索、播放均按完整曲目计算", async (kind) => {
    const tracks = Array.from({ length: 200 }, (_, index) => track(String(index), `测试曲目${index}`));
    if (kind === "chart") mocks.getChartDetail.mockResolvedValueOnce(tracks);
    else mocks.getPlaylistDetail.mockResolvedValueOnce({ name: "长歌单", tracks, picUrl: "", playCount: "" });
    const view = render(<PlaylistDetailPage platform="qq" id={kind} kind={kind} />);
    await screen.findByText("测试曲目0");
    expect(view.container.querySelectorAll("[data-track-row]").length).toBeLessThan(60);
    fireEvent.keyDown(row("测试曲目0"), { key: "End", shiftKey: true });
    expect(document.activeElement).toBe(row("测试曲目199"));
    expect(screen.getByText("已选 200 首")).toBeTruthy();
    fireEvent.keyDown(document.activeElement!, { key: "ArrowUp", shiftKey: true });
    expect(screen.getByText("已选 199 首")).toBeTruthy();
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "测试曲目1" } });
    expect(row("测试曲目1").dataset.trackIndex).toBe("0");
    expect(screen.getByText("已选 110 首")).toBeTruthy();
    fireEvent.click(screen.getByLabelText("播放筛选出的 111 首并替换队列"));
    expect(mocks.playQueue).toHaveBeenCalledWith(tracks.filter((song) => song.title.startsWith("测试曲目1")), 0);
  });

  it("从榜单卡片打开详情复用榜名和整榜，换包后重新加载", async () => {
    const generation = useSourceRegistryStore.getState().generation;
    await loadChartDetail(chart, false, generation);
    const view = render(<PlaylistDetailPage platform="qq" id="chart" kind="chart" />);
    expect(await screen.findByText("Alpha")).toBeTruthy();
    expect(screen.getByText(chart.name)).toBeTruthy();
    expect(mocks.getCharts).not.toHaveBeenCalled();
    expect(mocks.getChartDetail).toHaveBeenCalledOnce();
    mocks.getChartDetail.mockResolvedValueOnce([track("new", "更新后的歌曲")]);
    try {
      act(() => useSourceRegistryStore.setState({ generation: generation + 1 }));
      expect(await screen.findByText("更新后的歌曲")).toBeTruthy();
      expect(screen.queryByText("Alpha")).toBeNull();
      expect(mocks.getCharts).toHaveBeenCalledOnce();
      expect(mocks.getChartDetail).toHaveBeenCalledTimes(2);
    } finally {
      view.unmount();
      useSourceRegistryStore.setState({ generation });
    }
  });

  it("详情与卡片共用在途请求，失败后的手动重试绕过后续预取", async () => {
    const generation = useSourceRegistryStore.getState().generation;
    let rejectDetail!: (error: Error) => void;
    mocks.getChartDetail.mockReturnValueOnce(new Promise((_, reject) => { rejectDetail = reject; }));
    const pending = loadChartDetail(chart, false, generation).catch(() => null);
    render(<PlaylistDetailPage platform="qq" id="chart" kind="chart" />);
    await act(async () => {
      rejectDetail(new Error("榜单超时"));
      await pending;
    });
    expect(await screen.findByText(/榜单超时/)).toBeTruthy();
    expect(mocks.getChartDetail).toHaveBeenCalledOnce();
    mocks.getChartDetail.mockResolvedValueOnce([track("stale", "预取歌曲")]);
    await loadChartDetail(chart, false, generation);
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    expect(await screen.findByText("Alpha")).toBeTruthy();
    expect(screen.queryByText("预取歌曲")).toBeNull();
    expect(mocks.getChartDetail).toHaveBeenCalledTimes(3);
  });

  it("缺失详情不误报空歌单，重试可以恢复", async () => {
    mocks.getPlaylistDetail.mockResolvedValueOnce({ name: "", complete: false, tracks: [] });
    render(<PlaylistDetailPage platform="qq" id="missing" />);
    expect(await screen.findByText(/音源暂未返回歌单详情/)).toBeTruthy();
    expect(screen.queryByText("共 0 首歌")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    expect(await screen.findByText("Alpha")).toBeTruthy();
  });

  it("已确认的空歌单仍然显示空态", async () => {
    mocks.getPlaylistDetail.mockResolvedValueOnce({ name: "新建歌单", complete: true, tracks: [], picUrl: "" });
    render(<PlaylistDetailPage platform="qq" id="empty" />);
    expect(await screen.findByText("这个歌单还没有歌曲")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "重试" })).toBeNull();
  });

  it("标题/歌手/专辑大小写与多关键字检索保持原始顺序", () => {
    expect(filterTracks(songs, " album SINGER ")).toEqual(songs);
    expect(filterTracks(songs, "aLPHa singer")).toEqual([songs[0]]);
  });

  it.each(["playlist", "chart"] as const)("%s 筛选影响播放全部、全选和批量下载；无结果有空态，清空不恢复隐藏选择", async (kind) => {
    render(<PlaylistDetailPage platform="qq" id={kind} kind={kind} />);
    await waitFor(() => expect(screen.getByText("Alpha")).toBeTruthy());
    const input = screen.getByRole("searchbox");
    fireEvent.click(screen.getByLabelText("全选"));
    fireEvent.change(input, { target: { value: "beta" } });
    expect(screen.queryByText("Alpha")).toBeNull();
    expect(screen.getByText("已选 1 首")).toBeTruthy();
    await act(async () => { fireEvent.click(screen.getByLabelText("将筛选出的 1 首追加到队尾")); });
    expect(mocks.queueAppend).toHaveBeenCalledWith([songs[1]]);
    expect(mocks.playQueue).not.toHaveBeenCalled();
    fireEvent.click(screen.getByLabelText("播放筛选出的 1 首并替换队列"));
    expect(mocks.playQueue).toHaveBeenCalledWith([songs[1]], 0);
    fireEvent.click(screen.getByLabelText("批量下载（1）"));
    await waitFor(() => expect(mocks.startDownload).toHaveBeenCalledTimes(1));
    expect(mocks.startDownload.mock.calls[0][0]).toEqual(songs[1]);
    fireEvent.change(input, { target: { value: "no-match" } });
    expect(screen.getByText(/没有匹配的歌曲/)).toBeTruthy();
    expect((screen.getByLabelText("播放筛选出的 0 首并替换队列") as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByLabelText("将筛选出的 0 首追加到队尾") as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByText("清空搜索"));
    expect(screen.getByLabelText("播放全部")).toBeTruthy();
    expect(screen.getByText("Alpha")).toBeTruthy();
    expect(screen.getByText("已选 0 首")).toBeTruthy();
  });

  it("路由身份变化时立即复位检索/选择，旧异步响应不会污染新页", async () => {
    const view = render(<PlaylistDetailPage platform="qq" id="first" />);
    await waitFor(() => expect(screen.getByText("Alpha")).toBeTruthy());
    fireEvent.click(screen.getByLabelText("全选"));
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "alpha" } });
    let finish!: (value: unknown) => void;
    mocks.getPlaylistDetail.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    view.rerender(<PlaylistDetailPage platform="qq" id="slow" />);
    expect(screen.queryByText("Alpha")).toBeNull();
    view.rerender(<PlaylistDetailPage platform="qq" id="final" />);
    await waitFor(() => expect(screen.getByText("Beta")).toBeTruthy());
    expect((screen.getByRole("searchbox") as HTMLInputElement).value).toBe("");
    expect(screen.getByText("已选 0 首")).toBeTruthy();
    await act(async () => { finish({ name: "旧响应", tracks: [track("old", "旧歌曲")] }); });
    expect(screen.queryByText("旧歌曲")).toBeNull();
    expect(screen.getByText("Beta")).toBeTruthy();
  });
});
