// @vitest-environment jsdom
/**
 * 搜索页「歌曲」页签的**播放全部**。
 *
 * 用户口径：搜索歌曲页面要能一次性把结果全部播起来，而不是只能一首首点。
 *
 * 两个容易写坏的点，这里锁住：
 * 1. 「全部」只能是**已加载**的那批 —— 搜索是一页一页往下拉的（usePagedList），
 *    没加载的第 3 页本来就不在手里；按钮 title 里写清条数，避免误解。
 * 2. 没有结果时不该出现这颗按钮（空列表上的「播放全部」点了什么也不会发生）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, waitFor, within } from "@testing-library/react";
import type { PlaybackState } from "@/types";

/** 路由：本文件以 `?q=` 进结果视图 */
const router = vi.hoisted(() => ({
  navigate: vi.fn(async () => {}),
  search: { q: "晴天", type: "song" } as { q?: string; type?: string },
}));
vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => router.navigate,
  useSearch: () => router.search,
  useRouter: () => ({ history: { canGoBack: () => false, back: vi.fn() } }),
}));

/** 播放器：SearchPage 只用到 play（单首）与 playQueue（整批入队） */
const player = vi.hoisted(() => ({
  play: vi.fn(async () => {}),
  playQueue: vi.fn(async () => {}),
  state: null as PlaybackState | null,
}));
vi.mock("@/stores/player", () => ({
  usePlayerStore: (
    selector: (s: {
      play: typeof player.play;
      playQueue: typeof player.playQueue;
      state: { trackId: string | null } | null;
    }) => unknown,
  ) => selector({ play: player.play, playQueue: player.playQueue, state: player.state }),
}));

const tracks = vi.hoisted(() => [
  { id: "1", platform: "qq", title: "晴天", singer: "周杰伦", album: "", picUrl: "", duration: 269 },
  { id: "2", platform: "qq", title: "稻香", singer: "周杰伦", album: "", picUrl: "", duration: 223 },
  { id: "3", platform: "qq", title: "夜曲", singer: "周杰伦", album: "", picUrl: "", duration: 226 },
]);

const api = vi.hoisted(() => ({
  searchMusic: vi.fn(async (..._args: unknown[]) => [] as unknown[]),
  searchPlaylists: vi.fn(async (..._args: unknown[]) => [] as unknown[]),
  searchArtists: vi.fn(async (..._args: unknown[]) => [] as unknown[]),
  searchAlbums: vi.fn(async (..._args: unknown[]) => [] as unknown[]),
  searchAllBatches: vi.fn(async (..._args: unknown[]) => [] as unknown[]),
  searchMergedPage: vi.fn(async (..._args: unknown[]) => ({ tracks: [] as unknown[], full: false })),
  getAllHotWords: vi.fn(async () => [] as string[]),
}));
vi.mock("@/source-scripts", () => ({
  ...api,
  DEFAULT_SEARCH_PAGE_MAX: 50,
  getSourceRegistry: vi.fn(async () => null),
  resolvePlayUrl: vi.fn(async () => ""),
  resolvePlayUrlDetailed: vi.fn(async () => ({ url: "", reason: "" })),
}));

vi.mock("@/lib/search-history", () => ({
  getSearchHistory: vi.fn(async () => []),
  addSearchHistory: vi.fn(async () => {}),
  removeSearchHistoryItem: vi.fn(async () => {}),
  clearSearchHistory: vi.fn(async () => {}),
}));
vi.mock("@/lib/aggregate-sources", () => ({
  readAggregateSources: vi.fn(async () => null),
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => ({})) }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => vi.fn()) }));

import { SearchPage } from "@/components/SearchPage";
import { useMusicSourceStore } from "@/stores/musicSource";
import { useSourceRegistryStore } from "@/stores/sourceRegistry";
import * as ipc from "@/services/ipc";
import { useToastStore } from "@/stores/toast";

beforeEach(() => {
  vi.clearAllMocks();
  vi.restoreAllMocks();
  player.state = null;
  useToastStore.setState({ items: [] });
  router.search = { q: "晴天", type: "song" };
  useMusicSourceStore.setState({ activeSourceId: "qq", aggregateMode: false });
  useSourceRegistryStore.setState({
    sources: [{ id: "qq", name: "qq音乐", short: "QQ", color: "#000000", searchPageMax: 30 }],
    qualities: [],
    ready: true,
  });
  api.searchMusic.mockImplementation(async () => tracks);
});

afterEach(() => {
  useSourceRegistryStore.setState({ sources: [], qualities: [], ready: false });
});

describe("搜索结果的播放全部", () => {
  it("搜索行的下一首与队尾操作不触发立即播放", async () => {
    const next = vi.spyOn(ipc, "queueAddNext").mockResolvedValue(undefined);
    const append = vi.spyOn(ipc, "queueAppend").mockResolvedValue(undefined);
    const { findByText } = render(<SearchPage />);
    const row = (await findByText("稻香")).closest("[data-track-row]") as HTMLElement;
    fireEvent.click(within(row).getByRole("button", { name: "下一首播放" }));
    await waitFor(() => expect(next).toHaveBeenCalledWith(tracks[1]));
    fireEvent.click(within(row).getByRole("button", { name: "加入播放队列" }));
    await waitFor(() => expect(append).toHaveBeenCalledWith([tracks[1]]));
    expect(player.play).not.toHaveBeenCalled();
    expect(player.playQueue).not.toHaveBeenCalled();
    expect(within(row).getByRole("button", { name: "收藏" })).toBeTruthy();
  });

  it("更多按钮打开复用菜单，键盘可选动作并把焦点还给入口", async () => {
    const append = vi.spyOn(ipc, "queueAppend").mockResolvedValue(undefined);
    const { findByText, getByRole, queryByRole } = render(<SearchPage />);
    await findByText("稻香");
    const trigger = getByRole("button", { name: "更多操作：稻香" });
    trigger.focus();
    fireEvent.click(trigger);
    const first = getByRole("menuitem", { name: "播放" });
    expect(document.activeElement).toBe(first);
    fireEvent.keyDown(first, { key: "ArrowDown" });
    expect(document.activeElement).toBe(getByRole("menuitem", { name: "下一首播放" }));
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: "Escape" });
    expect(queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(trigger);
    fireEvent.click(trigger);
    fireEvent.click(getByRole("menuitem", { name: "加入播放队列" }));
    await waitFor(() => expect(append).toHaveBeenCalledWith([tracks[1]]));
    expect(player.play).not.toHaveBeenCalled();
  });

  it("队列失败给错误反馈，保留搜索结果并不切歌", async () => {
    vi.spyOn(ipc, "queueAddNext").mockRejectedValue(new Error("offline"));
    const { findByText } = render(<SearchPage />);
    const row = (await findByText("稻香")).closest("[data-track-row]") as HTMLElement;
    fireEvent.click(within(row).getByRole("button", { name: "下一首播放" }));
    await waitFor(() => expect(useToastStore.getState().items.some(item => item.kind === "error" && item.text.includes("offline"))).toBe(true));
    expect(row.isConnected).toBe(true);
    expect(player.play).not.toHaveBeenCalled();
  });

  it("跨源同 ID 不会误高亮；实际曲目平台优先于换源后的地址平台", async () => {
    const foreign = { ...tracks[0], platform: "wy", title: "另一来源" };
    api.searchMusic.mockResolvedValue([tracks[0], foreign]);
    player.state = { trackId: "1", sourceId: "qq", track: foreign } as PlaybackState;
    const { findByText } = render(<SearchPage />);
    expect((await findByText("另一来源")).closest("[data-track-row]")?.getAttribute("aria-current")).toBe("true");
    expect((await findByText("晴天")).closest("[data-track-row]")?.hasAttribute("aria-current")).toBe(false);
  });

  it("点「播放全部」= 整批入队并从第一首开始播", async () => {
    const { getByText, getByTitle } = render(<SearchPage />);

    await waitFor(() => expect(getByText("晴天")).toBeTruthy());
    const button = getByTitle("把已加载的 3 首加入队列，从第一首开始播放");
    fireEvent.click(button);

    expect(player.playQueue).toHaveBeenCalledTimes(1);
    expect(player.playQueue).toHaveBeenCalledWith(tracks, 0);
  });

  it("没有结果时不出现「播放全部」", async () => {
    api.searchMusic.mockImplementation(async () => []);
    const { queryByText, queryByTitle } = render(<SearchPage />);

    await waitFor(() => expect(queryByText("没有找到相关内容")).toBeTruthy());
    expect(queryByTitle(/播放全部/)).toBeNull();
  });

  it("歌单 / 歌手 / 专辑页签不出现「播放全部」", async () => {
    api.searchPlaylists.mockImplementation(async () => [
      { id: "pl1", platform: "qq", name: "华语精选", picUrl: "", playCount: 10 },
    ]);
    router.search = { q: "晴天", type: "playlist" };
    const { queryByTitle } = render(<SearchPage />);

    await waitFor(() => expect(api.searchPlaylists).toHaveBeenCalled());
    expect(queryByTitle(/播放全部/)).toBeNull();
  });
});
