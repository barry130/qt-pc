// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
const mocks = vi.hoisted(() => ({
  getSetting: vi.fn(async (_key: string): Promise<string | null> => null),
  setSetting: vi.fn(async (_key: string, _value: string) => {}),
  seek: vi.fn(async () => {}),
}));
vi.mock("@/services/ipc", () => mocks);
import { ListeningBookmarks } from "@/components/podcast/ListeningBookmarks";
import { usePlayerStore } from "@/stores/player";
const url = "https://audio.test/episode.mp3";
const target = { generation: 12, platform: "podcast", id: url };
beforeEach(() => {
  vi.clearAllMocks();
  mocks.getSetting.mockResolvedValue(null);
  usePlayerStore.setState(usePlayerStore.getInitialState());
  const state = usePlayerStore.getState().state!;
  usePlayerStore.getState().applySnapshot({ ...state, status: "paused", positionMs: 95_600, durationMs: 100_000,
    track: { id: url, platform: "podcast", title: "Episode", singer: "", album: "", picUrl: "", duration: 100 },
    trackId: url, playTarget: target });
});
afterEach(cleanup);
async function open() {
  fireEvent.click(screen.getByRole("button", { name: "书签与回听" }));
  await waitFor(() => expect((screen.getByRole("button", { name: "记下此刻" }) as HTMLButtonElement).disabled).toBe(false));
}
it("回听指令携带原生播放目标，前进不会越过结尾，添加书签使用内容时间", async () => {
  render(<ListeningBookmarks audioUrl={url} />);
  await open();
  fireEvent.click(screen.getByRole("button", { name: "后退 15 秒" }));
  await waitFor(() => expect(mocks.seek).toHaveBeenCalledWith(80_600, target));
  fireEvent.click(screen.getByRole("button", { name: "前进 30 秒" }));
  await waitFor(() => expect(mocks.seek).toHaveBeenCalledWith(99_999, target));
  fireEvent.change(screen.getByLabelText("书签备注"), { target: { value: "重点" } });
  fireEvent.click(screen.getByRole("button", { name: "记下此刻" }));
  await waitFor(() => expect(mocks.setSetting).toHaveBeenCalled());
  expect(JSON.parse(mocks.setSetting.mock.calls[0][1])).toEqual([{ positionMs: 95_000, label: "重点" }]);
});
it("不可定位的投屏仍可记录书签，换到其他节目后旧面板不能发定位", async () => {
  const state = usePlayerStore.getState().state!;
  usePlayerStore.setState({ state: { ...state, cast: { sessionId: 1, generation: 12, deviceId: "tv", deviceName: "TV",
    capabilities: { seek: false, volume: true, pause: true } } } });
  render(<ListeningBookmarks audioUrl={url} />);
  await open();
  const rewind = screen.getByRole("button", { name: "后退 15 秒" }) as HTMLButtonElement;
  expect(rewind.disabled).toBe(true);
  expect(screen.getByText("当前播放暂不支持定位，仍可记录书签。")).toBeTruthy();
  await act(async () => {
    usePlayerStore.setState({ state: { ...state, track: { ...state.track!, id: "another" }, playTarget: { ...target, id: "another", generation: 13 } } });
  });
  fireEvent.click(rewind);
  expect(mocks.seek).not.toHaveBeenCalled();
  expect((screen.getByRole("button", { name: "记下此刻" }) as HTMLButtonElement).disabled).toBe(true);
});
