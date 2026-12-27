// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, renderHook, screen } from "@testing-library/react";
import type { PlaybackState, Track } from "@/types";

const native = vi.hoisted(() => ({
  styleAnalysisStart: vi.fn(async () => 1),
  styleAnalysisStop: vi.fn(async () => {}),
  styleAnalysisStopManual: vi.fn(async () => {}),
  styleAnalysisStartCached: undefined as undefined | ReturnType<typeof vi.fn>,
  styleAnalysisAnalyzeOffline: undefined as undefined | ReturnType<typeof vi.fn>,
  styleModelVerify: undefined as undefined | ReturnType<typeof vi.fn>,
  styleModelUnload: vi.fn(async () => {}),
  styleModelCancel: vi.fn(async () => {}),
  getSetting: vi.fn(async () => null as string | null),
  setSetting: vi.fn(async () => {}),
  resolveLocalFile: vi.fn(async () => null as { path: string; kind: string } | null),
  onStyleAnalysisResult: vi.fn(async (_callback: (payload: unknown) => void) => () => {}),
  onStyleAnalysisError: vi.fn(async (_callback: (payload: unknown) => void) => () => {}),
  styleResultListeners: [] as Array<(payload: unknown) => void>,
  styleErrorListeners: [] as Array<(payload: unknown) => void>,
  styleModelStatus: vi.fn(async () => ({
    installed: false, runtimeReady: false, downloading: false, progressBytes: 0,
    totalBytes: 0, modelDir: "", modelId: "discogs-effnet", modelVersion: "discogs-test-v1", error: null,
  })),
  styleModelInstall: vi.fn(async () => ({
    installed: true, runtimeReady: true, downloading: false, progressBytes: 18_027_718,
    totalBytes: 18_027_718, modelDir: "", modelId: "discogs-effnet", modelVersion: "discogs-test-v1", error: null,
  })),
  onStyleModelProgress: vi.fn(async (_callback: (status: unknown) => void) => () => {}),
  modelProgressListeners: [] as Array<(status: unknown) => void>,
  recommendSetPlayContext: vi.fn(async () => {}),
  styleSave: vi.fn(async (_row: unknown) => {}),
  recommendCacheTrackFeature: vi.fn(async (_request: unknown) => {}),
}));
vi.mock("@/services/ipc", () => native);
vi.mock("@/stores/radio", async () => {
  const { create } = await import("zustand");
  return { useRadioStore: create(() => ({ active: false, serverRecommendationId: null })) };
});
vi.mock("@/lib/server-recommend", () => ({
  flushRecommendQueue: vi.fn(async () => 0),
  currentRecommendAccountId: vi.fn(() => "anonymous"),
  getActivePlayAttribution: () => ({ playSource: "other", recommendationId: null }),
  resetRecommendUploadBackoff: vi.fn(),
  subscribeActivePlayAttribution: () => () => {},
}));
vi.mock("@/lib/logger", () => ({ log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
const sourceScriptsMock = vi.hoisted(() => ({
  resolvePlayUrlDetailed: vi.fn(async () => ({
    url: "https://example.invalid/low.mp3",
    stalled: false,
    referer: "https://example.invalid/",
    size: 1024,
    actualQuality: "128k",
  })),
}));
vi.mock("@/source-scripts", () => sourceScriptsMock);
vi.mock("@/lib/preferred-source", () => ({
  preferredSource: vi.fn(async () => null),
}));
vi.mock("@/lib/source-policy", () => ({
  waitSourcePolicy: vi.fn(async () => {}),
  sourceEnabled: vi.fn(() => true),
}));
vi.mock("@/lib/quality-fallback", () => ({
  qualityFallbackLadder: vi.fn(() => ["flac", "320k", "128k"]),
}));

import { useSongStyleCoordinator } from "@/hooks/useSongStyleCoordinator";
import { currentRecommendAccountId } from "@/lib/server-recommend";
import { usePlayerStore } from "@/stores/player";
import { useSongStyleStore } from "@/stores/song-style";
import { useAuthStore } from "@/stores/auth";
import { SongStyleBadge } from "@/components/player/SongStyleBadge";

const track: Track = { id: "5261051", platform: "wyy", title: "Capture fixture", singer: "Artist", album: "", picUrl: "", duration: 180 };

function snapshot(id = track.id, status: PlaybackState["status"] = "playing", streamCacheComplete: boolean | null = true): void {
  // A fresh track object on every snapshot reproduces the observed 5s refresh.
  usePlayerStore.getState().applySnapshot({
    ...usePlayerStore.getState().state!,
    track: { ...track, id }, trackId: id, status, isLocal: false, streamCacheComplete,
  });
}

function advancePlayback(positionMs: number): void {
  usePlayerStore.getState().applyTick({
    positionMs,
    durationMs: track.duration * 1000,
    bufferedMs: positionMs,
    monotonicMs: positionMs,
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  native.styleAnalysisStartCached = undefined;
  native.styleAnalysisAnalyzeOffline = undefined;
  native.styleModelVerify = undefined;
  native.getSetting.mockResolvedValue(null);
  native.setSetting.mockResolvedValue(undefined);
  native.resolveLocalFile.mockResolvedValue(null);
  sourceScriptsMock.resolvePlayUrlDetailed.mockResolvedValue({
    url: "https://example.invalid/low.mp3",
    stalled: false,
    referer: "https://example.invalid/",
    size: 1024,
    actualQuality: "128k",
  });
  native.styleResultListeners.length = 0;
  native.styleErrorListeners.length = 0;
  native.modelProgressListeners.length = 0;
  native.onStyleAnalysisResult.mockImplementation(async (callback) => {
    native.styleResultListeners.push(callback as (payload: unknown) => void);
    return () => {};
  });
  native.onStyleAnalysisError.mockImplementation(async (callback) => {
    native.styleErrorListeners.push(callback as (payload: unknown) => void);
    return () => {};
  });
  native.styleModelStatus.mockResolvedValue({
    installed: true, runtimeReady: true, downloading: false, progressBytes: 0,
    totalBytes: 0, modelDir: "", modelId: "discogs-effnet", modelVersion: "discogs-test-v1", error: null,
  });
  native.styleModelInstall.mockResolvedValue({
    installed: true, runtimeReady: true, downloading: false, progressBytes: 18_027_718,
    totalBytes: 18_027_718, modelDir: "", modelId: "discogs-effnet", modelVersion: "discogs-test-v1", error: null,
  });
  native.onStyleModelProgress.mockImplementation(async (callback) => {
    native.modelProgressListeners.push(callback);
    return () => {};
  });
  useAuthStore.setState({ session: null, profile: null });
  useSongStyleStore.setState({
    loaded: true,
    styleAnalysisEnabled: true,
    modelStatus: null,
    modelVerified: false,
    modelVerifying: false,
    modelVerifyError: null,
    records: {},
    analyzingKey: null,
    manualAnalyzingKey: null,
    manualError: null,
    autoStyleEq: false,
  });
  snapshot();
});
afterEach(() => { cleanup(); vi.useRealTimers(); });

describe("song style capture lifecycle", () => {
  it("上报时限到达时更新原生播放归属，保留个人中心登录状态", async () => {
    const session = { expiresAt: Date.now() + 61_000, persistence: "memory-only" as const };
    useAuthStore.setState({ session });
    const account = vi.mocked(currentRecommendAccountId);
    account.mockImplementation(() => Date.now() < session.expiresAt - 60_000 ? "account-A" : "anonymous");
    try {
      renderHook(useSongStyleCoordinator);
      await act(async () => {});
      expect(native.recommendSetPlayContext).toHaveBeenLastCalledWith(expect.objectContaining({ accountId: "account-A" }));
      await act(async () => { await vi.advanceTimersByTimeAsync(1_001); });
      expect(native.recommendSetPlayContext).toHaveBeenLastCalledWith(expect.objectContaining({ accountId: "anonymous" }));
      expect(useAuthStore.getState().session).toBe(session);
    } finally {
      account.mockReset();
    }
  });

  it("starts once after first target even when the same playing track gets a fresh snapshot every 5s", async () => {
    renderHook(useSongStyleCoordinator);
    await act(async () => {});
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    act(() => advancePlayback(5000));
    act(() => snapshot());
    await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
    act(() => advancePlayback(15000));
    expect(native.styleAnalysisStart).toHaveBeenCalledTimes(1);
    expect(native.styleAnalysisStart).toHaveBeenCalledWith("wyy:5261051", expect.any(Number));
    for (let index = 0; index < 4; index += 1) {
      act(() => snapshot());
      await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    }
    expect(native.styleAnalysisStart).toHaveBeenCalledTimes(1);
  });

  it("cancels a pending capture on pause and starts after playback resumes", async () => {
    renderHook(useSongStyleCoordinator);
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    act(() => snapshot(track.id, "paused"));
    await act(async () => { await vi.advanceTimersByTimeAsync(10000); });
    expect(native.styleAnalysisStart).not.toHaveBeenCalled();
    act(() => snapshot());
    act(() => advancePlayback(15000));
    expect(native.styleAnalysisStart).toHaveBeenCalledTimes(1);
  });

  it("drops the previous track's timer when the song changes", async () => {
    renderHook(useSongStyleCoordinator);
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    act(() => snapshot("27907506"));
    act(() => advancePlayback(15000));
    expect(native.styleAnalysisStart).toHaveBeenCalledTimes(1);
    expect(native.styleAnalysisStart).toHaveBeenCalledWith("wyy:27907506", expect.any(Number));
  });

  it("retries a legacy cache when the model and runtime become ready", async () => {
    useSongStyleStore.setState({
      loaded: true,
      records: {
        "wyy:5261051": {
          style: "hip-hop",
          confidence: 0.7,
          source: "legacy",
          updatedAt: 1,
          candidates: [{ value: "hip-hop", score: 0.7 }],
          modelId: null,
          modelVersion: null,
          modelAttemptedVersion: null,
          modelAttemptStatus: null,
          reportId: "legacy_1",
        },
      },
    });
    renderHook(useSongStyleCoordinator);
    await act(async () => {});
    expect(native.styleAnalysisStart).not.toHaveBeenCalled();
    expect(native.modelProgressListeners).toHaveLength(1);

    act(() => native.modelProgressListeners[0]({
      installed: true, runtimeReady: true, downloading: false, progressBytes: 6_148_092,
      totalBytes: 18_000_000, modelDir: "", modelId: "discogs-effnet", modelVersion: "discogs-test-v1", error: null,
    }));
    act(() => advancePlayback(15000));
    expect(native.styleAnalysisStart).toHaveBeenCalledTimes(1);
    expect(native.styleAnalysisStart).toHaveBeenCalledWith("wyy:5261051", expect.any(Number));
  });

  it("does not let a pending auto-capture replace an explicit reanalysis already in flight", async () => {
    renderHook(useSongStyleCoordinator);
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    useSongStyleStore.setState({ analyzingKey: "wyy:5261051" });
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(native.styleAnalysisStart).not.toHaveBeenCalled();
  });

  it("captures quick, middle and late windows, then enqueues one fused report", async () => {
    renderHook(useSongStyleCoordinator);
    await act(async () => {});
    expect(native.styleResultListeners).toHaveLength(1);

    const emitResult = async (offsetMs: number, windowRms: number, prob: number): Promise<void> => {
      await act(async () => {
        native.styleResultListeners[0]({
          sessionId: offsetMs,
          trackKey: "wyy:5261051",
          offsetMs,
          engine: "model",
          windowRms,
          modelId: "discogs-effnet",
          modelVersion: "discogs-test-v1",
          labels: [{ id: "discogs:197", name: "Hip Hop---Pop Rap", prob }],
        });
        await Promise.resolve();
        await Promise.resolve();
      });
    };

    act(() => advancePlayback(15000));
    expect(native.styleAnalysisStart).toHaveBeenNthCalledWith(1, "wyy:5261051", 15000);
    await emitResult(15000, 0.2, 0.8);
    expect(useSongStyleStore.getState().records["wyy:5261051"]?.analysisComplete).toBe(false);
    expect(native.recommendCacheTrackFeature).not.toHaveBeenCalled();

    act(() => advancePlayback(71_999));
    expect(native.styleAnalysisStart).toHaveBeenCalledTimes(1);
    act(() => advancePlayback(72_000));
    expect(native.styleAnalysisStart).toHaveBeenNthCalledWith(2, "wyy:5261051", 72_000);
    await emitResult(72_000, 0.8, 0.6);

    act(() => advancePlayback(83_999));
    expect(native.styleAnalysisStart).toHaveBeenCalledTimes(2);
    act(() => advancePlayback(84_000));
    expect(native.styleAnalysisStart).toHaveBeenCalledTimes(2);
    act(() => advancePlayback(117_000));
    expect(native.styleAnalysisStart).toHaveBeenNthCalledWith(3, "wyy:5261051", 117_000);
    await emitResult(117_000, 0.4, 0.7);

    expect(useSongStyleStore.getState().records["wyy:5261051"]?.analysisComplete).toBe(true);
    expect(useSongStyleStore.getState().records["wyy:5261051"]?.analysisWindowCount).toBe(3);
    expect(native.recommendCacheTrackFeature).toHaveBeenCalledTimes(1);
    const queued = native.recommendCacheTrackFeature.mock.calls[0][0] as { payloadJson: string };
    const report = JSON.parse(queued.payloadJson) as {
      rawTags: Array<{ id?: string }>;
      style: { candidates: Array<{ value: string }> };
    };
    expect(report.rawTags).toHaveLength(1);
    expect(report.style.candidates[0]?.value).toBe("hip-hop");
  });

  it("backs off failed capture attempts until playback advances", async () => {
    renderHook(useSongStyleCoordinator);
    await act(async () => {});
    act(() => advancePlayback(15000));
    expect(native.styleAnalysisStart).toHaveBeenCalledTimes(1);

    act(() => native.styleErrorListeners[0]({
      sessionId: 1,
      trackKey: "wyy:5261051",
      reason: "silent-audio",
    }));
    expect(useSongStyleStore.getState().analyzingKey).toBeNull();
    expect(native.styleAnalysisStart).toHaveBeenCalledTimes(1);

    act(() => advancePlayback(26_999));
    expect(native.styleAnalysisStart).toHaveBeenCalledTimes(1);
    act(() => advancePlayback(27_000));
    expect(native.styleAnalysisStart).toHaveBeenCalledTimes(2);
    expect(native.styleAnalysisStart).toHaveBeenLastCalledWith("wyy:5261051", 27_000);
  });

  it("keeps a multi-window track incomplete if skipped after only one early window, but finalizes after two", async () => {
    renderHook(useSongStyleCoordinator);
    await act(async () => {});
    const emitResult = async (trackKey: string, offsetMs: number, windowRms: number, prob: number): Promise<void> => {
      await act(async () => {
        native.styleResultListeners[0]({
          sessionId: offsetMs,
          trackKey,
          offsetMs,
          engine: "model",
          windowRms,
          modelId: "discogs-effnet",
          modelVersion: "discogs-test-v1",
          labels: [{ id: "discogs:197", name: "Hip Hop---Pop Rap", prob }],
        });
        await Promise.resolve();
        await Promise.resolve();
      });
    };

    act(() => advancePlayback(15000));
    await emitResult("wyy:5261051", 15000, 0.25, 0.7);
    expect(useSongStyleStore.getState().records["wyy:5261051"]?.analysisComplete).toBe(false);

    act(() => snapshot("27907506"));
    await act(async () => {});
    expect(useSongStyleStore.getState().records["wyy:5261051"]?.analysisComplete).toBe(false);
    expect(native.recommendCacheTrackFeature).not.toHaveBeenCalled();

    act(() => advancePlayback(15000));
    await emitResult("wyy:27907506", 15000, 0.25, 0.7);
    act(() => advancePlayback(72000));
    await emitResult("wyy:27907506", 72000, 0.6, 0.8);
    act(() => snapshot("99999999"));
    await act(async () => {});
    expect(useSongStyleStore.getState().records["wyy:27907506"]?.analysisComplete).toBe(true);
    expect(native.recommendCacheTrackFeature).toHaveBeenCalledTimes(1);
  });

  it("reanalysis resets completed windows so it captures a fresh multi-window result", async () => {
    const completed = {
      style: "hip-hop" as const,
      confidence: 0.8,
      source: "model" as const,
      updatedAt: 1,
      candidates: [{ value: "hip-hop" as const, score: 0.8 }],
      modelId: "discogs-effnet",
      modelVersion: "discogs-test-v1",
      modelAttemptedVersion: "discogs-test-v1",
      modelAttemptStatus: "labels-available",
      analysisComplete: true,
      analysisWindowCount: 3,
      analysisWindows: [
        { candidates: [{ value: "hip-hop" as const, score: 0.8 }], modelTags: [], rms: 0.4, updatedAt: 1, offsetSec: 8 },
        { candidates: [{ value: "hip-hop" as const, score: 0.8 }], modelTags: [], rms: 0.4, updatedAt: 2, offsetSec: 72 },
        { candidates: [{ value: "hip-hop" as const, score: 0.8 }], modelTags: [], rms: 0.4, updatedAt: 3, offsetSec: 117 },
      ],
      reportId: "rep_previous",
    };
    useSongStyleStore.setState({ records: { "wyy:5261051": completed } });

    await useSongStyleStore.getState().reanalyzeTrack(track);

    expect(useSongStyleStore.getState().records["wyy:5261051"]).toMatchObject({
      style: "hip-hop",
      analysisComplete: false,
      analysisWindowCount: 0,
      analysisWindows: [],
    });
    expect(native.styleAnalysisStart).toHaveBeenCalledTimes(1);
  });

  it("restores the previous completed cache if explicit reanalysis cannot start", async () => {
    const completed = {
      style: "rock" as const,
      confidence: 0.7,
      source: "model" as const,
      updatedAt: 2,
      candidates: [{ value: "rock" as const, score: 0.7 }],
      modelId: "discogs-effnet",
      modelVersion: "discogs-test-v1",
      modelAttemptedVersion: "discogs-test-v1",
      modelAttemptStatus: "labels-available",
      analysisComplete: true,
      analysisWindowCount: 3,
      analysisWindows: [],
      reportId: "rep_stable",
    };
    useSongStyleStore.setState({ records: { "wyy:5261051": completed } });
    native.styleAnalysisStart.mockRejectedValueOnce(new Error("capture unavailable"));

    await expect(useSongStyleStore.getState().reanalyzeTrack(track)).rejects.toThrow("capture unavailable");

    expect(useSongStyleStore.getState().records["wyy:5261051"]).toEqual(completed);
    expect(useSongStyleStore.getState().analyzingKey).toBeNull();
  });

  it("silently installs the model on startup when missing", async () => {
    native.styleModelStatus.mockResolvedValueOnce({
      installed: false, runtimeReady: false, downloading: false, progressBytes: 0,
      totalBytes: 18_027_718, modelDir: "", modelId: "discogs-effnet", modelVersion: "discogs-test-v1", error: null,
    });

    renderHook(useSongStyleCoordinator);
    await act(async () => {});

    expect(native.styleModelInstall).toHaveBeenCalledTimes(1);
  });

  it("silently installs the runtime on startup when model exists but runtime is not ready", async () => {
    native.styleModelStatus.mockResolvedValueOnce({
      installed: true, runtimeReady: false, downloading: false, progressBytes: 0,
      totalBytes: 18_027_718, modelDir: "", modelId: "discogs-effnet", modelVersion: "discogs-test-v1", error: null,
    });

    renderHook(useSongStyleCoordinator);
    await act(async () => {});

    expect(native.styleModelInstall).toHaveBeenCalledTimes(1);
  });

  it("skips duplicate silent install when backend startup download is already in progress", async () => {
    native.styleModelStatus.mockResolvedValueOnce({
      installed: false, runtimeReady: false, downloading: true, progressBytes: 1024,
      totalBytes: 18_027_718, modelDir: "", modelId: "discogs-effnet", modelVersion: "discogs-test-v1", error: null,
    });

    renderHook(useSongStyleCoordinator);
    await act(async () => {});

    expect(native.styleModelInstall).not.toHaveBeenCalled();
  });

  it("skips silent install when model and runtime are already ready", async () => {
    renderHook(useSongStyleCoordinator);
    await act(async () => {});

    expect(native.styleModelInstall).not.toHaveBeenCalled();
  });

  it("waits for native cache completion before starting whole-track analysis once", async () => {
    const startCached = vi.fn(async () => 42);
    native.styleAnalysisStartCached = startCached;
    snapshot(track.id, "playing", false);
    renderHook(useSongStyleCoordinator);
    await act(async () => {});

    act(() => advancePlayback(track.duration * 1000));
    await act(async () => { await vi.advanceTimersByTimeAsync(181_000); });
    expect(startCached).not.toHaveBeenCalled();
    expect(native.styleAnalysisStart).not.toHaveBeenCalled();
    expect(useSongStyleStore.getState().analyzingKey).toBeNull();

    act(() => snapshot());
    act(() => snapshot());

    expect(startCached).toHaveBeenCalledTimes(1);
    expect(startCached).toHaveBeenCalledWith(expect.objectContaining({ id: track.id, platform: "wyy" }));
    expect(native.styleAnalysisStart).not.toHaveBeenCalled();

    await act(async () => {
      native.styleResultListeners[0]({
        sessionId: 42,
        trackKey: "wyy:5261051",
        offsetMs: 0,
        engine: "model",
        windowRms: 0.32,
        modelId: "discogs-effnet",
        modelVersion: "discogs-test-v1",
        fullTrack: true,
        mode: "playback-cache",
        labels: [{ id: "discogs:197", name: "Hip Hop---Pop Rap", prob: 0.86 }],
      });
      await Promise.resolve();
      await Promise.resolve();
    });

    const saved = useSongStyleStore.getState().records["wyy:5261051"];
    expect(saved?.style).toBe("hip-hop");
    expect(saved?.analysisComplete).toBe(true);
    expect(saved?.analysisWindowCount).toBe(1);
    expect(native.recommendCacheTrackFeature).toHaveBeenCalledTimes(1);
  });

  it("falls back to live playback tap on decode failure after the cache is ready", async () => {
    const startCached = vi.fn(async () => 77);
    native.styleAnalysisStartCached = startCached;

    renderHook(useSongStyleCoordinator);
    await act(async () => {});
    expect(startCached).toHaveBeenCalledTimes(1);

    await act(async () => {
      native.styleErrorListeners[0]({
        sessionId: 77,
        trackKey: "wyy:5261051",
        reason: "decode-failed",
        mode: "playback-cache",
      });
    });

    act(() => advancePlayback(15_000));
    expect(native.styleAnalysisStart).toHaveBeenCalledTimes(1);
    expect(native.styleAnalysisStart).toHaveBeenCalledWith("wyy:5261051", 15_000);
  });

  it("analyzes a non-playing track offline with lowest bitrate without interrupting playback", async () => {
    const analyzeOffline = vi.fn(async () => 99);
    native.styleAnalysisAnalyzeOffline = analyzeOffline;

    renderHook(useSongStyleCoordinator);
    await act(async () => {});
    act(() => snapshot("other-playing", "paused"));
    native.styleAnalysisStop.mockClear();

    const idleTrack: Track = {
      id: "8888",
      platform: "qq",
      title: "Offline song",
      singer: "Singer",
      album: "Album",
      picUrl: "",
      duration: 210,
    };
    const analysisPromise = useSongStyleStore.getState().analyzeTrackOffline(idleTrack);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(sourceScriptsMock.resolvePlayUrlDetailed).toHaveBeenCalledWith(idleTrack, "128k");
    expect(analyzeOffline).toHaveBeenCalledWith(idleTrack, {
      url: "https://example.invalid/low.mp3",
      referer: "https://example.invalid/",
    });
    expect(native.styleAnalysisStop).not.toHaveBeenCalled();
    expect(useSongStyleStore.getState().manualAnalyzingKey).toBe("qq:8888");

    await act(async () => {
      native.styleResultListeners[0]({
        sessionId: 99,
        trackKey: "qq:8888",
        offsetMs: 0,
        engine: "model",
        windowRms: 0.4,
        modelId: "discogs-effnet",
        modelVersion: "discogs-test-v1",
        fullTrack: true,
        mode: "offline-manual",
        labels: [{ id: "discogs:308", name: "Rock---Alternative Rock", prob: 0.91 }],
      });
      await Promise.resolve();
      await Promise.resolve();
    });

    const result = await analysisPromise;
    expect(result.style).toBe("rock");
    expect(result.analysisComplete).toBe(true);
    expect(useSongStyleStore.getState().records["qq:8888"]?.style).toBe("rock");
    expect(useSongStyleStore.getState().manualAnalyzingKey).toBeNull();
  });

  it("surfaces offline manual errors without disturbing playback analysis state", async () => {
    const analyzeOffline = vi.fn(async () => 101);
    native.styleAnalysisAnalyzeOffline = analyzeOffline;

    renderHook(useSongStyleCoordinator);
    await act(async () => {});

    const localTrack: Track = {
      id: "C:/music/test.flac",
      platform: "local",
      title: "Local file",
      singer: "Artist",
      album: "",
      picUrl: "",
      duration: 180,
    };
    const analysisPromise = useSongStyleStore.getState().analyzeTrackOffline(localTrack);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(sourceScriptsMock.resolvePlayUrlDetailed).not.toHaveBeenCalled();
    expect(analyzeOffline).toHaveBeenCalledWith(localTrack, { url: null, referer: null });

    act(() => {
      native.styleErrorListeners[0]({
        sessionId: 101,
        trackKey: "local:C:/music/test.flac",
        reason: "silent-audio",
        mode: "offline-manual",
      });
    });

    await expect(analysisPromise).rejects.toThrow();
    expect(useSongStyleStore.getState().manualAnalyzingKey).toBeNull();
    expect(useSongStyleStore.getState().manualError?.trackKey).toBe("local:C:/music/test.flac");
  });

  it("skips startup model checks and playback analysis when style analysis is disabled", async () => {
    useSongStyleStore.setState({ styleAnalysisEnabled: false });

    renderHook(useSongStyleCoordinator);
    await act(async () => {});
    act(() => advancePlayback(15000));

    expect(native.styleModelStatus).not.toHaveBeenCalled();
    expect(native.styleModelInstall).not.toHaveBeenCalled();
    expect(native.styleAnalysisStart).not.toHaveBeenCalled();
  });

  it("verifies AI model installation and load before enabling style analysis", async () => {
    useSongStyleStore.setState({ styleAnalysisEnabled: false, modelVerified: false });
    native.styleModelVerify = vi.fn(async () => ({
      installed: true,
      runtimeReady: true,
      modelLoaded: false,
      downloading: false,
      progressBytes: 18_027_718,
      totalBytes: 18_027_718,
      modelDir: "",
      modelId: "discogs-effnet",
      modelVersion: "discogs-test-v1",
      error: "模型加载失败",
    }));

    const failed = await useSongStyleStore.getState().setStyleAnalysisEnabled(true);
    expect(failed).toBe(false);
    expect(useSongStyleStore.getState().styleAnalysisEnabled).toBe(false);
    expect(useSongStyleStore.getState().modelVerifyError).toContain("模型加载失败");

    native.styleModelVerify.mockResolvedValueOnce({
      installed: true,
      runtimeReady: true,
      modelLoaded: true,
      downloading: false,
      progressBytes: 18_027_718,
      totalBytes: 18_027_718,
      modelDir: "",
      modelId: "discogs-effnet",
      modelVersion: "discogs-test-v1",
      error: null,
    });

    const enabled = await useSongStyleStore.getState().setStyleAnalysisEnabled(true);
    expect(enabled).toBe(true);
    expect(useSongStyleStore.getState().styleAnalysisEnabled).toBe(true);
    expect(useSongStyleStore.getState().modelVerified).toBe(true);
    expect(native.setSetting).toHaveBeenCalledWith("fx.styleAnalysisEnabled", "true");
  });

  it("does not re-render or spam evaluate logs on playback position ticks for cached tracks", async () => {
    const completed = {
      style: "pop" as const,
      confidence: 0.85,
      source: "model" as const,
      updatedAt: 1,
      candidates: [{ value: "pop" as const, score: 0.85 }],
      modelId: "discogs-effnet",
      modelVersion: "discogs-test-v1",
      modelAttemptedVersion: "discogs-test-v1",
      modelAttemptStatus: "labels-available",
      analysisComplete: true,
      analysisWindowCount: 1,
      reportId: "rep_cached",
    };
    useSongStyleStore.setState({ records: { "wyy:5261051": completed } });

    let renderCount = 0;
    renderHook(() => {
      renderCount += 1;
      useSongStyleCoordinator();
    });
    await act(async () => {});
    const rendersAfterReady = renderCount;

    act(() => advancePlayback(1_000));
    act(() => advancePlayback(2_000));
    act(() => advancePlayback(3_000));
    act(() => advancePlayback(4_000));

    expect(renderCount).toBe(rendersAfterReady);
    expect(native.styleAnalysisStart).not.toHaveBeenCalled();
  });

  it("waits for the new track's cache and starts even if playback was paused", async () => {
    const startCached = vi.fn(async () => 100);
    native.styleAnalysisStartCached = startCached;
    snapshot(track.id, "playing", false);
    renderHook(useSongStyleCoordinator);
    await act(async () => {});
    act(() => snapshot("next", "playing", false));
    act(() => snapshot("next", "paused", false));
    expect(startCached).not.toHaveBeenCalled();
    act(() => snapshot("next", "paused", true));
    expect(startCached).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: "next" }));
  });

  it("shows waiting in the dialog until the cache triggers actual recognition", async () => {
    native.styleAnalysisStartCached = vi.fn(async () => 102);
    snapshot(track.id, "playing", false);
    renderHook(useSongStyleCoordinator);
    render(<SongStyleBadge track={track} interactive />);
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "识别曲风" })); });
    expect(screen.getByText(/正在等待整首歌曲缓存完成/)).toBeTruthy();
    expect((screen.getByRole("button", { name: "重新识别" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByText("识别中…")).toBeNull();
    await act(async () => snapshot());
    expect(screen.queryByText(/正在等待整首歌曲缓存完成/)).toBeNull();
    expect(screen.getByText("正在分析整首歌曲的曲风…")).toBeTruthy();
  });

  it("immediately analyzes a track mounted from a local file", async () => {
    const startCached = vi.fn(async () => 101);
    native.styleAnalysisStartCached = startCached;
    snapshot(track.id, "playing", null);
    usePlayerStore.getState().applySnapshot({ ...usePlayerStore.getState().state!, isLocal: true });
    renderHook(useSongStyleCoordinator);
    await act(async () => {});
    expect(startCached).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: track.id }));
  });

  it("skips manual recognition and URL resolution until the playing track is fully cached", async () => {
    const analyzeOffline = vi.fn(async () => 123);
    native.styleAnalysisAnalyzeOffline = analyzeOffline;

    snapshot(track.id, "playing", false);
    await useSongStyleStore.getState().reanalyzeTrack(track);
    await expect(useSongStyleStore.getState().analyzeTrackOffline(track)).rejects.toThrow(/缓存/);
    expect(analyzeOffline).not.toHaveBeenCalled();
    expect(useSongStyleStore.getState().manualAnalyzingKey).toBeNull();

    snapshot();
    await useSongStyleStore.getState().reanalyzeTrack(track);
    expect(sourceScriptsMock.resolvePlayUrlDetailed).not.toHaveBeenCalled();
    expect(analyzeOffline).toHaveBeenCalledWith(track, { url: null, referer: null });
  });
});
