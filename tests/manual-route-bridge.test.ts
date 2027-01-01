// @vitest-environment jsdom
import { renderHook, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import type { Track } from "@/types";
import { installMemoryStorageBoundary } from "./helpers/memory-storage-boundary";

const native = vi.hoisted(() => ({ invoke: vi.fn(), listen: vi.fn(), emit: vi.fn(), emitTo: vi.fn() }));
vi.mock("@tauri-apps/api/core", async (original) => ({
  ...await original<typeof import("@tauri-apps/api/core")>(), invoke: native.invoke,
}));
vi.mock("@tauri-apps/api/window", async (original) => ({
  ...await original<typeof import("@tauri-apps/api/window")>(), getCurrentWindow: () => ({ label: "main" }),
}));
vi.mock("@tauri-apps/api/event", async (original) => ({
  ...await original<typeof import("@tauri-apps/api/event")>(),
  listen: native.listen, emit: native.emit, emitTo: native.emitTo,
}));

it("reloads the selected recording through the bridge and publishes lyrics only for the mounted request", async ({ onTestFinished }) => {
  const storage = installMemoryStorageBoundary();
  onTestFinished(() => storage.restore());
  const track: Track = {
    platform: "qq", id: "original", title: "同一首歌", singer: "歌手", album: "专辑", duration: 202, picUrl: "",
  };
  const preferred = {
    platform: "kw", lineId: "picked", targetSong: { id: "recording", name: track.title, singer: track.singer },
  };
  const line = { ...preferred, id: "cross:kw", kind: "cross", name: "手选线路" };
  const events = new Map<string, Set<(event: { payload: unknown }) => void>>();
  const send = (name: string, payload: unknown) => {
    for (const callback of events.get(name) ?? []) callback({ payload });
  };
  native.listen.mockImplementation(async (name: string, callback: (event: { payload: unknown }) => void) => {
    const listeners = events.get(name) ?? new Set();
    listeners.add(callback);
    events.set(name, listeners);
    return () => listeners.delete(callback);
  });
  native.invoke.mockImplementation(async (command: string, args?: { key?: string }) => {
    if (command === "get_setting") return args?.key === "play.sourceQualities" ? '{"kw":"128"}' : null;
    if (command === "play_url_cache_epoch") return 7;
    if (["set_source_qualities", "script_bridge_ready", "resolve_play_url_reply", "write_log"].includes(command)) return;
    throw new Error(`Unexpected command: ${command}`);
  });
  native.emit.mockResolvedValue(undefined);
  const resolves: Record<string, unknown>[] = [];
  let error = "";
  native.emitTo.mockImplementation(async (_label: string, _event: string, request: Record<string, unknown>) => {
    const { requestId } = request;
    if (request.kind === "status") {
      send("source-engine-response", { requestId, phase: "ready", revision: 1, plugins: [] });
    } else if (request.kind === "resolve") {
      resolves.push(request);
      const result = error ? { error } : { url: "https://audio.invalid/" + resolves.length, line };
      send("source-engine-response", { requestId, ...result });
    } else {
      throw new Error(`Unexpected engine request: ${request.kind}`);
    }
  });

  const { usePlayUrlBridge } = await import("@/hooks/usePlayUrlBridge");
  const { usePlayerStore } = await import("@/stores/player");
  const { loadSourceQualities, resetSourceQualityCaches } = await import("@/lib/source-quality");
  const { clearPlayUrlLines, playUrlHitLine } = await import("@/source-scripts/playurl-line");
  onTestFinished(() => {
    resetSourceQualityCaches();
    clearPlayUrlLines();
    usePlayerStore.setState(usePlayerStore.getInitialState());
  });
  await loadSourceQualities();
  const bridge = renderHook(() => usePlayUrlBridge());
  onTestFinished(() => bridge.unmount());
  await waitFor(() => expect(native.invoke).toHaveBeenCalledWith("script_bridge_ready"));
  const reload = async (requestId: number, quality: string, qualityOverride: boolean, stalled = false) => {
    send("play_url_request", {
      requestId, track, quality, purpose: "play", manualRoute: { playIntent: 71, preferred, qualityOverride },
    });
    await waitFor(() => expect(native.invoke).toHaveBeenCalledWith("resolve_play_url_reply", expect.objectContaining({
      requestId, url: error ? "" : "https://audio.invalid/" + requestId, stalled,
    })));
  };
  await reload(1, "320", false);
  await reload(2, "flac", true);
  await reload(3, "320", true);
  expect(resolves.map(request => request.quality)).toEqual(["128", "flac", "320"]);
  for (const request of resolves) {
    expect(request).toMatchObject({ source: "qq", preferred: { ...preferred, strict: true }, refresh: true });
  }
  expect(native.invoke.mock.calls.some(([command]) => command === "set_resolved_play_url")).toBe(false);
  expect(playUrlHitLine(track, "320")).toBeNull();
  expect(native.emit).not.toHaveBeenCalled();

  const { state, applySnapshot } = usePlayerStore.getState();
  if (!state) throw new Error("player state missing");
  const mounted = { ...state, track, trackId: track.id, status: "playing" as const, quality: "320",
    playUrl: "https://audio.invalid/3", preloadRequestId: 3 };
  applySnapshot(mounted);
  applySnapshot({ ...mounted, positionMs: 500 });
  expect(playUrlHitLine(track, "320")).toMatchObject(line);
  expect(playUrlHitLine(track, "flac")).toBeNull();
  expect(native.emit).toHaveBeenCalledExactlyOnceWith("play-url-line", {
    platform: "qq", id: track.id, line: expect.objectContaining({ targetSong: expect.objectContaining({ id: "recording" }) }),
  });
  error = "插件尚未就绪";
  await reload(4, "320", true, true);
  error = "指定的播放线路不可用";
  await reload(5, "320", true, false);
  expect(native.emit).toHaveBeenCalledTimes(1);
});
