// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ChartsPage } from "@/components/discovery/ChartsPage";
import { DiscoverPage } from "@/components/discovery/DiscoverPage";
import { KeepAliveActiveContext } from "@/components/layout/keepAliveActive";
import { clearChartDetailCache, loadChartDetail } from "@/lib/chart-detail";
import { usePlayerStore } from "@/stores/player";
import type { Chart, Track } from "@/types";

const fixture = vi.hoisted(() => ({
  allShelves: false, latest: vi.fn(), playlists: vi.fn(),
  navigate: vi.fn(), charts: vi.fn(), detail: vi.fn(), invoke: vi.fn(), source: "qq", generation: 1,
}));
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => fixture.navigate }));
vi.mock("@/stores/musicSource", () => ({ useMusicSourceStore: () => fixture.source }));
vi.mock("@/stores/sourceRegistry", () => ({
  useSourceLabel: () => fixture.source,
  useSourceRegistryStore: () => fixture.generation,
  useAnySourceSupports: () => true,
  useSourceSupports: (_source: string, feature: string) => fixture.allShelves || feature === "charts",
}));
vi.mock("@/source-engine/client", () => ({ engineSnapshot: () => ({ phase: "ready", plugins: [] }), onEnginePhaseChange: () => () => {} }));
vi.mock("@/components/discovery/DiscoveryShortcuts", () => ({ DiscoveryShortcuts: () => null }));
vi.mock("@/components/mine/LocalMixSection", () => ({ LocalMixSection: () => null }));
vi.mock("@/components/notice/qt-NoticeBar", () => ({ NoticeBarHost: () => null }));
vi.mock("@/components/common/SourceTag", () => ({ SourceTag: () => null }));
vi.mock("@/source-scripts", () => ({
  getCharts: fixture.charts, getChartDetail: fixture.detail,
  getLatestSongs: fixture.latest, getRecommendations: fixture.playlists,
}));
vi.mock("@/lib/source-quality", () => ({ sourcePlayQualityOf: () => "320" }));
vi.mock("@/lib/quality-fallback", () => ({
  peekQualityCeiling: () => null, normalizeQualityForSource: () => "320",
  resolvePlayUrlWithFallback: async () => ({ url: "" }),
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: fixture.invoke }));

const chart: Chart = { id: "hot", name: "热歌", platform: "qq", picUrl: "", description: null };
const song: Track = { id: "one", title: "单曲", platform: "qq", singer: "歌手", album: "", picUrl: "", duration: 185 };
const tracks = [song, ...[2, 3, 4].map((id) => ({ ...song, id: String(id), title: `第${id}首` }))];
const playButton = () => screen.getByRole("button", { name: "播放榜单 热歌" });
const commands = () => fixture.invoke.mock.calls.map(([name]) => name);

function pendingDetails() {
  let resolve!: (rows: Track[]) => void;
  const pending = new Promise<Track[]>((done) => { resolve = done; });
  fixture.detail.mockReturnValueOnce(pending);
  return resolve;
}

beforeEach(() => {
  vi.resetAllMocks();
  clearChartDetailCache();
  fixture.source = "qq";
  fixture.generation = 1;
  fixture.allShelves = false;
  fixture.charts.mockResolvedValue([chart]);
  fixture.detail.mockResolvedValue(tracks);
  let ticket = 0;
  fixture.invoke.mockImplementation(async (command: string) => command === "begin_play_intent" ? ++ticket : { applied: true });
  usePlayerStore.setState(usePlayerStore.getInitialState());
});

describe.each([ChartsPage, DiscoverPage])("%s 的榜单", (Page) => {
  it.each(["单曲", "下一首", "暂停"])("等待整榜时改选%s，迟到的详情不能替换队列", async (choice) => {
    const resolve = pendingDetails();
    render(<Page />);
    await waitFor(() => expect(fixture.detail).toHaveBeenCalledOnce());
    fireEvent.click(playButton());
    expect(commands()).toContain("begin_play_intent");
    await act(async () => {
      const player = usePlayerStore.getState();
      if (choice === "单曲") await player.play(song);
      if (choice === "下一首") await player.nextTrack();
      if (choice === "暂停") await player.pauseForAction();
      resolve(tracks);
    });
    expect(fixture.detail).toHaveBeenCalledOnce();
    expect(commands()).toContain({ 单曲: "play_track", 下一首: "next", 暂停: "pause" }[choice]);
    expect(commands()).not.toContain("play_queue");
    expect(fixture.invoke).toHaveBeenCalledWith("abandon_play_intent", { playIntent: 1 });
  });

  it("封面查看详情，播放键复用在途请求并播放包括未展示曲目在内的整榜", async () => {
    const resolve = pendingDetails();
    render(<Page />);
    fireEvent.click(await screen.findByLabelText("查看榜单 热歌"));
    expect(fixture.navigate).toHaveBeenCalledWith({ to: "/chart/$platform/$id", params: { platform: "qq", id: "hot" } });
    expect(commands()).not.toContain("begin_play_intent");
    fireEvent.click(playButton());
    await act(async () => { resolve(tracks); });
    expect(screen.queryByText("第4首")).toBeNull();
    expect(fixture.detail).toHaveBeenCalledOnce();
    expect(fixture.invoke).toHaveBeenCalledWith("play_queue", { tracks, startIndex: 0, playIntent: 1 });
    expect(commands().filter((name) => name === "begin_play_intent")).toHaveLength(1);
  });

  it("预取失败后可以单独重试，空榜不播放", async () => {
    fixture.detail.mockRejectedValueOnce(new Error("超时")).mockResolvedValueOnce([]);
    render(<Page />);
    const retry = await screen.findByLabelText("重试加载 热歌");
    expect(screen.queryByText("暂无曲目")).toBeNull();
    fireEvent.click(retry);
    await screen.findByText("暂无曲目");
    fireEvent.click(playButton());
    expect(fixture.detail).toHaveBeenCalledTimes(2);
    expect(commands()).not.toContain("begin_play_intent");
  });

  it("预取失败后点击播放会重新请求并入队", async () => {
    fixture.detail.mockRejectedValueOnce(new Error("超时"));
    render(<Page />);
    await screen.findByLabelText("重试加载 热歌");
    fireEvent.click(playButton());
    await waitFor(() => expect(commands()).toContain("play_queue"));
    expect(fixture.detail).toHaveBeenCalledTimes(2);
  });

  it("有声榜只打开节目列表", async () => {
    fixture.charts.mockResolvedValue([{ ...chart, contentType: "programs" }]);
    render(<Page />);
    fireEvent.click(await screen.findByLabelText("浏览榜单节目 热歌"));
    expect(fixture.navigate).toHaveBeenCalledWith({ to: "/audio-chart/$platform/$id", params: { platform: "qq", id: "hot" } });
    expect(fixture.detail).not.toHaveBeenCalled();
    expect(commands()).not.toContain("begin_play_intent");
  });
});

it("整页排行榜加载失败时可重试，不会触发播放", async () => {
  fixture.charts.mockRejectedValueOnce(new Error("榜单列表超时"));
  render(<ChartsPage />);
  expect(await screen.findByText(/榜单列表超时/)).toBeTruthy();
  expect(fixture.detail).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "重试" }));
  expect(await screen.findByText("第2首")).toBeTruthy();
  expect(fixture.charts).toHaveBeenCalledTimes(2);
  expect(fixture.detail).toHaveBeenCalledOnce();
  expect(commands()).not.toContain("begin_play_intent");
});

it("首页与排行榜共用详情，慢卡片不阻塞其他卡片展示", async () => {
  const resolve = pendingDetails();
  fixture.charts.mockResolvedValue([chart, { ...chart, id: "new", name: "新歌" }]);
  render(<><DiscoverPage /><ChartsPage /></>);
  await waitFor(() => expect(screen.getAllByText("第2首")).toHaveLength(2));
  expect(fixture.charts).toHaveBeenCalledOnce();
  expect(fixture.detail).toHaveBeenCalledTimes(2);
  await act(async () => { resolve([]); });
  expect(screen.getAllByText("暂无曲目")).toHaveLength(2);
});

it.each([DiscoverPage, ChartsPage])("%s 后台切源只加载最终选择，重复返回不重拉", async (Page) => {
  const page = (active: boolean) => <KeepAliveActiveContext.Provider value={active}><Page /></KeepAliveActiveContext.Provider>;
  const view = render(page(true));
  await waitFor(() => expect(fixture.detail).toHaveBeenCalledOnce());
  view.rerender(page(false));
  fixture.source = "kg";
  view.rerender(page(false));
  fixture.source = "wyy";
  fixture.charts.mockResolvedValue([{ ...chart, platform: "wyy", name: "新榜" }]);
  view.rerender(page(false));
  expect(fixture.charts).toHaveBeenCalledOnce();
  view.rerender(page(true));
  await waitFor(() => expect(fixture.detail).toHaveBeenCalledTimes(2));
  view.rerender(page(false));
  view.rerender(page(true));
  expect(fixture.charts.mock.calls).toEqual([["qq"], ["wyy"]]);
  expect(fixture.detail).toHaveBeenCalledTimes(2);
});

it("榜单预取最多同时四个，切走后在途请求完成也不再启动排队任务", async () => {
  fixture.charts.mockResolvedValue(Array.from({ length: 12 }, (_, index) => ({ ...chart, id: String(index) })));
  const finish = Array.from({ length: 4 }, () => pendingDetails());
  const view = render(<KeepAliveActiveContext.Provider value><ChartsPage /></KeepAliveActiveContext.Provider>);
  await waitFor(() => expect(fixture.detail).toHaveBeenCalledTimes(4));
  view.rerender(<KeepAliveActiveContext.Provider value={false}><ChartsPage /></KeepAliveActiveContext.Provider>);
  await act(async () => { finish.forEach((resolve) => resolve(tracks)); });
  expect(fixture.detail).toHaveBeenCalledTimes(4);
});

it("首页加载时使用读屏提示，失败仅重试当前区块，其他卡片保持可用", async () => {
  fixture.allShelves = true;
  let finish!: (rows: Track[]) => void;
  fixture.latest.mockReturnValueOnce(new Promise<Track[]>((done) => { finish = done; }));
  fixture.playlists.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce([
    { id: "list", platform: "qq", name: "歌单一", picUrl: "" },
  ]);
  render(<DiscoverPage />);
  for (const message of ["正在加载新歌…", "正在加载歌单…", "正在加载榜单…"]) {
    const status = screen.getByText(message);
    expect(status.getAttribute("role")).toBe("status");
    expect(status.classList.contains("sr-only")).toBe(true);
  }
  await screen.findByText("推荐歌单加载失败");
  await screen.findByLabelText("查看榜单 热歌");
  fireEvent.click(screen.getByRole("button", { name: "重试" }));
  await screen.findByText("歌单一");
  expect(screen.getByText("正在加载新歌…")).toBeTruthy();
  await act(async () => { finish([{ ...song, title: "独立新歌" }]); });
  expect(screen.getByText("独立新歌")).toBeTruthy();
  expect(screen.queryByText(/正在加载(新歌|歌单|榜单)/)).toBeNull();
  expect(fixture.latest).toHaveBeenCalledOnce();
  expect(fixture.charts).toHaveBeenCalledOnce();
  expect(fixture.playlists).toHaveBeenCalledTimes(2);
});

it("首页刷新期间切换音源，旧榜单列表不会覆盖新音源", async () => {
  const view = render(<DiscoverPage />);
  await screen.findByLabelText("查看榜单 热歌");
  let finish!: (rows: Chart[]) => void;
  fixture.charts.mockReturnValueOnce(new Promise<Chart[]>((done) => { finish = done; }));
  fireEvent.click(screen.getByLabelText("刷新榜单"));
  expect(screen.getByLabelText("查看榜单 热歌")).toBeTruthy();
  expect(screen.queryByText("正在加载榜单…")).toBeNull();
  fixture.source = "wyy";
  fixture.charts.mockResolvedValue([{ ...chart, platform: "wyy", name: "新榜" }]);
  view.rerender(<DiscoverPage />);
  await screen.findByLabelText("查看榜单 新榜");
  await act(async () => { finish([chart]); });
  expect(screen.queryByLabelText("查看榜单 热歌")).toBeNull();
  expect(screen.getByLabelText("查看榜单 新榜")).toBeTruthy();
  expect(fixture.detail).toHaveBeenCalledTimes(2);
});

it("刷新、清理和数据包更新后不复用旧请求", async () => {
  const resolve = pendingDetails();
  const old = loadChartDetail(chart, false, 1);
  expect(loadChartDetail(chart, false, 1)).toBe(old);
  const fresh = await loadChartDetail(chart, true, 1);
  resolve([]);
  await old;
  expect(await loadChartDetail(chart, false, 1)).toBe(fresh);
  expect(clearChartDetailCache()).toBe(1);
  await loadChartDetail(chart, false, 1);
  await loadChartDetail(chart, false, 2);
  expect(fixture.detail).toHaveBeenCalledTimes(4);
});
