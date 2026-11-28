// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { Track } from "@/types";
const mocks = vi.hoisted(() => ({
  likeSessionEpoch: vi.fn(async () => 1), listMyPlaylists: vi.fn(async () => []),
  createPlaylist: vi.fn(async () => "new"), getPlaylistTracks: vi.fn(async () => [] as Track[]),
  addTracksToPlaylist: vi.fn(async (_id: string, _tracks: Track[], _epoch: number) => 1),
  removeTracksFromPlaylist: vi.fn(), LOCAL_PLATFORM: "local",
}));
vi.mock("@/services/ipc", () => mocks);
import { SaveQueueDialog } from "@/components/player/SaveQueueDialog";
const song: Track = { id: "a", title: "Unique", singer: "Singer", album: "", picUrl: "", platform: "wy", duration: 50 };
beforeEach(() => {
  vi.clearAllMocks();
  mocks.likeSessionEpoch.mockResolvedValue(1);
  mocks.getPlaylistTracks.mockResolvedValue([]);
});
afterEach(cleanup);
it("新建后保存真实曲目，成功才关闭，重复点击不会创建多份", async () => {
  const close = vi.fn();
  mocks.addTracksToPlaylist.mockImplementation(async () => { mocks.getPlaylistTracks.mockResolvedValue([song]); return 1; });
  render(<SaveQueueDialog tracks={[song]} onClose={close} />);
  await waitFor(() => expect((screen.getByLabelText("歌单名称") as HTMLInputElement).disabled).toBe(false));
  fireEvent.change(screen.getByLabelText("歌单名称"), { target: { value: "晚间" } });
  fireEvent.click(screen.getByRole("button", { name: "保存" }));
  await waitFor(() => expect(close).toHaveBeenCalledOnce());
  expect(mocks.createPlaylist).toHaveBeenCalledExactlyOnceWith("晚间", 1);
  expect(mocks.addTracksToPlaylist).toHaveBeenCalledWith("new", [song], 1);
});
it("对话框打开后切换账号会阻止新建与写入", async () => {
  render(<SaveQueueDialog tracks={[song]} onClose={vi.fn()} />);
  await waitFor(() => expect((screen.getByLabelText("歌单名称") as HTMLInputElement).disabled).toBe(false));
  fireEvent.change(screen.getByLabelText("歌单名称"), { target: { value: "晚间" } });
  mocks.likeSessionEpoch.mockResolvedValue(2);
  fireEvent.click(screen.getByRole("button", { name: "保存" }));
  expect((await screen.findByRole("alert")).textContent).toContain("账号已变化");
  expect(mocks.createPlaylist).not.toHaveBeenCalled();
  expect(mocks.addTracksToPlaylist).not.toHaveBeenCalled();
});
it("新建成功但写入失败时保留面板，重试复用新歌单", async () => {
  const close = vi.fn();
  mocks.addTracksToPlaylist.mockRejectedValueOnce(new Error("写入失败")).mockImplementation(async () => {
    mocks.getPlaylistTracks.mockResolvedValue([song]); return 1;
  });
  render(<SaveQueueDialog tracks={[song]} onClose={close} />);
  await waitFor(() => expect((screen.getByLabelText("歌单名称") as HTMLInputElement).disabled).toBe(false));
  fireEvent.change(screen.getByLabelText("歌单名称"), { target: { value: "晚间" } });
  fireEvent.click(screen.getByRole("button", { name: "保存" }));
  expect((await screen.findByRole("alert")).textContent).toContain("写入失败");
  expect(close).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "保存" }));
  await waitFor(() => expect(close).toHaveBeenCalledOnce());
  expect(mocks.createPlaylist).toHaveBeenCalledTimes(1);
});
