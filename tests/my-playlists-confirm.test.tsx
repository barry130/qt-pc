// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { MyPlaylistSummary } from "@/types";

const mocks = vi.hoisted(() => ({
  navigate: vi.fn(),
  listMyPlaylists: vi.fn(),
  unfavoritePlaylist: vi.fn(async () => undefined),
  deletePlaylist: vi.fn(async () => undefined),
  getPlaylistCover: vi.fn(async () => null),
}));

vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => mocks.navigate,
}));
vi.mock("@/services/ipc", () => ({
  LOCAL_PLATFORM: "local",
  listMyPlaylists: mocks.listMyPlaylists,
  unfavoritePlaylist: mocks.unfavoritePlaylist,
  deletePlaylist: mocks.deletePlaylist,
  getPlaylistCover: mocks.getPlaylistCover,
  createPlaylist: vi.fn(async () => undefined),
  renamePlaylist: vi.fn(async () => undefined),
  pickImage: vi.fn(async () => null),
  setPlaylistCover: vi.fn(),
  pullLikes: vi.fn(async () => undefined),
}));
vi.mock("@/stores/auth", () => ({
  useAuthStore: (selector: (state: { session: null }) => unknown) => selector({ session: null }),
  pullLikes: vi.fn(async () => undefined),
}));
vi.mock("@/stores/favorites", () => ({
  useFavoritesStore: (selector: (state: { bump: () => void }) => unknown) =>
    selector({ bump: vi.fn() }),
}));
vi.mock("@/stores/sourceRegistry", () => ({
  useSourceLabelFn: () => (platform: string) => platform,
}));
vi.mock("@/components/layout/keepAliveActive", () => ({
  useKeepAliveActive: () => true,
}));

const ONLINE: MyPlaylistSummary = {
  id: "pl-online",
  pid: "pl-online",
  name: "Ror-Je喜欢的音乐",
  platform: "wyy",
  picUrl: "",
  trackCount: 0,
  createdAt: 1,
  updatedAt: 1,
  isLocal: false,
};

describe("我的歌单 · 在线歌单取消收藏", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.listMyPlaylists.mockResolvedValue([ONLINE]);
  });

  afterEach(() => {
    cleanup();
  });

  it("第一次点击红心只弹确认，取消与确认分别不调/调用 unfavoritePlaylist", async () => {
    const { MyPlaylistsPage } = await import("@/components/mine/MyPlaylistsPage");
    render(<MyPlaylistsPage />);
    await waitFor(() => expect(screen.getByText("Ror-Je喜欢的音乐")).toBeTruthy());

    fireEvent.click(screen.getByLabelText("取消收藏"));
    const firstDialog = await screen.findByRole("dialog");
    expect(within(firstDialog).getByText("确认取消收藏歌单「Ror-Je喜欢的音乐」？")).toBeTruthy();
    expect(mocks.unfavoritePlaylist).not.toHaveBeenCalled();

    fireEvent.click(within(firstDialog).getByRole("button", { name: "取消" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(mocks.unfavoritePlaylist).not.toHaveBeenCalled();

    fireEvent.click(screen.getByLabelText("取消收藏"));
    const secondDialog = await screen.findByRole("dialog");
    fireEvent.click(within(secondDialog).getByRole("button", { name: "取消收藏" }));
    await waitFor(() =>
      expect(mocks.unfavoritePlaylist).toHaveBeenCalledWith("wyy", "pl-online", "Ror-Je喜欢的音乐", ""),
    );
  });
});
