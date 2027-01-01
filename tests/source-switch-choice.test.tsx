// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, waitFor } from "@testing-library/react";
import type { Track } from "@/types";

const io = vi.hoisted(() => ({
  peek: vi.fn(), search: vi.fn(), clear: vi.fn(), getState: vi.fn(),
  resolve: vi.fn(), availability: vi.fn(), routes: vi.fn(), playQuality: vi.fn(),
  invoke: vi.fn(), write: vi.fn(), settings: new Map<string, string>(),
}));
vi.mock("@/source-scripts", () => ({
  playbackRouteOptions: io.routes,
  resolvePlayUrlDetailed: io.resolve, sourceAvailability: io.availability,
}));
vi.mock("@/lib/source-quality", () => ({
  sourcePlayQualityOf: io.playQuality, SOURCE_QUALITIES_CHANGED_EVENT: "qt:source-qualities-changed",
}));
vi.mock("@/stores/sourceRegistry", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/stores/sourceRegistry")>()),
  useSourceLabelFn: () => (source: string) => source,
  useSourceQualities: (source: string) => source === "kw" ? [{ id: "lossless", name: "无损音质" }] : [],
}));
vi.mock("@tauri-apps/api/event", () => ({ listen: async () => () => {}, emit: async () => {} }));
vi.mock("@/lib/source-switch", () => ({ peekSourceCandidates: io.peek, findSourceCandidates: io.search }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: io.invoke }));
vi.mock("@/stores/player", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/stores/player")>()),
  usePlayerStore: { getState: io.getState },
}));
vi.mock("@/components/common/SourceTag", () => ({ SourceTag: ({ platform }: { platform: string }) => <span>{platform}</span> }));

import { SourceSwitchPanel, replaceCurrentWithCandidate } from "@/components/player/SourceSwitchPanel";
import { SourceAvailabilityButton } from "@/components/player/SourceAvailabilityButton";
import { preferredSource, savePreferredSource } from "@/lib/preferred-source";

const track = (platform: string, id = "1"): Track => ({
  id, platform, title: platform === "qq" ? "原曲" : "新版本" + id, singer: "歌手", album: "专辑", picUrl: "", duration: 200,
});
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  io.clear.mockResolvedValue({ clearedCount: 1 });
  io.routes.mockResolvedValue([{ platform: "qq", lineId: "a", name: "可用线路", platformName: "QQ", quality: "320" }]);
  io.playQuality.mockImplementation((source: string) => source === "kw" ? "128" : "320");
  io.availability.mockImplementation(async (_track: Track, quality: string) => ({
    state: "unknown", checkedAt: 0, expiresAt: 0, requestedSource: "qq", actualSource: "qq",
    quality, actualQuality: quality, reason: "",
  }));
  io.settings.clear();
  io.resolve.mockReset().mockResolvedValue({ url: "https://audio.invalid/one", cacheEpoch: 1, line: null });
  io.write.mockImplementation(async (key: string, value: string) => { io.settings.set(key, value); });
  io.invoke.mockImplementation(async (command: string, args?: { key: string; value?: string }) => {
    if (command === "get_setting") return io.settings.get(args!.key) ?? null;
    if (command === "set_setting") return io.write(args!.key, args!.value);
    if (command === "clear_play_url_cache") return io.clear();
    if (command === "begin_play_intent") return 1;
    if (command === "abandon_play_intent" || command === "set_resolved_play_url") return;
    throw new Error(`Unexpected final native IPC: ${command}`);
  });
  io.peek.mockReturnValue([{ track: track("wyy"), score: 100 }]);
});

describe("manual source choice", () => {
  it("prefers the official quality name and shares the route-row button styling", async () => {
    io.routes.mockResolvedValueOnce([{
      platform: "qq", lineId: "a", name: "可用线路", platformName: "QQ", quality: "lossless", qualityName: "无损音质",
    }, { platform: "qq", lineId: "b", name: "回退线路", platformName: "QQ", quality: "320" }]);
    const ui = render(<SourceSwitchPanel track={track("qq")} onPick={() => {}} />);
    const line = await ui.findByRole("button", { name: /无损音质/ });
    expect(ui.getByRole("button", { name: /回退线路.*320/ })).toBeTruthy();
    const candidate = ui.getByRole("button", { name: /新版本1/ });
    expect(ui.queryByText("lossless")).toBeNull();
    for (const className of ["w-full", "rounded-md", "px-2", "py-1.5", "hover:bg-secondary/60"]) {
      expect(line.classList.contains(className)).toBe(true);
      expect(candidate.classList.contains(className)).toBe(true);
    }
  });

  it("saves the original identity once, invalidates old native URLs, then applies the chosen track", async () => {
    const original = track("qq"), candidate = track("wyy"), onPick = vi.fn();
    // Preserve the once-only durable-write invariant at its documented owner.
    const storageWrite = io.write;
    const ui = render(<SourceSwitchPanel track={original} onPick={onPick} />);
    fireEvent.click(ui.getByText(candidate.title));
    await waitFor(() => expect(onPick).toHaveBeenCalledWith(original, original, expect.any(Promise)));
    expect(storageWrite.mock.calls.filter(([_key, value]) => value.startsWith("["))).toHaveLength(1);
    expect(await preferredSource(original)).toEqual(candidate);
    expect(io.clear).toHaveBeenCalledTimes(1);
    storageWrite.mockClear();
  });

  it("scopes automatic-route cleanup to the original selection ticket", async () => {
    const original = track("qq"), onPick = vi.fn();
    await savePreferredSource(original, track("kw"));
    const ui = render(<SourceSwitchPanel track={original} onPick={onPick} />);
    fireEvent.click(await ui.findByRole("button", { name: "恢复自动" }));
    await waitFor(() => expect(onPick).toHaveBeenCalledTimes(1));
    expect(io.invoke).toHaveBeenCalledWith("clear_play_url_cache", { keepPlayIntent: 1 });
    expect(io.resolve).not.toHaveBeenCalled();
    expect(await preferredSource(original)).toBeNull();
  });

  it("resolves once on its native ticket, with no preference write or ordinary cache invalidation", async () => {
    const original = track("qq"), onPick = vi.fn();
    const ui = render(<SourceSwitchPanel track={original} onPick={onPick} />);
    fireEvent.click(ui.getByText("仅本次"));
    fireEvent.click(await ui.findByText("可用线路"));
    await waitFor(() => expect(onPick).toHaveBeenCalledWith(original, original, expect.any(Promise)));
    expect(io.invoke).toHaveBeenCalledWith("set_resolved_play_url", expect.objectContaining({ playIntent: 1 }));
    expect(io.resolve).toHaveBeenCalledWith(original, expect.any(String), expect.objectContaining({
      preferred: { platform: "qq", lineId: "a", strict: true },
    }));
    expect(io.write).not.toHaveBeenCalled();
    expect(io.clear).not.toHaveBeenCalled();
  });

  it("does not persist a failed manual route", async () => {
    io.resolve.mockRejectedValueOnce(new Error("线路已停用"));
    const onPick = vi.fn();
    const ui = render(<SourceSwitchPanel track={track("qq")} onPick={onPick} />);
    fireEvent.click(await ui.findByText("可用线路"));
    await ui.findByText("线路已停用");
    expect(io.write).not.toHaveBeenCalled();
    expect(onPick).not.toHaveBeenCalled();
  });

  it("checks cross-source availability with the target quality and original track identity", async () => {
    const original = track("qq"), candidate = track("kw");
    const ui = render(<SourceAvailabilityButton track={candidate} original={original} />);
    await waitFor(() => expect(io.availability).toHaveBeenCalledWith(original, "128", false, candidate));
    const requestCount = io.availability.mock.calls.length;
    ui.rerender(<SourceAvailabilityButton track={candidate} original={original} />);
    expect(io.availability).toHaveBeenCalledTimes(requestCount);
    fireEvent.click(ui.getByRole("button", { name: "检查音源" }));
    await waitFor(() => expect(io.availability).toHaveBeenCalledWith(original, "128", true, candidate));

    io.playQuality.mockImplementation(() => "320");
    act(() => { window.dispatchEvent(new Event("qt:source-qualities-changed")); });
    await waitFor(() => expect(io.availability).toHaveBeenCalledWith(original, "320", false, candidate));
    io.availability.mockResolvedValueOnce({
      state: "playable", checkedAt: Date.now(), expiresAt: Date.now() + 60_000, requestedSource: "qq",
      actualSource: "kw", quality: "320", actualQuality: "lossless", reason: "",
    });
    fireEvent.click(ui.getByRole("button", { name: "检查音源" }));
    expect(await ui.findByText(/整曲预检通过 · 无损音质/)).toBeTruthy();
    expect(io.availability).toHaveBeenLastCalledWith(original, "320", true, candidate);
  });

  it("uses the track platform quality when there is no original match", async () => {
    const candidate = track("kw");
    io.availability.mockRejectedValueOnce(new Error("no cached result"));
    const ui = render(<SourceAvailabilityButton track={candidate} />);
    await waitFor(() => expect(io.availability).toHaveBeenCalledWith(candidate, "128"));
    io.playQuality.mockReturnValue("320");
    act(() => { window.dispatchEvent(new Event("qt:source-qualities-changed")); });
    fireEvent.click(ui.getByRole("button", { name: "检查音源" }));
    await waitFor(() => expect(io.availability).toHaveBeenLastCalledWith(candidate, "320", true));
  });

  it("does not play when preference persistence fails", async () => {
    const onPick = vi.fn(), write = io.write.mockRejectedValueOnce(new Error("存储失败"));
    const ui = render(<SourceSwitchPanel track={track("qq")} onPick={onPick} />);
    fireEvent.click(ui.getByText("新版本1"));
    await ui.findByText(/存储失败/);
    expect(onPick).not.toHaveBeenCalled();
    expect(io.clear).not.toHaveBeenCalled();
    write.mockClear();
  });

  it("a late refresh or page result cannot replace candidates for a new track", async () => {
    const oldRequest = deferred<{ track: Track; score: number }[]>();
    io.search.mockReturnValueOnce(oldRequest.promise);
    io.peek.mockImplementation((source: Track) => [{ track: track("wyy", source.id), score: 100 }]);
    const ui = render(<SourceSwitchPanel track={track("qq", "1")} onPick={() => {}} />);
    fireEvent.click(ui.getByText("重新搜索"));
    ui.rerender(<SourceSwitchPanel track={track("qq", "2")} onPick={() => {}} />);
    await act(async () => { oldRequest.resolve([{ track: track("kw", "old"), score: 100 }]); });
    expect(ui.queryByText("新版本old")).toBeNull();
    expect(ui.getByText("新版本2")).toBeTruthy();

    const pageRequest = deferred<{ track: Track; score: number }[]>();
    io.peek.mockReturnValue(Array.from({ length: 5 }, (_, index) => ({ track: track("wyy", String(index + 10)), score: 100 })));
    ui.rerender(<SourceSwitchPanel track={track("qq", "3")} onPick={() => {}} />);
    io.search.mockReturnValueOnce(pageRequest.promise);
    fireEvent.click(ui.getByText("加载更多"));
    io.peek.mockReturnValue([{ track: track("wyy", "final"), score: 100 }]);
    ui.rerender(<SourceSwitchPanel track={track("qq", "4")} onPick={() => {}} />);
    await act(async () => { pageRequest.resolve([{ track: track("kw", "late"), score: 100 }]); });
    expect(ui.queryByText("新版本late")).toBeNull();
    expect(ui.getByText("新版本final")).toBeTruthy();
  });

  it("dispatches the original choice immediately with a cleanup dependency, without saving a new track's preference", async () => {
    const cacheClear = deferred<{ clearedCount: number }>(), onPick = vi.fn();
    io.clear.mockReturnValueOnce(cacheClear.promise);
    const ui = render(<SourceSwitchPanel track={track("qq", "1")} onPick={onPick} />);
    fireEvent.click(ui.getByText("新版本1"));
    // Native settings have acknowledged, but cleanup is still deliberately
    // pending: dispatch must not wait for cleanup or change its exact promise.
    await waitFor(() => expect(onPick).toHaveBeenCalledWith(track("qq", "1"), track("qq", "1"), cacheClear.promise));
    ui.rerender(<SourceSwitchPanel track={track("qq", "2")} onPick={onPick} />);
    await act(async () => { cacheClear.resolve({ clearedCount: 1 }); });
    expect(onPick).toHaveBeenCalledTimes(1);
    expect(await preferredSource(track("qq", "2"))).toBeNull();
  });

  it("preserves queue position and seeks with the applied native ticket; stale origins do nothing", async () => {
    const original = track("qq"), candidate = track("wyy"), next = track("qq", "2");
    const target = { generation: 4, platform: "wyy", id: candidate.id };
    const playQueue = vi.fn().mockResolvedValue({ applied: true, ticket: 8, target }), seekTo = vi.fn();
    io.getState.mockReturnValue({ queue: [original, next], queueIndex: 0, state: { track: original }, positionMs: 92000, playQueue, seekTo });
    await replaceCurrentWithCandidate(candidate, original);
    expect(playQueue).toHaveBeenCalledWith([candidate, next], 0);
    expect(seekTo).toHaveBeenCalledWith(92000, 8, target);
    io.getState.mockReturnValue({ queue: [next], queueIndex: 0, state: { track: next }, positionMs: 0, playQueue, seekTo });
    playQueue.mockClear();
    await replaceCurrentWithCandidate(candidate, original);
    expect(playQueue).not.toHaveBeenCalled();
  });
});
