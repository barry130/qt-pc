// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RecognitionProgress } from "@/services/songRecognition";
type PlaybackSnapshot = { state: { trackId: string; sourceId: string; status: string } | null };
type BroadcastSnapshot = { status: { stationId: string | null; lineName: string | null; state: string } };
const mocks = vi.hoisted(() => ({
  start: vi.fn(), cancel: vi.fn(), navigate: vi.fn(), progress: vi.fn(), unsubscribe: vi.fn(),
  player: { state: null } as PlaybackSnapshot,
  broadcast: { status: { stationId: null, lineName: null, state: "idle" } } as BroadcastSnapshot,
  playerListeners: new Set<(next: PlaybackSnapshot, previous: PlaybackSnapshot) => void>(),
  broadcastListeners: new Set<(next: BroadcastSnapshot, previous: BroadcastSnapshot) => void>(),
}));
vi.mock("@/services/songRecognition", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/services/songRecognition")>(),
  recognizeSong: mocks.start,
  cancelRecognition: mocks.cancel,
  onRecognitionProgress: mocks.progress,
}));
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => mocks.navigate }));
vi.mock("@/stores/player", () => ({
  usePlayerStore: {
    getState: () => mocks.player,
    subscribe: (listener: (next: PlaybackSnapshot, previous: PlaybackSnapshot) => void) => {
      mocks.playerListeners.add(listener);
      return () => mocks.playerListeners.delete(listener);
    },
  },
}));
vi.mock("@/stores/broadcast", () => ({
  useBroadcastStore: {
    getState: () => mocks.broadcast,
    subscribe: (listener: (next: BroadcastSnapshot, previous: BroadcastSnapshot) => void) => {
      mocks.broadcastListeners.add(listener);
      return () => mocks.broadcastListeners.delete(listener);
    },
  },
}));
import { SongRecognitionButton } from "@/components/player/SongRecognitionButton";
import { SongRecognitionPage } from "@/components/discovery/SongRecognitionPage";
import { PlaybackAudioUnavailableError } from "@/services/songRecognition";
const song = { title: "测试歌曲", artist: "测试歌手", album: "专辑", coverUrl: "", url: "", isrc: "", offsetSeconds: 8 };
function start() { fireEvent.click(screen.getByRole("button", { name: "开始识别" })); }
function updatePlayer(state: PlaybackSnapshot["state"]) {
  const previous = mocks.player;
  mocks.player = { state };
  act(() => { for (const notify of mocks.playerListeners) notify(mocks.player, previous); });
}
function updateBroadcast(status: BroadcastSnapshot["status"]) {
  const previous = mocks.broadcast;
  mocks.broadcast = { status };
  act(() => { for (const notify of mocks.broadcastListeners) notify(mocks.broadcast, previous); });
}
afterEach(() => { cleanup(); vi.useRealTimers(); });
beforeEach(() => {
  vi.resetAllMocks();
  mocks.player = { state: null };
  mocks.broadcast = { status: { stationId: null, lineName: null, state: "idle" } };
  mocks.start.mockReturnValue(new Promise(() => {}));
  mocks.cancel.mockResolvedValue(undefined);
  mocks.navigate.mockResolvedValue(undefined);
  mocks.progress.mockResolvedValue(mocks.unsubscribe);
});
describe("听歌识曲完整交互", () => {
  it("标题栏入口只导航到独立页，不启动采音或打开弹窗", () => {
    render(<SongRecognitionButton />);
    fireEvent.click(screen.getByRole("button", { name: "听歌识曲" }));
    expect(mocks.navigate).toHaveBeenCalledWith({ to: "/recognition" });
    expect(mocks.start).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog")).toBeNull();
  });
  it("打开不自动采音，明确开始后将匹配结果接入歌曲搜索", async () => {
    mocks.start.mockResolvedValue(song);
    render(<SongRecognitionPage />);
    expect(mocks.start).not.toHaveBeenCalled(); start();
    expect(mocks.start).toHaveBeenCalledWith(expect.any(String), "mic");
    expect(await screen.findByText("测试歌曲")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "搜索这首歌" }));
    expect(mocks.navigate).toHaveBeenCalledWith({ to: "/search", search: { q: "测试歌曲 测试歌手", type: "song" } });
    expect(screen.queryByRole("dialog")).toBeNull();
  });
  it("歌曲播放时自动使用当前播放，页面不再显示来源切换", () => {
    mocks.player = { state: { trackId: "track", sourceId: "source", status: "playing" } };
    render(<SongRecognitionPage />);
    expect(screen.queryByRole("radiogroup")).toBeNull();
    start();
    expect(mocks.start).toHaveBeenCalledWith(expect.any(String), "playback");
    expect(screen.getByText("正在识别当前播放的歌曲或广播，请保持播放")).toBeTruthy();
  });
  it("音乐已暂停而广播正在播放时仍自动识别广播", () => {
    mocks.player = { state: { trackId: "track", sourceId: "source", status: "paused" } };
    mocks.broadcast = { status: { stationId: "station", lineName: "主线路", state: "playing" } };
    render(<SongRecognitionPage />); start();
    expect(mocks.start).toHaveBeenCalledWith(expect.any(String), "playback");
  });
  it("只有暂停中的音乐时自动使用麦克风", () => {
    mocks.player = { state: { trackId: "track", sourceId: "source", status: "paused" } };
    render(<SongRecognitionPage />); start();
    expect(mocks.start).toHaveBeenCalledWith(expect.any(String), "mic");
    expect(screen.getByText("正在通过麦克风聆听周围的音乐，请靠近声源")).toBeTruthy();
  });
  it("显示匹配与继续聆听状态，忽略旧会话或取消后的进度", async () => {
    render(<SongRecognitionPage />); start();
    const notify = mocks.progress.mock.calls[0][0] as (progress: RecognitionProgress) => void;
    const requestId = mocks.start.mock.calls[0][0];
    act(() => { notify({ requestId: "old-session", phase: "matching" }); });
    expect(screen.getByText("正在聆听音乐…")).toBeTruthy();
    act(() => { notify({ requestId, phase: "matching" }); });
    expect(screen.getByText("正在匹配歌曲…")).toBeTruthy();
    act(() => { notify({ requestId, phase: "retrying" }); });
    expect(screen.getByText("暂未匹配到，继续聆听下一段…")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "取消识别" }));
    act(() => { notify({ requestId, phase: "matching" }); });
    expect(screen.getByRole("button", { name: "开始识别" })).toBeTruthy();
    await act(async () => {});
  });
  it("卸载时清理识曲进度订阅", async () => {
    const view = render(<SongRecognitionPage />);
    await act(async () => {});
    view.unmount();
    expect(mocks.unsubscribe).toHaveBeenCalledTimes(1);
  });
  it("采集不到播放声音时只回退一次麦克风，并更新聆听提示", async () => {
    mocks.broadcast = { status: { stationId: "station", lineName: "主线路", state: "playing" } };
    let resolveMicrophone!: (value: typeof song) => void;
    mocks.start.mockRejectedValueOnce(new PlaybackAudioUnavailableError("没有采集到播放声音"))
      .mockImplementationOnce(() => new Promise(resolve => { resolveMicrophone = resolve; }));
    render(<SongRecognitionPage />); start();
    await waitFor(() => expect(mocks.start).toHaveBeenCalledTimes(2));
    const playbackId = mocks.start.mock.calls[0][0];
    const microphoneId = mocks.start.mock.calls[1][0];
    expect(microphoneId).not.toBe(playbackId);
    expect(mocks.start).toHaveBeenNthCalledWith(1, playbackId, "playback");
    expect(mocks.start).toHaveBeenNthCalledWith(2, microphoneId, "mic");
    expect(screen.getByText("正在通过麦克风聆听周围的音乐，请靠近声源")).toBeTruthy();
    updateBroadcast({ stationId: null, lineName: null, state: "idle" });
    expect(mocks.cancel).not.toHaveBeenCalled();
    await act(async () => { resolveMicrophone(song); });
    expect(screen.getByText("测试歌曲")).toBeTruthy();
    expect(mocks.start).toHaveBeenCalledTimes(2);
  });
  it("取消自动回退中的麦克风使用新会话标识并丢弃迟到结果", async () => {
    mocks.player = { state: { trackId: "track", sourceId: "source", status: "playing" } };
    let resolveMicrophone!: (value: typeof song) => void;
    mocks.start.mockRejectedValueOnce(new PlaybackAudioUnavailableError("没有采集到播放声音"))
      .mockImplementationOnce(() => new Promise(resolve => { resolveMicrophone = resolve; }));
    render(<SongRecognitionPage />); start();
    await waitFor(() => expect(mocks.start).toHaveBeenCalledTimes(2));
    fireEvent.click(screen.getByRole("button", { name: "取消识别" }));
    expect(mocks.cancel).toHaveBeenCalledExactlyOnceWith(mocks.start.mock.calls[1][0]);
    await act(async () => { resolveMicrophone(song); });
    expect(screen.queryByText("测试歌曲")).toBeNull();
    expect(screen.getByRole("button", { name: "开始识别" })).toBeTruthy();
  });
  it("旧请求取消后迟到的采集失败不能启动麦克风或覆盖新结果", async () => {
    mocks.player = { state: { trackId: "track", sourceId: "source", status: "playing" } };
    let rejectPlayback!: (reason: Error) => void;
    mocks.start.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectPlayback = reject; }))
      .mockResolvedValueOnce(song);
    render(<SongRecognitionPage />); start();
    fireEvent.click(screen.getByRole("button", { name: "取消识别" }));
    start();
    expect(await screen.findByText("测试歌曲")).toBeTruthy();
    await act(async () => { rejectPlayback(new PlaybackAudioUnavailableError("没有采集到播放声音")); });
    expect(mocks.start).toHaveBeenCalledTimes(2);
    expect(mocks.start.mock.calls.every((call) => call[1] === "playback")).toBe(true);
    expect(screen.getByText("测试歌曲")).toBeTruthy();
  });
  it("自动回退不会重置55秒总超时，超时后取消当前采音", async () => {
    vi.useFakeTimers();
    mocks.player = { state: { trackId: "track", sourceId: "source", status: "playing" } };
    let rejectPlayback!: (reason: Error) => void;
    mocks.start.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectPlayback = reject; }));
    render(<SongRecognitionPage />); start();
    await act(async () => { await vi.advanceTimersByTimeAsync(20000); });
    await act(async () => { rejectPlayback(new PlaybackAudioUnavailableError("未采集到完整播放音频")); });
    expect(mocks.start).toHaveBeenCalledTimes(2);
    await act(async () => { await vi.advanceTimersByTimeAsync(35000); });
    expect(mocks.cancel).toHaveBeenCalledWith(mocks.start.mock.calls[1][0]);
    expect(screen.getByRole("alert").textContent).toContain("识别超时");
  });
  it("取消采音会话后忽略迟到结果，页面可以重新开始", async () => {
    let resolve!: (value: typeof song) => void;
    mocks.start.mockImplementation(() => new Promise(complete => { resolve = complete; }));
    render(<SongRecognitionPage />); start();
    const requestId = mocks.start.mock.calls[0][0];
    fireEvent.click(screen.getByRole("button", { name: "取消识别" }));
    expect(mocks.cancel).toHaveBeenCalledWith(requestId);
    await act(async () => { resolve(song); });
    expect(screen.queryByText("测试歌曲")).toBeNull();
    expect(screen.getByRole("button", { name: "开始识别" })).toBeTruthy();
  });
  it("离开页面取消采音，开始按钮防重复提交", () => {
    mocks.start.mockReturnValue(new Promise(() => {}));
    const view = render(<SongRecognitionPage />); start();
    expect(screen.queryByRole("button", { name: "开始识别" })).toBeNull();
    view.unmount();
    expect(mocks.cancel).toHaveBeenCalledTimes(1);
  });
  it("当前播放换曲立即取消识曲，迟到匹配不显示为新曲结果", async () => {
    mocks.player = { state: { trackId: "previous", sourceId: "source", status: "playing" } };
    let resolve!: (value: typeof song) => void;
    mocks.start.mockImplementation(() => new Promise(complete => { resolve = complete; }));
    render(<SongRecognitionPage />);
    start();
    const requestId = mocks.start.mock.calls[0][0];
    updatePlayer({ trackId: "next", sourceId: "source", status: "playing" });
    expect(mocks.cancel).toHaveBeenCalledWith(requestId);
    await act(async () => { resolve(song); });
    expect(screen.queryByText("测试歌曲")).toBeNull();
    expect(screen.getByRole("button", { name: "开始识别" })).toBeTruthy();
  });
  it("歌曲暂停或切换为广播时取消旧采音", () => {
    mocks.player = { state: { trackId: "track", sourceId: "source", status: "playing" } };
    render(<SongRecognitionPage />); start();
    updatePlayer({ trackId: "track", sourceId: "source", status: "paused" });
    expect(mocks.cancel).toHaveBeenCalledWith(mocks.start.mock.calls[0][0]);
    updatePlayer({ trackId: "track", sourceId: "source", status: "playing" });
    start();
    updateBroadcast({ stationId: "station", lineName: "主线路", state: "playing" });
    expect(mocks.cancel).toHaveBeenCalledWith(mocks.start.mock.calls[1][0]);
  });
  it("广播切回歌曲时取消广播识曲", () => {
    mocks.broadcast = { status: { stationId: "station", lineName: "主线路", state: "playing" } };
    render(<SongRecognitionPage />); start();
    updatePlayer({ trackId: "track", sourceId: "source", status: "playing" });
    expect(mocks.cancel).toHaveBeenCalledWith(mocks.start.mock.calls[0][0]);
  });
  it.each([
    { stationId: "next-station", lineName: "主线路", state: "playing" },
    { stationId: "station", lineName: "备用线路", state: "playing" },
    { stationId: "station", lineName: "主线路", state: "paused" },
    { stationId: null, lineName: null, state: "idle" },
  ])("广播切换或停止时取消当前播放识曲：$state / $stationId / $lineName", async status => {
    mocks.broadcast = { status: { stationId: "station", lineName: "主线路", state: "playing" } };
    let resolve!: (value: typeof song) => void;
    mocks.start.mockImplementation(() => new Promise(complete => { resolve = complete; }));
    render(<SongRecognitionPage />);
    start();
    const requestId = mocks.start.mock.calls[0][0];
    updateBroadcast(status);
    expect(mocks.cancel).toHaveBeenCalledWith(requestId);
    await act(async () => { resolve(song); });
    expect(screen.queryByText("测试歌曲")).toBeNull();
    expect(screen.getByRole("button", { name: "开始识别" })).toBeTruthy();
  });
  it("麦克风识曲不受广播停止影响", async () => {
    let resolve!: (value: typeof song) => void;
    mocks.start.mockImplementation(() => new Promise(complete => { resolve = complete; }));
    render(<SongRecognitionPage />);
    start();
    act(() => {
      for (const notify of mocks.broadcastListeners) {
        notify({ status: { stationId: null, lineName: null, state: "idle" } },
          { status: { stationId: "station", lineName: "主线路", state: "playing" } });
      }
    });
    expect(mocks.cancel).not.toHaveBeenCalled();
    await act(async () => { resolve(song); });
    expect(screen.getByText("测试歌曲")).toBeTruthy();
  });
  it("无匹配与网络失败分别显示，可重新识别", async () => {
    mocks.player = { state: { trackId: "track", sourceId: "source", status: "playing" } };
    mocks.start.mockResolvedValueOnce(null).mockRejectedValueOnce("识曲连接失败");
    render(<SongRecognitionPage />); start();
    expect(await screen.findByText("暂未找到匹配歌曲")).toBeTruthy();
    expect(mocks.start).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "重新识别" }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("识曲连接失败"));
    expect(mocks.start).toHaveBeenCalledTimes(2);
    expect(mocks.start.mock.calls.every((call) => call[1] === "playback")).toBe(true);
  });
});
