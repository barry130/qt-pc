import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LiveStatus, LiveWindow } from "@/services/liveSubtitles";

const boundary = vi.hoisted(() => ({
  start: vi.fn(), stop: vi.fn(), emitTo: vi.fn(async () => {}),
  listeners: new Map<string, () => void>(),
}));
vi.mock("@/services/liveSubtitles", () => ({ liveStart: boundary.start, liveStop: boundary.stop }));
vi.mock("@tauri-apps/api/event", () => ({
  emitTo: boundary.emitTo,
  listen: vi.fn(async (name: string, listener: () => void) => {
    boundary.listeners.set(name, listener);
    return () => boundary.listeners.delete(name);
  }),
}));
import { startBroadcastCaptions } from "@/hooks/useBroadcastCaptions";
import { useBroadcastStore as broadcast } from "@/stores/broadcast";
import { useLiveCaptionStore as captions } from "@/stores/liveSubtitles";
import { BROADCAST_CAPTION_REQUEST, BROADCAST_CAPTION_UPDATE } from "@/lib/broadcast-caption-sync";

const status = (sessionId: number): LiveStatus => ({ active: true, sessionId, language: "", windowMs: 6000, windowsDone: 0, windowsFailed: 0, lastComputeMs: null });
const window = (sessionId: number, text: string): LiveWindow => ({
  sessionId, windowIndex: 0, startMs: 0, endMs: 6000, audioMs: 6000, computeMs: 50, droppedMs: 0,
  cues: [{ startMs: 0, endMs: 6000, text }],
});
const flush = async (): Promise<void> => { for (let index = 0; index < 12; index++) await Promise.resolve(); };
function setStation(stationId: string | null, state: "playing" | "paused" | "idle" | "buffering" = "playing"): void {
  broadcast.setState({ status: { stationId, stationName: stationId, state, lineName: "主线", error: null } });
}
let dispose: (() => void) | undefined;
beforeEach(() => {
  vi.clearAllMocks();
  boundary.listeners.clear();
  captions.setState(captions.getInitialState(), true);
  setStation(null, "idle");
  let serial = 100;
  boundary.start.mockImplementation(async () => status(++serial));
  boundary.stop.mockResolvedValue({ active: false, sessionId: null });
});
afterEach(async () => { dispose?.(); dispose = undefined; await captions.getState().stop(); });

describe("广播实时字幕与桌面同步", () => {
  it("切台与暂停自动重建字幕会话，丢弃旧结果，停止后恢复歌词", async () => {
    dispose = startBroadcastCaptions();
    setStation("新闻台"); await flush();
    await captions.getState().start();
    const first = captions.getState().session!.sessionId!;
    captions.getState().window(window(first, "新闻内容"));
    expect(boundary.emitTo).toHaveBeenLastCalledWith("lyrics", BROADCAST_CAPTION_UPDATE, expect.objectContaining({ stationId: "新闻台", text: "新闻内容" }));
    setStation("新闻台", "paused"); await flush();
    expect(boundary.stop).toHaveBeenCalledWith(first);
    captions.getState().window(window(first, "迟到新闻"));
    expect(captions.getState().latestText).toBe("");
    expect(captions.getState().broadcastEnabled).toBe(true);
    setStation("新闻台"); await flush();
    const second = captions.getState().session!.sessionId!;
    expect(second).not.toBe(first);
    setStation("音乐台", "buffering"); await flush();
    captions.getState().window(window(second, "旧台声音"));
    expect(captions.getState().latestText).toBe("");
    setStation("音乐台"); await flush();
    captions.getState().window(window(captions.getState().session!.sessionId!, "新台声音"));
    boundary.listeners.get(BROADCAST_CAPTION_REQUEST)?.();
    expect(boundary.emitTo).toHaveBeenLastCalledWith("lyrics", BROADCAST_CAPTION_UPDATE, expect.objectContaining({ stationId: "音乐台", text: "新台声音" }));
    setStation(null, "idle"); await flush();
    expect(captions.getState().session).toBeNull();
    expect(captions.getState().broadcastEnabled).toBe(false);
    expect(boundary.emitTo).toHaveBeenLastCalledWith("lyrics", BROADCAST_CAPTION_UPDATE, expect.objectContaining({ state: "idle", stationId: null }));
  });

  it("启动中的切台和停止不会让迟到会话重新占用音频", async () => {
    dispose = startBroadcastCaptions();
    setStation("新闻台"); await flush();
    let resolveStart!: (value: LiveStatus) => void;
    boundary.start.mockImplementationOnce(() => new Promise(resolve => { resolveStart = resolve; }));
    const starting = captions.getState().start();
    setStation("音乐台", "buffering");
    setStation(null, "idle"); await flush();
    resolveStart(status(501)); await starting;
    expect(boundary.stop).toHaveBeenCalledWith(501);
    expect(captions.getState().session).toBeNull();
    expect(captions.getState().broadcastEnabled).toBe(false);
  });

  it("关闭字幕后继续播放不会擅自重新开启", async () => {
    dispose = startBroadcastCaptions();
    setStation("新闻台"); await flush();
    await captions.getState().start();
    await captions.getState().stop();
    setStation("新闻台", "paused"); await flush();
    setStation("新闻台"); await flush();
    expect(boundary.start).toHaveBeenCalledTimes(1);
    expect(captions.getState().session).toBeNull();
  });
});
