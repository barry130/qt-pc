// @vitest-environment jsdom
import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PlaybackState, QueueChanged } from "@/types";
import { readResumeFlag, writeLiveFmSession, writeResumeFlag, writeResumeStash } from "@/lib/fm-resume-flag";
import { trackKey } from "@/lib/text";

const mocks = vi.hoisted(() => ({
  applySnapshot: vi.fn(), applyTick: vi.fn(), applyQueue: vi.fn(),
  onPlaybackStateChanged: vi.fn(), onPositionChanged: vi.fn(),
  onQueueChanged: vi.fn(), onAudioError: vi.fn(),
  restoreLastSession: vi.fn(), getPlaybackState: vi.fn(), getQueue: vi.fn(),
  getSetting: vi.fn(),
  playGeneration: vi.fn(() => 0), pauseGeneration: vi.fn(() => 0),
  start: vi.fn(), reconnect: vi.fn(), beginRestore: vi.fn(), finishRestore: vi.fn(), radioActive: false,
}));
vi.mock("@/services/ipc", () => mocks);
vi.mock("@/stores/player", () => ({
  usePlayerStore: (select: (state: typeof mocks) => unknown) => select(mocks),
  currentLiveRevision: () => 0,
  capturePlayActionGeneration: mocks.playGeneration,
  capturePauseGeneration: mocks.pauseGeneration,
}));
vi.mock("@/stores/radio", () => ({
  useRadioStore: { getState: () => ({ active: mocks.radioActive, loading: false, start: mocks.start }) },
  reconnectLiveFm: mocks.reconnect,
  beginFmRestore: mocks.beginRestore,
}));
vi.mock("@/lib/logger", () => ({ log: { warn: vi.fn(), error: vi.fn() } }));
import { usePlaybackEvents } from "@/hooks/usePlaybackEvents";

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

beforeEach(() => {
  vi.resetAllMocks();
  writeResumeFlag(false);
  mocks.radioActive = false;
  mocks.beginRestore.mockReturnValue(mocks.finishRestore);
  mocks.getSetting.mockResolvedValue(null);
  for (const subscribe of [mocks.onPlaybackStateChanged, mocks.onPositionChanged,
    mocks.onQueueChanged, mocks.onAudioError]) subscribe.mockResolvedValue(vi.fn());
});

describe("FM 冷启动与主窗口重连", () => {
  const empty = { status: "stopped", trackId: null, track: null, queueLen: 0 } as PlaybackState;
  const playing = { status: "playing", trackId: "fm", track: { id: "fm" }, positionMs: 84_000, queueLen: 6 } as PlaybackState;
  const stash = { queue: [{ id: "before-fm" }], index: 0 };
  beforeEach(() => {
    writeResumeStash(stash);
    writeResumeFlag(true);
    mocks.getSetting.mockResolvedValue("true");
    mocks.getQueue.mockResolvedValue({ tracks: [playing.track], index: 0, queueRevision: 7 });
  });

  it.each([null, "false", "invalid"])("启动自动播放为 %s 时，保留暂停的 FM 队列", async (setting) => {
    mocks.getSetting.mockResolvedValue(setting);
    const restored = { ...playing, status: "paused", restoredQueueRevision: 7 };
    mocks.getPlaybackState.mockResolvedValueOnce(empty).mockResolvedValue(restored);
    mocks.restoreLastSession.mockResolvedValue(restored);
    renderHook(() => usePlaybackEvents());
    await waitFor(() => expect(mocks.reconnect).toHaveBeenCalledWith(expect.any(Function), 7));
    expect(mocks.restoreLastSession).toHaveBeenCalledWith(false);
    expect(mocks.start).not.toHaveBeenCalled();
    expect(readResumeFlag()).toBe(true);
    expect(mocks.applySnapshot).toHaveBeenCalledWith(restored);
    await waitFor(() => expect(mocks.finishRestore).toHaveBeenCalled());
  });

  it("读取开关失败时也不自动开始 FM", async () => {
    mocks.getSetting.mockRejectedValue(new Error("unavailable"));
    const restored = { ...playing, status: "paused", restoredQueueRevision: 7 };
    mocks.getPlaybackState.mockResolvedValueOnce(empty).mockResolvedValue(restored);
    mocks.restoreLastSession.mockResolvedValue(restored);
    renderHook(() => usePlaybackEvents());
    await waitFor(() => expect(mocks.reconnect).toHaveBeenCalledWith(expect.any(Function), 7));
    expect(mocks.restoreLastSession).toHaveBeenCalledWith(false);
    expect(mocks.start).not.toHaveBeenCalled();
  });

  it.each(["playing", "paused", "loading", "buffering", "error", "stopped"] as const)(
    "原生已有曲目（%s）：只接回队列，不消耗续播标记或重开 FM", async (status) => {
      const live = { ...playing, status };
      mocks.getPlaybackState.mockResolvedValue(live);
      renderHook(() => usePlaybackEvents());
      await waitFor(() => expect(mocks.reconnect).toHaveBeenCalledOnce());
      expect(mocks.applySnapshot).toHaveBeenCalledWith(live);
      expect(mocks.applyQueue).toHaveBeenCalledOnce();
      expect(mocks.restoreLastSession).not.toHaveBeenCalled();
      expect(mocks.start).not.toHaveBeenCalled();
      expect(readResumeFlag()).toBe(true);
    },
  );

  it("开启自动播放时从原歌曲与进度续播 FM，再次挂载不重复播放", async () => {
    const restored = { ...playing, status: "loading", restoredQueueRevision: 7 };
    mocks.getPlaybackState.mockResolvedValueOnce(empty).mockResolvedValue(restored);
    mocks.restoreLastSession.mockResolvedValue(restored);
    mocks.reconnect.mockImplementation(() => { mocks.radioActive = true; });
    const first = renderHook(() => usePlaybackEvents());
    await waitFor(() => expect(mocks.reconnect).toHaveBeenCalledWith(expect.any(Function), 7));
    expect(mocks.restoreLastSession).toHaveBeenCalledWith(true);
    expect(mocks.applySnapshot).toHaveBeenCalledWith(restored);
    first.unmount();
    mocks.getPlaybackState.mockResolvedValue(playing);
    renderHook(() => usePlaybackEvents());
    await waitFor(() => expect(mocks.applyQueue).toHaveBeenCalledTimes(2));
    expect(mocks.restoreLastSession).toHaveBeenCalledOnce();
    expect(mocks.start).not.toHaveBeenCalled();
    expect(mocks.reconnect).toHaveBeenCalledOnce();
    expect(readResumeFlag()).toBe(true);
  });

  it("恢复期间用户另选了歌曲，不再用迟到的 FM 恢复覆盖它", async () => {
    const request = deferred<PlaybackState>();
    mocks.getPlaybackState.mockResolvedValue(empty);
    mocks.restoreLastSession.mockReturnValue(request.promise);
    renderHook(() => usePlaybackEvents());
    await waitFor(() => expect(mocks.restoreLastSession).toHaveBeenCalled());
    mocks.playGeneration.mockReturnValue(1);
    await act(async () => { request.resolve({ ...playing, status: "paused" }); });
    await waitFor(() => expect(mocks.finishRestore).toHaveBeenCalled());
    expect(mocks.applyQueue).not.toHaveBeenCalled();
    expect(mocks.start).not.toHaveBeenCalled();
    expect(readResumeFlag()).toBe(false);
  });

  it("冷启动恢复时已有媒体键播放事件，不覆盖实时状态且仍可接回 FM", async () => {
    const request = deferred<PlaybackState>();
    mocks.getPlaybackState.mockResolvedValue(empty);
    mocks.restoreLastSession.mockReturnValue(request.promise);
    renderHook(() => usePlaybackEvents());
    await waitFor(() => expect(mocks.restoreLastSession).toHaveBeenCalled());
    act(() => { mocks.onPlaybackStateChanged.mock.calls[0][0](playing); });
    await act(async () => request.resolve({ ...playing, status: "paused", restoredQueueRevision: 7 }));
    await waitFor(() => expect(mocks.reconnect).toHaveBeenCalledWith(expect.any(Function), 7));
    expect(mocks.applySnapshot.mock.calls).toEqual([[playing]]);
    expect(mocks.start).not.toHaveBeenCalled();
    expect(readResumeFlag()).toBe(true);
  });

  it("拿不到原生状态时不猜测冷启动", async () => {
    mocks.getPlaybackState.mockRejectedValue(new Error("unavailable"));
    renderHook(() => usePlaybackEvents());
    await waitFor(() => expect(mocks.applyQueue).toHaveBeenCalledOnce());
    expect(mocks.restoreLastSession).not.toHaveBeenCalled();
    expect(mocks.start).not.toHaveBeenCalled();
    expect(readResumeFlag()).toBe(true);
    await waitFor(() => expect(mocks.finishRestore).toHaveBeenCalled());
  });

  it("重连未完成时保持恢复状态，完成后清理且不重播队列", async () => {
    const reconnect = deferred<void>();
    mocks.getPlaybackState.mockResolvedValue(playing);
    mocks.reconnect.mockReturnValue(reconnect.promise);
    renderHook(() => usePlaybackEvents());
    await waitFor(() => expect(mocks.reconnect).toHaveBeenCalledOnce());
    expect(mocks.beginRestore).toHaveBeenCalledOnce();
    expect(mocks.finishRestore).not.toHaveBeenCalled();
    await act(async () => { reconnect.resolve(); });
    await waitFor(() => expect(mocks.finishRestore).toHaveBeenCalledOnce());
    expect(mocks.start).not.toHaveBeenCalled();
    expect(mocks.restoreLastSession).not.toHaveBeenCalled();
  });

  it("已有播放时不等待启动自动播放设置，直接同步会话", async () => {
    mocks.getSetting.mockReturnValue(new Promise(() => {}));
    mocks.getPlaybackState.mockResolvedValue(playing);
    renderHook(() => usePlaybackEvents());
    await waitFor(() => expect(mocks.reconnect).toHaveBeenCalledOnce());
    expect(mocks.getSetting).not.toHaveBeenCalled();
    expect(mocks.restoreLastSession).not.toHaveBeenCalled();
  });

  it("恢复已取消时，迟到的设置读取不会恢复队列或开始 FM", async () => {
    const setting = deferred<string>();
    mocks.getPlaybackState.mockResolvedValue(empty);
    mocks.getSetting.mockReturnValue(setting.promise);
    renderHook(() => usePlaybackEvents());
    await waitFor(() => expect(mocks.getSetting).toHaveBeenCalled());
    const controller = mocks.beginRestore.mock.calls[0][0] as AbortController;
    act(() => controller.abort());
    await act(async () => setting.resolve("true"));
    expect(mocks.restoreLastSession).not.toHaveBeenCalled();
    expect(mocks.start).not.toHaveBeenCalled();
    expect(mocks.reconnect).not.toHaveBeenCalled();
  });

  it.each(["用户切换播放", "原生队列切换"])("%s时取消未完成的恢复，播客状态继续同步", async (action) => {
    const reconnect = deferred<void>();
    const podcast = { ...playing, trackId: "podcast", track: { ...playing.track!, platform: "podcast", id: "podcast" } } as PlaybackState;
    if (action === "原生队列切换") {
      writeLiveFmSession({
        usedKeys: [trackKey(playing.track!)], queueRevision: 7, taste: "heart",
        exhausted: false, restorePlayMode: null, account: null,
      });
    }
    mocks.getPlaybackState.mockResolvedValue(playing);
    mocks.reconnect.mockReturnValue(reconnect.promise);
    renderHook(() => usePlaybackEvents());
    await waitFor(() => expect(mocks.reconnect).toHaveBeenCalledOnce());
    const controller = mocks.beginRestore.mock.calls[0][0] as AbortController;
    const current = mocks.reconnect.mock.calls[0][0] as () => boolean;
    if (action === "用户切换播放") mocks.playGeneration.mockReturnValue(1);
    act(() => {
      mocks.onPlaybackStateChanged.mock.calls[0][0](podcast);
      mocks.onQueueChanged.mock.calls[0][0]({ tracks: [podcast.track], index: 0, queueRevision: 8 });
    });
    expect(controller.signal.aborted).toBe(true);
    expect(current()).toBe(false);
    expect(readResumeFlag()).toBe(false);
    expect(mocks.applySnapshot).toHaveBeenLastCalledWith(podcast);
    expect(mocks.applyQueue).toHaveBeenLastCalledWith({ tracks: [podcast.track], index: 0, queueRevision: 8 });
    await act(async () => reconnect.resolve());
    expect(mocks.start).not.toHaveBeenCalled();
  });

  it("恢复途中卸载时解除恢复提示", async () => {
    const reconnect = deferred<void>();
    mocks.getPlaybackState.mockResolvedValue(playing);
    mocks.reconnect.mockReturnValue(reconnect.promise);
    const view = renderHook(() => usePlaybackEvents());
    await waitFor(() => expect(mocks.reconnect).toHaveBeenCalledOnce());
    view.unmount();
    expect(mocks.finishRestore).toHaveBeenCalled();
    await act(async () => { reconnect.resolve(); });
    expect(mocks.start).not.toHaveBeenCalled();
  });

  it("监听初始化失败也清理恢复状态", async () => {
    mocks.onPlaybackStateChanged.mockRejectedValueOnce(new Error("subscription failed"));
    renderHook(() => usePlaybackEvents());
    await waitFor(() => expect(mocks.finishRestore).toHaveBeenCalled());
    expect(mocks.start).not.toHaveBeenCalled();
    expect(mocks.reconnect).not.toHaveBeenCalled();
  });

  it.each([undefined, 0, -1, 1.5])("没有有效冷启动队列回执（%s）时不冒认当前队列", async revision => {
    mocks.getPlaybackState.mockResolvedValueOnce(empty).mockResolvedValue(playing);
    mocks.restoreLastSession.mockResolvedValue({ ...playing, restoredQueueRevision: revision });
    renderHook(() => usePlaybackEvents());
    await waitFor(() => expect(mocks.finishRestore).toHaveBeenCalled());
    expect(mocks.reconnect).not.toHaveBeenCalled();
    expect(mocks.start).not.toHaveBeenCalled();
  });

  it("暂停只阻止自动播放，不丢弃尚在恢复的 FM 模式", async () => {
    const setting = deferred<string>();
    mocks.getSetting.mockReturnValue(setting.promise);
    mocks.getPlaybackState.mockResolvedValue(empty);
    mocks.restoreLastSession.mockResolvedValue({ ...playing, status: "paused", restoredQueueRevision: 7 });
    renderHook(() => usePlaybackEvents());
    await waitFor(() => expect(mocks.getSetting).toHaveBeenCalled());
    mocks.pauseGeneration.mockReturnValue(1);
    await act(async () => setting.resolve("true"));
    await waitFor(() => expect(mocks.reconnect).toHaveBeenCalledWith(expect.any(Function), 7));
    expect(mocks.restoreLastSession).toHaveBeenCalledWith(false);
    expect(readResumeFlag()).toBe(true);
  });

  it("原生没有保存的队列时清除旧 FM 标记，不自动生成新推荐", async () => {
    mocks.getPlaybackState.mockResolvedValue(empty);
    mocks.restoreLastSession.mockResolvedValue(null);
    mocks.getQueue.mockResolvedValue({ tracks: [], index: null, queueRevision: 0 });
    renderHook(() => usePlaybackEvents());
    await waitFor(() => expect(mocks.finishRestore).toHaveBeenCalled());
    expect(readResumeFlag()).toBe(false);
    expect(mocks.reconnect).not.toHaveBeenCalled();
    expect(mocks.start).not.toHaveBeenCalled();
  });
});

describe("普通音乐启动自动播放", () => {
  it.each([
    [null, false], ["false", false], ["invalid", false], ["true", true],
  ])("设置为 %s 时以 autoPlay=%s 恢复", async (setting, expected) => {
    mocks.getSetting.mockResolvedValue(setting);
    const saved = { track: { id: "saved" }, status: "paused", positionMs: 32_000 } as PlaybackState;
    mocks.restoreLastSession.mockResolvedValue(saved);
    mocks.getQueue.mockResolvedValue({ tracks: [saved.track], index: 0 });
    renderHook(() => usePlaybackEvents());
    await waitFor(() => expect(mocks.restoreLastSession).toHaveBeenCalledWith(expected));
    expect(mocks.start).not.toHaveBeenCalled();
    expect(mocks.reconnect).not.toHaveBeenCalled();
  });

  it("读取设置期间用户暂停，迟到的启动流程不得自动播放", async () => {
    const setting = deferred<string>();
    mocks.getSetting.mockReturnValue(setting.promise);
    mocks.getQueue.mockResolvedValue({ tracks: [], index: null });
    mocks.getPlaybackState.mockResolvedValue({ status: "stopped", track: null });
    renderHook(() => usePlaybackEvents());
    await waitFor(() => expect(mocks.getSetting).toHaveBeenCalled());
    mocks.pauseGeneration.mockReturnValue(1);
    await act(async () => { setting.resolve("true"); });
    await waitFor(() => expect(mocks.restoreLastSession).toHaveBeenCalledWith(false));
  });
});

describe("附属播放窗口的实时同步", () => {
  it("打开时加载实时状态及完整队列，不调用启动会话恢复", async () => {
    const state = { trackId: "current", positionMs: 42000 } as PlaybackState;
    const queue: QueueChanged = { tracks: [], index: null };
    mocks.getPlaybackState.mockResolvedValue(state);
    mocks.getQueue.mockResolvedValue(queue);
    const { unmount } = renderHook(() => usePlaybackEvents({ restoreSession: false }));
    await waitFor(() => expect(mocks.applyQueue).toHaveBeenCalledWith(queue));
    expect(mocks.restoreLastSession).not.toHaveBeenCalled();
    expect(mocks.beginRestore).not.toHaveBeenCalled();
    expect(mocks.getSetting).not.toHaveBeenCalled();
    expect(mocks.applySnapshot).toHaveBeenCalledWith(state);
    unmount();
  });

  it("快照请求在途时收到切歌或换队列事件，迟到的旧快照不得覆盖它", async () => {
    const stateRequest = deferred<PlaybackState>();
    const queueRequest = deferred<QueueChanged>();
    mocks.getPlaybackState.mockReturnValue(stateRequest.promise);
    mocks.getQueue.mockReturnValue(queueRequest.promise);
    const { unmount } = renderHook(() => usePlaybackEvents({ restoreSession: false }));
    await waitFor(() => expect(mocks.getPlaybackState).toHaveBeenCalled());
    const liveState = { trackId: "new" } as PlaybackState;
    act(() => { mocks.onPlaybackStateChanged.mock.calls[0][0](liveState); });
    await act(async () => { stateRequest.resolve({ trackId: "old" } as PlaybackState); });
    await waitFor(() => expect(mocks.getQueue).toHaveBeenCalled());
    const liveQueue: QueueChanged = { tracks: [], index: 3 };
    act(() => { mocks.onQueueChanged.mock.calls[0][0](liveQueue); });
    await act(async () => { queueRequest.resolve({ tracks: [], index: 0 }); });
    expect(mocks.applySnapshot.mock.calls).toEqual([[liveState]]);
    expect(mocks.applyQueue.mock.calls).toEqual([[liveQueue]]);
    unmount();
  });

  it("监听注册未完成时卸载，迟到的监听也会注销且不触发状态读取", async () => {
    const registration = deferred<() => void>();
    const unlisten = vi.fn();
    const lateUnlisten = vi.fn();
    mocks.onPlaybackStateChanged.mockReturnValue(registration.promise);
    // 其余三个监听立刻完成，用来验证「迟到的那个」被注销、已注册的也被注销。
    mocks.onPositionChanged.mockResolvedValue(lateUnlisten);
    const { unmount } = renderHook(() => usePlaybackEvents({ restoreSession: false }));
    unmount();
    await act(async () => { registration.resolve(unlisten); });
    expect(unlisten).toHaveBeenCalledOnce();
    expect(lateUnlisten).toHaveBeenCalledOnce();
    expect(mocks.getPlaybackState).not.toHaveBeenCalled();
    expect(mocks.restoreLastSession).not.toHaveBeenCalled();
  });
});
