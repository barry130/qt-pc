// @vitest-environment jsdom
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
const ipc = vi.hoisted(() => ({
  listPodcastShows: vi.fn(), listPodcastEpisodes: vi.fn(), savePodcastProgress: vi.fn(),
}));
vi.mock("@/services/ipc", () => ipc);
import { startPodcastProgress, subscribePodcastProgress } from "@/hooks/usePodcastProgress";
import { PodcastSkip } from "@/components/podcast/PodcastControls";
import { capturePlayActionGeneration, usePlayerStore } from "@/stores/player";
import type { PlaybackState, PodcastEpisode, Track } from "@/types";
const ep = (id: string): PodcastEpisode => ({ id, showId: id, audioUrl: `https://test/${id}`,
  title: id, description: "", durationMs: 100000, publishedAt: 1, played: false, positionMs: 0 });
const track = (id: string): Track => ({ id: ep(id).audioUrl, platform: "podcast", title: id,
  singer: "Host", album: id, picUrl: "", duration: 100 });
function snapshot(id: string | null, position: number, status: PlaybackState["status"] = "playing"): void {
  const state = usePlayerStore.getState().state!;
  usePlayerStore.getState().applySnapshot({ ...state, track: id ? track(id) : null,
    trackId: id ? ep(id).audioUrl : null, sourceId: id ? "podcast" : null,
    playTarget: id ? { generation: id === "a" ? 1 : 2, platform: "podcast", id: ep(id).audioUrl } : null,
    status, positionMs: position, durationMs: 100000 });
}
const settle = async (): Promise<void> => { for (let i = 0; i < 25; i++) await Promise.resolve(); };
let stop: (() => void) | undefined;
beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  usePlayerStore.setState(usePlayerStore.getInitialState());
  ipc.listPodcastShows.mockResolvedValue([{ id: "a", title: "a" }, { id: "b", title: "b" }]);
  ipc.listPodcastEpisodes.mockImplementation(async (id) => [ep(id)]);
  ipc.savePodcastProgress.mockResolvedValue(true);
});
afterEach(async () => { stop?.(); stop = undefined; await settle(); vi.useRealTimers(); });

it("saves without a library/player page, including switching tracks with no status change and EOF", async () => {
  stop = startPodcastProgress();
  snapshot("a", 10000);
  usePlayerStore.getState().applyTick({ positionMs: 42000, durationMs: 100000, bufferedMs: 100000, monotonicMs: 1 });
  snapshot("b", 0);
  await settle();
  expect(ipc.savePodcastProgress).toHaveBeenCalledWith("a", 42000, false);
  snapshot("b", 96000, "paused"); await settle();
  expect(ipc.savePodcastProgress).toHaveBeenLastCalledWith("b", 96000, true);
  snapshot("b", 100000, "stopped"); await settle();
  expect(ipc.savePodcastProgress).toHaveBeenLastCalledWith("b", 100000, true);
});

it("late metadata stays attached to the episode which produced the progress", async () => {
  let resolve!: (items: PodcastEpisode[]) => void;
  ipc.listPodcastEpisodes.mockImplementation((id) => id === "a" ? new Promise((done) => { resolve = done; }) : Promise.resolve([ep("b")]));
  stop = startPodcastProgress();
  snapshot("a", 34000); await settle();
  snapshot("b", 56000, "paused");
  resolve([ep("a")]); await settle();
  expect(ipc.savePodcastProgress.mock.calls).toEqual([["a", 34000, false], ["b", 56000, false]]);
});

it("preserves saved resume during loading, retries failed writes and can save a deliberate seek to zero", async () => {
  const publish = vi.fn(); const off = subscribePodcastProgress(publish);
  try {
    stop = startPodcastProgress(); snapshot("a", 0, "loading");
    vi.advanceTimersByTime(5000); await settle();
    expect(ipc.savePodcastProgress).not.toHaveBeenCalled();
    ipc.savePodcastProgress.mockRejectedValueOnce(Error("disk full"));
    snapshot("a", 18000, "paused"); await settle();
    expect(publish).not.toHaveBeenCalled();
    vi.advanceTimersByTime(5000); await settle();
    expect(publish).toHaveBeenCalledWith(expect.objectContaining({ id: "a", positionMs: 18000 }));
    snapshot("a", 0, "paused"); vi.advanceTimersByTime(5000); await settle();
    expect(ipc.savePodcastProgress).toHaveBeenLastCalledWith("a", 0, false);
  } finally { off(); }
});

it("seek buttons clamp to the episode, carry native identity and respect cast capabilities", async () => {
  snapshot("a", 90000);
  const seekTo = vi.fn(async () => true);
  usePlayerStore.setState({ seekTo });
  render(<><PodcastSkip seconds={-15} /><PodcastSkip seconds={30} /></>);
  fireEvent.click(screen.getByRole("button", { name: "前进 30 秒" }));
  expect(seekTo).toHaveBeenLastCalledWith(99999, capturePlayActionGeneration(),
    { generation: 1, platform: "podcast", id: ep("a").audioUrl });
  act(() => snapshot("a", 10000));
  fireEvent.click(screen.getByRole("button", { name: "后退 15 秒" }));
  expect(seekTo).toHaveBeenLastCalledWith(0, capturePlayActionGeneration(), expect.objectContaining({ id: ep("a").audioUrl }));
  act(() => usePlayerStore.setState({ state: { ...usePlayerStore.getState().state!,
    cast: { capabilities: { seek: false } } as PlaybackState["cast"] } }));
  expect((screen.getByRole("button", { name: "后退 15 秒" }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "后退 15 秒" }));
  expect(seekTo).toHaveBeenCalledTimes(2);
});
