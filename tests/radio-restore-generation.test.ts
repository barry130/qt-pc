// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";

const nativeBoundary = vi.hoisted(() => ({
  settings: new Map<string, string>(),
  ticket: 0,
  committed: new Set<number>(),
  abandoned: new Set<number>(),
}));
const ipcMocks = vi.hoisted(() => ({
  getSetting: vi.fn(),
  setSetting: vi.fn(),
  abandonPlayIntent: vi.fn(),
  getLocalTracks: vi.fn(),
  checkDisliked: vi.fn(),
  queueAppend: vi.fn(),
  addDislikeSong: vi.fn(),
  setPlayMode: vi.fn(),
  seek: vi.fn(),
  pause: vi.fn(),
  playTrack: vi.fn(),
  playQueue: vi.fn(),
  beginPlayIntent: vi.fn(),
}));

vi.mock("@/services/ipc", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/services/ipc")>();
  return { ...ipcMocks, SOURCE_META_CHANGED_EVENT: actual.SOURCE_META_CHANGED_EVENT,
    SOURCE_PACK_CHANGED_EVENT: actual.SOURCE_PACK_CHANGED_EVENT };
});

const qualityMocks = vi.hoisted(() => ({
  resolvePlayUrlWithFallback: vi.fn(),
  peekQualityCeiling: vi.fn(),
  normalizeQualityForSource: vi.fn(),
  sourcePlayQualityOf: vi.fn(),
}));

vi.mock("@/lib/quality-fallback", () => ({
  resolvePlayUrlWithFallback: qualityMocks.resolvePlayUrlWithFallback,
  peekQualityCeiling: qualityMocks.peekQualityCeiling,
  normalizeQualityForSource: qualityMocks.normalizeQualityForSource,
}));

vi.mock("@/lib/source-quality", () => ({
  sourcePlayQualityOf: qualityMocks.sourcePlayQualityOf,
}));

import { usePlayerStore } from "@/stores/player";
import { useRadioStore } from "@/stores/radio";
import type { PlaybackState, PlayTarget, Track } from "@/types";

/** Legacy public Native receipt shape; no structural ownership is asserted here. */
async function nativePlayReceipt(playIntent: number, target: PlayTarget | null = null, accepted = true) {
  const applied = accepted && Number.isSafeInteger(playIntent) && playIntent > 0 &&
    playIntent === nativeBoundary.ticket && !nativeBoundary.abandoned.has(playIntent) && !nativeBoundary.committed.has(playIntent);
  if (applied) nativeBoundary.committed.add(playIntent);
  return { applied, target: applied ? target : null };
}

function track(id: string, platform: Track["platform"] = "local"): Track {
  return { id, platform, title: `歌曲 ${id}`, singer: "歌手", album: "专辑", picUrl: "", duration: 240 };
}

const oldOnline = track("old-online", "wyy");
/** 用户在恢复期间自己点的新歌（本地曲目，不经过取链） */
const newChoice = track("new-choice");

async function flush(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

function stashOf(tracks: Track[], positionMs: number, playing: boolean) {
  return { queue: tracks, index: 0, positionMs, playing };
}

beforeEach(() => {
  vi.clearAllMocks();
  ipcMocks.setPlayMode.mockResolvedValue(undefined);
  ipcMocks.seek.mockResolvedValue(undefined);
  ipcMocks.pause.mockResolvedValue(undefined);
  nativeBoundary.settings.clear();
  nativeBoundary.ticket = 0; nativeBoundary.committed.clear(); nativeBoundary.abandoned.clear();
  ipcMocks.getSetting.mockImplementation(async (key: string) => nativeBoundary.settings.get(key) ?? null);
  ipcMocks.setSetting.mockImplementation(async (key: string, value: string) => { nativeBoundary.settings.set(key, value); });
  ipcMocks.playQueue.mockImplementation((_tracks: Track[], _index: number, ticket: number) => nativePlayReceipt(ticket));
  ipcMocks.playTrack.mockImplementation(async (_track: Track, _quality: string, ticket: number) => {
    await nativePlayReceipt(ticket);
  });
  // 每个公开预约取得新的正票；取消不回退代次，也不撤销已提交的票。
  ipcMocks.beginPlayIntent.mockImplementation(async () => ++nativeBoundary.ticket);
  ipcMocks.abandonPlayIntent.mockImplementation(async (ticket: number) => {
    if (ticket === nativeBoundary.ticket && !nativeBoundary.committed.has(ticket)) nativeBoundary.abandoned.add(ticket);
  });
  qualityMocks.peekQualityCeiling.mockReturnValue(null);
  qualityMocks.normalizeQualityForSource.mockImplementation((_platform: string, q: string) => q);
  qualityMocks.sourcePlayQualityOf.mockReturnValue("320");
  qualityMocks.resolvePlayUrlWithFallback.mockResolvedValue({
    url: "https://cdn.example/song.mp3",
    quality: "320",
  });
  usePlayerStore.setState({
    state: null,
    positionMs: 0,
    durationMs: 0,
    bufferedMs: 0,
    queue: [],
    queueIndex: null,
    pendingSeekMs: null,
    pendingSeekAt: 0,
  });
  useRadioStore.setState({
    origin: "app",
    active: false,
    queueClaimed: false,
    queueRevision: null,
    restorePlayMode: null,
    stash: null,
    loading: false,
    error: null,
    taste: "heart",
    seed: null,
    usedKeys: new Set<string>(),
    pool: [],
    disliked: [],
    profile: null,
    quality: undefined,
    savedKeys: new Set<string>(),
    playedKeys: new Set<string>(),
    exhausted: false,
  });
});

describe("退出 FM 恢复原会话的代次防护（C03）", () => {
  it("恢复预约期间用户点了新歌：不提交旧列表，也不 seek/pause 新歌", async () => {
    let release!: () => void;
    const reservation = new Promise<void>((resolve) => { release = resolve; });
    ipcMocks.beginPlayIntent.mockImplementationOnce(async () => {
      const ticket = ++nativeBoundary.ticket;
      await reservation;
      return ticket;
    });

    useRadioStore.setState({
      active: true,
      queueClaimed: true,
      stash: stashOf([oldOnline], 61_000, false),
    });
    useRadioStore.getState().stop();
    await flush();

    await usePlayerStore.getState().play(newChoice);
    expect(ipcMocks.playTrack).toHaveBeenCalledTimes(1);

    release();
    await flush();
    await flush();

    expect(ipcMocks.playQueue).not.toHaveBeenCalled();
    expect(ipcMocks.seek).not.toHaveBeenCalled();
    expect(ipcMocks.pause).not.toHaveBeenCalled();
    expect(nativeBoundary.committed).toEqual(new Set([2]));
    expect(qualityMocks.resolvePlayUrlWithFallback).not.toHaveBeenCalled();
  });

  it.each([false, true])("退出时原列表与进度一次恢复为暂停，不取链或先播后停（原播放态：%s）", async (playing) => {
    const target = { generation: 11, platform: "wyy" as const, id: oldOnline.id };
    ipcMocks.playQueue.mockImplementationOnce((_tracks: Track[], _index: number, ticket: number) => nativePlayReceipt(ticket, target));
    useRadioStore.setState({
      active: true,
      queueClaimed: true,
      stash: stashOf([oldOnline], 61_000, playing),
    });
    useRadioStore.getState().stop();
    await flush();
    await flush();

    expect(ipcMocks.playQueue).toHaveBeenCalledTimes(1);
    expect(ipcMocks.playQueue).toHaveBeenCalledWith([oldOnline], 0, 1, undefined, 61_000);
    expect(qualityMocks.resolvePlayUrlWithFallback).not.toHaveBeenCalled();
    expect(ipcMocks.seek).not.toHaveBeenCalled();
    expect(ipcMocks.pause).not.toHaveBeenCalled();
    expect(nativeBoundary.committed).toEqual(new Set([1]));
  });

  it("票据代次过期后，带票据的 seek/pause 都是空操作", async () => {
    const action = await usePlayerStore.getState().playQueue([newChoice], 0);
    expect(action).toEqual({ applied: true, ticket: expect.any(Number), target: null });

    // 更新的用户播放动作让旧票据作废
    await usePlayerStore.getState().play(newChoice);

    expect(await usePlayerStore.getState().seekTo(5_000, action.ticket)).toBe(false);
    expect(await usePlayerStore.getState().pauseForAction(action.ticket)).toBe(false);
    expect(ipcMocks.seek).not.toHaveBeenCalled();
    expect(ipcMocks.pause).not.toHaveBeenCalled();
  });

  it("Native 拒绝旧队列提交时不继续 seek/pause，即使 JS 票据尚未变化", async () => {
    ipcMocks.playQueue.mockImplementationOnce((_tracks: Track[], _index: number, ticket: number) => nativePlayReceipt(ticket, null, false));
    useRadioStore.setState({
      active: true,
      queueClaimed: true,
      stash: stashOf([oldOnline], 61_000, false),
    });

    useRadioStore.getState().stop();
    await flush();
    await flush();

    expect(ipcMocks.playQueue).toHaveBeenCalledTimes(1);
    expect(ipcMocks.seek).not.toHaveBeenCalled();
    expect(ipcMocks.pause).not.toHaveBeenCalled();
    expect(useRadioStore.getState().error).toBeNull();
  });

  it("恢复已发送但未提交时用户点了新歌：原生拒绝旧队列，前端不追加 seek/pause", async () => {
    let release!: () => void;
    const pendingCommit = new Promise<void>((resolve) => { release = resolve; });
    ipcMocks.playQueue.mockImplementationOnce(async (_tracks: Track[], _index: number, ticket: number) => {
      await pendingCommit;
      return nativePlayReceipt(ticket);
    });
    useRadioStore.setState({
      active: true,
      queueClaimed: true,
      stash: stashOf([oldOnline], 61_000, false),
    });

    useRadioStore.getState().stop();
    await flush();
    expect(ipcMocks.playQueue).toHaveBeenCalledWith([oldOnline], 0, 1, undefined, 61_000);
    await usePlayerStore.getState().play(newChoice);
    release();
    await flush();

    expect(ipcMocks.playQueue).toHaveBeenCalledTimes(1);
    expect(nativeBoundary.committed).toEqual(new Set([2]));
    expect(ipcMocks.seek).not.toHaveBeenCalled();
    expect(ipcMocks.pause).not.toHaveBeenCalled();
  });

  it("没有票据的旧调用仍按原样 seek/pause", async () => {
    usePlayerStore.setState({
      state: { playMode: "listLoop", status: "playing" } as unknown as PlaybackState,
    });
    expect(await usePlayerStore.getState().seekTo(1_234)).toBe(true);
    expect(await usePlayerStore.getState().pauseForAction()).toBe(true);
    expect(ipcMocks.seek).toHaveBeenCalledWith(1_234);
    expect(ipcMocks.pause).toHaveBeenCalledTimes(1);
  });

  it("队列接受但 Native 目标为空：恢复 fail closed，不再 legacy seek/pause", async () => {
    ipcMocks.playQueue.mockImplementationOnce((_tracks: Track[], _index: number, ticket: number) => nativePlayReceipt(ticket));
    useRadioStore.setState({
      active: true,
      queueClaimed: true,
      stash: stashOf([oldOnline], 61_000, false),
    });

    useRadioStore.getState().stop();
    await flush();
    await flush();

    expect(ipcMocks.playQueue).toHaveBeenCalledTimes(1);
    expect(ipcMocks.seek).not.toHaveBeenCalled();
    expect(ipcMocks.pause).not.toHaveBeenCalled();
    expect(useRadioStore.getState().error).toBeNull();
  });

  it("带票据但没有 Native 目标的 seek/pause fail closed，不落到当前歌上", async () => {
    ipcMocks.playQueue.mockImplementationOnce((_tracks: Track[], _index: number, ticket: number) => nativePlayReceipt(ticket));
    const action = await usePlayerStore.getState().playQueue([newChoice], 0);
    // 当前在播的是用户新点的歌
    usePlayerStore.setState({ positionMs: 2_000 });

    expect(await usePlayerStore.getState().seekTo(5_000, action.ticket)).toBe(false);
    expect(await usePlayerStore.getState().pauseForAction(action.ticket)).toBe(false);
    expect(ipcMocks.seek).not.toHaveBeenCalled();
    expect(ipcMocks.pause).not.toHaveBeenCalled();
    expect(usePlayerStore.getState().positionMs).toBe(2_000);

    // 手动调用（无票据）仍保持旧的乐观 seek / 无条件 pause
    expect(await usePlayerStore.getState().seekTo(1_234)).toBe(true);
    expect(await usePlayerStore.getState().pauseForAction()).toBe(true);
    expect(ipcMocks.seek).toHaveBeenCalledWith(1_234);
    expect(ipcMocks.pause).toHaveBeenCalledTimes(1);
  });
});
