import { t as translate } from "@/lib/i18n";
/**
 * 私人 FM 的状态机（A7，对照分析文档 §4.7）。
 *
 * ## 和每日推荐的关系
 * 每日推荐是「一次生成 50 首 + 落缓存 + 可复现」，FM 是「一直听下去」。
 * 两者共用同一套画像（`loadPreference()`）与打分引擎（`recommend-rank.ts`），
 * 区别只在**取数节奏**：FM 每次补 `RADIO_BATCH` 首，靠 `usedKeys` 保证一轮里不重复。
 *
 * ## 队列放在哪
 * FM 的"接下来几首"就是播放器队列本身 —— 不另建一个影子队列，否则「下一首」
 * 按钮、双击播放、队列面板三处会各说各话。所以：
 * - 第一批 `player.playQueue(batch, 0)` —— 从头播；
 * - 后续批次 `ipc.queueAppend(batch)` —— **追加到队尾，不打断当前曲目**，
 *   同时这条 IPC 会让 Rust 侧的播放队列与前端 store 同步（播放器自己不会
 *   在末尾停下，切歌行为与普通队列完全一致）。
 *
 * 进 FM 之前正在放的那份播放列表会被整份抄进 `stash`（曲目 + 序号 + 播放位置 +
 * 播放/暂停），用户点「停止 FM」时按原样放回去 —— 对齐网易云：退出 FM 仍能接着放
 * 原来的播放列表。让位退出（用户自己换了队列）不还原：那是用户的选择。
 *
 * ## 队列归属（queueClaimed）
 * 只有 `playQueue(batch, 0)` 真正落地（整队替换成功）FM 才算"持有"这个队列：
 * `queueClaimed` 记这一点，`tick()`/`ensure()`/`refill()` 都会先核对当前播放器
 * 队列是否还是 FM 推过的那批（每首的 key 都在 `usedKeys` 里）。用户双击别的
 * 歌单、「下一首播放」插了外曲或清空队列 → FM 主动让位（stop），绝不往别人
 * 家的队列里追加推荐歌。补歌心跳挂在 AppShell 而不在页面：见 useRadioRefill。
 *
 * ## 播放模式
 * FM 的语义是「沿队列顺序一直听下去」：随机 / 单曲循环模式下「下一首」会跳到队列里
 * 任意一首，页面上的「接下来」当场换成另一批（用户反馈「和之前的展示毫无关系」）。
 * 所以 FM 持有队列期间强制 `listLoop`，并把用户原来的模式记在 `restorePlayMode`，
 * 停止或让位时还回去。
 */

import { create } from "zustand";
import type { DailyTaste, StyleProfile, TrackQuality } from "@/lib/recommend-types";
import type { PlaybackState, Track } from "@/types";
import { trackKey } from "@/lib/text";
import { registerFmNext } from "@/lib/fm-navigation";
import { readLiveFmSession, readResumeFlag, readResumeStash, writeLiveFmSession, writeResumeFlag, writeResumeStash } from "@/lib/fm-resume-flag";
import { loadPreference } from "@/lib/daily-recommend";
import {
  buildRadioBatch,
  markUsed,
  RADIO_BATCH,
  seedLane,
  sessionVariant,
  shouldRefill,
} from "@/lib/radio-queue";
import * as ipc from "@/services/ipc";
import {
  abandonPreparedPlayAction, bindPreparedPlayDependency, capturePauseGeneration, capturePlayActionGeneration, isPlayActionCurrent, isPreparedPlayActionCurrent,
  reservePlayAction, usePlayerStore, type PlayActionResult, type PreparedPlayAction,
} from "@/stores/player";
import { isSessionValid, useAuthStore } from "@/stores/auth";
import {
  resolveRecommendationOrigin,
  useRecommendationSourceStore,
  type RecommendationOrigin,
} from "@/stores/recommendation-source";
import {
  enabledServerRecommendPlatforms,
  fetchServerFmBatch,
  generateRecommendUuid,
  getActivePlayAttribution,
  setActivePlayAttribution,
  syncServerRecommendPreference,
} from "@/lib/server-recommend";
import { deriveAccountId, useSongStyleStore } from "@/stores/song-style";
import { canReadServerRecommendations, canShowServerRecommendations } from "@/lib/recommend-permissions";
import { accountRecommendationContextIsCurrent, fetchAccountRecommendation, getAccountRecommendationContext, onAccountRecommendationContextChange, type AccountRecommendationContext, type AccountRecommendationPage } from "@/lib/account-recommendation";
import { safeAccountRecommendationError } from "@/lib/account-recommendation-error";
import type { AccountFmSelection } from "@/types";
import { useSourceRegistryStore } from "@/stores/sourceRegistry";
import { readAccountFmSelection, resolveAccountFmSelection, saveAccountFmSelection } from "@/lib/account-fm-selection";

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** 按 `trackKey` 去重，保留先出现的 */
function dedupe(tracks: Track[]): Track[] {
  const seen = new Set<string>();
  const out: Track[] = [];
  for (const track of tracks) {
    if (!track?.id || !track.title) continue;
    const key = trackKey(track);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(track);
  }
  return out;
}

/** FM 是否仍持有当前播放器队列：队列非空，且每一首都是 FM 自己推过的（key ∈ usedKeys） */
function queueBelongsToRadio(queue: Track[], usedKeys: Set<string>): boolean {
  if (queue.length === 0) return false;
  return queue.every((track) => usedKeys.has(trackKey(track)));
}

const LAST_SESSION_KEY = "quietmusic.fm.lastSessionKeys";

function readLastSessionKeys(): string[] {
  try {
    const raw = window.localStorage.getItem(LAST_SESSION_KEY);
    if (raw === null) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === "string" && item !== "");
  } catch {
    // 读不出来（隐私模式 / 已被清掉 / 存的是坏数据）就当没有：只是少一次避让，不是错误
    return [];
  }
}

function writeLastSessionKeys(keys: string[]): void {
  try {
    window.localStorage.setItem(LAST_SESSION_KEY, JSON.stringify(keys));
  } catch {
    // 写不进去也无碍：下一次最多是「没避开」，不会打断 FM
  }
}

/** 没有任何收听行为时的空画像：引擎照常能跑，只是所有特征都不命中 */
const EMPTY_PROFILE: StyleProfile = {
  langs: {},
  bands: {},
  mainLang: "und",
  mainBand: "normal",
  singers: {},
  albums: {},
  tags: [],
  sampleSize: 0,
};

async function loadRadioLibrary(current: () => boolean) {
  const [pref, locals] = await Promise.all([
    loadPreference(), ipc.getLocalTracks().catch(() => [] as Track[]),
  ]);
  if (!current()) return null;
  const pool = dedupe([...locals, ...pref.favoriteTracks, ...pref.playlistTracks, ...pref.recentTracks]);
  const disliked = pool.length ? await ipc.checkDisliked(pool).catch(() => pool.map(() => false)) : [];
  if (!current()) return null;
  return {
    pool, disliked, profile: pref.style ?? EMPTY_PROFILE, quality: pref.qualities,
    savedKeys: new Set(pref.favoriteTracks.map(trackKey)),
    playedKeys: new Set((pref.topTracks ?? []).map(item => trackKey(item.track))),
  };
}

/**
 * 进入 FM 前正在播放的东西：FM 只是「接管」播放器队列，退出时要原样还回去
 * （对齐网易云：退出 FM 后还能接着放原来的播放列表，曲目、播放位置、
 * 暂停状态都不变）。
 */
export interface RadioStash {
  /** 被接管那一刻的播放列表 */
  queue: Track[];
  /** 当时放到第几首 */
  index: number;
  /** 当时的播放位置（毫秒） */
  positionMs: number;
  /** 当时是否正在播放：不是的话，恢复后保持暂停 */
  playing: boolean;
}

/** 校验重启续播时从本地存储读回的原列表快照；不可用就当没有原列表。 */
function parseResumeStash(value: unknown): RadioStash | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Partial<RadioStash>;
  if (!Array.isArray(raw.queue) || raw.queue.length === 0) return null;
  const queue = raw.queue as Track[];
  const index = typeof raw.index === "number" && Number.isSafeInteger(raw.index)
    ? Math.min(Math.max(0, raw.index), queue.length - 1)
    : 0;
  const positionMs = typeof raw.positionMs === "number" && Number.isFinite(raw.positionMs)
    ? Math.max(0, Math.round(raw.positionMs))
    : 0;
  return { queue, index, positionMs, playing: raw.playing === true };
}

interface RadioStore {
  origin: RecommendationOrigin;
  /** Safe, acknowledged account metadata only; no credential records. */
  account: AccountRecommendationContext | null;
  receivedCount: number;
  serverRecommendationId: string | null;
  serverExcludeSongIds: string[];
  accountSelection?: AccountFmSelection;
  selectionRevision: number;
  changeSelection: (selection: AccountFmSelection) => Promise<void>;
  accountCursor?: string;
  queueRevision: number | null;
  accountFailureCount: number;
  retryAt: number;
  /** 是否正在 FM 模式（用户停止、或队列被换走让位后变 false） */
  active: boolean;
  /** playQueue 整队替换落地后才 true：FM 持有当前播放器队列的凭证 */
  queueClaimed: boolean;
  /**
   * FM 开始时用户原本的播放模式（`random` / `oneLoop`）：FM 期间强制顺序播放，
   * 停止或让位时把这个模式还回去；本来就是 `listLoop` 时为 null
   */
  restorePlayMode: PlaybackState["playMode"] | null;
  /**
   * 进入 FM 那一刻抄下来的原播放列表：退出 FM（`stop`）时放回去。
   * 让位退出（用户自己换了队列）不会还原 —— 那是用户的选择，不该被我们改回去。
   */
  stash: RadioStash | null;
  restoring: boolean;
  loading: boolean;
  error: string | null;
  /** 用户选的口味档 */
  taste: DailyTaste;
  /** 本次 FM 的种子（当前播放/右键"以此曲为种子"时传入） */
  seed: Track | null;
  /** 本轮已经排过的键：跨批次硬去重 */
  usedKeys: Set<string>;
  /** 候选池与同序屏蔽标记 —— 补歌复用，避免每批都重读曲库 */
  pool: Track[];
  disliked: boolean[];
  profile: StyleProfile | null;
  quality?: Map<string, TrackQuality>;
  savedKeys: Set<string>;
  playedKeys: Set<string>;
  /** 曲库/收藏/歌单全被排空：不再自动补 */
  exhausted: boolean;

  start: (seed?: Track | null, options?: { resumeStash?: unknown }) => Promise<void>;
  /**
   * 退出 FM。`restoreOriginal` 为真（默认，用户点「停止 FM」）时把进入前抄下来的
   * 播放列表放回去；让位退出（队列被用户换走）时传 false，只清状态不动播放器。
   */
  stop: (restoreOriginal?: boolean) => void;
  setTaste: (taste: DailyTaste) => void;
  /** 补充后续推荐，不替换当前歌曲。 */
  refill: (count?: number) => Promise<void>;
  next: () => Promise<void>;
  advancing: boolean;
  /** 不喜欢当前这首：落屏蔽规则 + 立刻补一首顶上 */
  dislike: (track: Track) => Promise<void>;
  /** 播放器队列余量不足时补一批；先核对 FM 是否仍持有队列（tick 的实际执行者） */
  ensure: (remaining: number) => Promise<void>;
  /** 全局心跳（AppShell 的 useRadioRefill 每秒调一次）：读播放器余量并按需补歌 */
  tick: () => Promise<void>;
}

async function restoreStash(
  stash: RadioStash,
  set: (patch: Partial<RadioStore>) => void,
  owner?: { revision: number; isCurrent: () => boolean; signal: AbortSignal },
): Promise<void> {
  try {
    const player = usePlayerStore.getState();
    await player.playQueue(stash.queue, stash.index, undefined,
      owner?.isCurrent, owner?.signal, owner?.revision, stash.positionMs);
  } catch (err) {
    if (owner?.isCurrent() !== false) set({ error: `恢复原播放列表失败：${errMsg(err)}` });
  }
}

// Every explicit start/stop owns a generation; old awaits cannot revive its state.
async function pullAccountRadioBatch(
  account: AccountRecommendationContext,
  usedKeys: ReadonlySet<string>,
  isCurrent: () => boolean,
  cursor?: string,
  selection?: AccountFmSelection,
): Promise<{ page: AccountRecommendationPage; batch: Track[] } | null> {
  for (let pull = 0; pull < 3; pull += 1) {
    if (!isCurrent()) return null;
    const page = await fetchAccountRecommendation(account, cursor, selection);
    if (!isCurrent()) return null;
    const batch = dedupe(page.tracks).filter(track => !usedKeys.has(trackKey(track)));
    if (batch.length > 0 || page.exhausted || pull === 2) return { page, batch };
    cursor = page.cursor;
  }
  return null;
}

let radioSession = 0;
let pendingRefill: { session: number; task: Promise<void> } | null = null;
let pendingServerFmRequest: {
  session: number;
  request: NonNullable<Parameters<typeof fetchServerFmBatch>[0]>;
} | null = null;
let pendingStartAction: PreparedPlayAction | null = null;
let pendingStartAbort: AbortController | null = null;
let pendingAppendAbort: AbortController | null = null;
let pendingRestoreAbort: AbortController | null = null;
let pendingFmRestoreAbort: AbortController | null = null;
let accountQueueActionTicket: number | null = null;
let restoreGeneration = 0;

export const FM_RESTORE_TIMEOUT_MS = 15_000;

export function radioOwnsQueue(state: Pick<RadioStore, "active" | "queueClaimed">): boolean {
  return state.active && state.queueClaimed;
}

export function beginFmRestore(controller = new AbortController()): () => void {
  pendingFmRestoreAbort?.abort();
  const generation = ++restoreGeneration;
  if (controller.signal.aborted) return () => {};
  pendingFmRestoreAbort = controller;
  let finished = false;
  const finish = (): void => {
    if (finished) return;
    finished = true;
    clearTimeout(timer);
    controller.signal.removeEventListener("abort", finish);
    if (pendingFmRestoreAbort === controller) pendingFmRestoreAbort = null;
    if (generation === restoreGeneration) useRadioStore.setState({ restoring: false });
  };
  const timer = setTimeout(() => {
    if (pendingFmRestoreAbort !== controller) return;
    useRadioStore.getState().stop(false);
    useRadioStore.setState({ error: translate("listening.fm.restoreTimeout") });
  }, FM_RESTORE_TIMEOUT_MS);
  controller.signal.addEventListener("abort", finish, { once: true });
  useRadioStore.setState({ restoring: true, error: null });
  return finish;
}

export const useRadioStore = create<RadioStore>((set, get) => ({
  origin: "app",
  account: null,
  receivedCount: 0,
  serverRecommendationId: null,
  serverExcludeSongIds: [],
  selectionRevision: 0,
  accountSelection: undefined,
  accountCursor: undefined,
  queueRevision: null,
  accountFailureCount: 0,
  retryAt: 0,
  active: false,
  queueClaimed: false,
  restorePlayMode: null,
  stash: null,
  restoring: false,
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
  advancing: false,

  start: async (seed = null, options) => {
    if (get().loading) return;
    pendingFmRestoreAbort?.abort();
    const resumeStash = options && "resumeStash" in options ? parseResumeStash(options.resumeStash) : undefined;
    // 新一轮 FM 开始前先清续播标记：本轮成功接管队列后才重新置位；失败
    // （含「FM 进行中重新开始但没成」的让位）不会留下过期标记误导下次启动
    writeResumeFlag(false);
    const session = ++radioSession;
    pendingServerFmRequest = null;
    pendingRestoreAbort?.abort();
    pendingRestoreAbort = null;
    accountQueueActionTicket = null;
    const abortController = new AbortController();
    pendingStartAbort?.abort();
    pendingStartAbort = abortController;
    // reservePlayAction increments the JS generation synchronously at the original click.
    const actionPromise = reservePlayAction();
    const pauseGeneration = capturePauseGeneration();
    let action: PreparedPlayAction | null = null;
    let consumed = false;
    const current = (): boolean => session === radioSession && pauseGeneration === capturePauseGeneration()
      && !abortController.signal.aborted && (!action || consumed || isPreparedPlayActionCurrent(action));
    const playBatch = async (tracks: Track[], providerCurrent: () => boolean = () => true): Promise<PlayActionResult | null> => {
      if (!action || !current() || !providerCurrent()) return null;
      const dependency = Promise.resolve();
      if (!bindPreparedPlayDependency(action, dependency)) return null;
      consumed = true;
      if (pendingStartAction === action) pendingStartAction = null;
      return usePlayerStore.getState().playQueue(tracks, 0, dependency, () => current() && providerCurrent(), abortController.signal);
    };
    set({ loading: true, restoring: false, advancing: false, error: null, exhausted: false, seed, accountFailureCount: 0, retryAt: 0 });
    try {
      action = await actionPromise;
      if (!current()) return;
      if (!action) {
        set({ loading: false, active: false, queueClaimed: false, error: "播放意图未取得有效回执，FM 未接管队列。" });
        return;
      }
      pendingStartAction = action;
      await useRecommendationSourceStore.getState().load();
      if (!current()) return;
      const selection = useRecommendationSourceStore.getState().fm;
      const auth = useAuthStore.getState();
      const effectiveOrigin = resolveRecommendationOrigin(
        selection.origin,
        canShowServerRecommendations(useSongStyleStore.getState().styleAnalysisEnabled),
      );
      set({ origin: effectiveOrigin });
      if (effectiveOrigin === "account") {
        try {
          const account = await getAccountRecommendationContext("fm");
          if (!current()) return;
          const accountSelection = readAccountFmSelection(account.sourceId, account.accountFmOptions);
          set({ account, accountSelection });
          const pulled = await pullAccountRadioBatch(account, new Set(), current, undefined, accountSelection);
          if (!pulled || !current() || !accountRecommendationContextIsCurrent(account)) return;
          const { page, batch } = pulled;
          if (batch.length === 0) {
            set({ active: false, queueClaimed: false, loading: false, exhausted: page.exhausted,
              error: "平台本次没有返回 FM 歌曲，未使用应用曲库替补。" });
            return;
          }
          const before = usePlayerStore.getState();
          const stash = get().queueClaimed ? get().stash : resumeStash !== undefined ? resumeStash : before.queue.length > 0 ? {
            queue: [...before.queue], index: Math.min(Math.max(0, before.queueIndex ?? 0), before.queue.length - 1),
            positionMs: Math.max(0, Math.round(before.positionMs)), playing: before.state?.status === "playing",
          } : null;
          const receipt = await playBatch(batch, () => accountRecommendationContextIsCurrent(account));
          if (!current() || !accountRecommendationContextIsCurrent(account)) return;
          if (!receipt?.applied || typeof receipt.queueRevision !== "number" || !Number.isSafeInteger(receipt.queueRevision) || receipt.queueRevision < 1) {
            set({ active: false, queueClaimed: false, loading: false, error: "未取得可验证的播放队列回执，FM 未接管队列。" });
            return;
          }
          accountQueueActionTicket = receipt.ticket;
          const usedKeys = new Set<string>();
          markUsed(usedKeys, batch);
          const currentMode = usePlayerStore.getState().state?.playMode ?? "listLoop";
          const restorePlayMode = currentMode === "listLoop" ? get().restorePlayMode : currentMode;
          if (currentMode !== "listLoop") void ipc.setPlayMode("listLoop").catch(() => undefined);
          set({ active: true, queueClaimed: true, loading: false, account, stash, restorePlayMode, usedKeys,
            receivedCount: batch.length, accountCursor: page.cursor, queueRevision: receipt.queueRevision,
            exhausted: page.exhausted, pool: [], disliked: [], profile: null, quality: undefined,
            savedKeys: new Set(), playedKeys: new Set() });
          writeResumeStash(stash);
          writeResumeFlag(true);
        } catch (error) {
          if (current()) set({ active: false, queueClaimed: false, loading: false, error: safeAccountRecommendationError(error).message });
        }
        return;
      }
      if (effectiveOrigin === "server") {
        if (!isSessionValid(auth.session)) {
          set({ active: false, queueClaimed: false, loading: false, error: translate("serverRecommend.fm.loginRequired") });
          return;
        }
        try {
          const payload = await fetchServerFmBatch({
            taste: get().taste,
            limit: RADIO_BATCH,
            excludeSongIds: [],
          });
          if (!current()) return;
          const batch = dedupe(payload.tracks);
          if (batch.length === 0) {
            set({
              active: false,
              queueClaimed: false,
              loading: false,
              exhausted: true,
              error: translate("serverRecommend.fm.empty"),
            });
            return;
          }
          const before = usePlayerStore.getState();
          const stash = get().queueClaimed ? get().stash : resumeStash !== undefined ? resumeStash : before.queue.length > 0 ? {
            queue: [...before.queue], index: Math.min(Math.max(0, before.queueIndex ?? 0), before.queue.length - 1),
            positionMs: Math.max(0, Math.round(before.positionMs)), playing: before.state?.status === "playing",
          } : null;
          const recommendationId = payload.recommendationId || null;
          setActivePlayAttribution("fm", recommendationId);
          const receipt = await playBatch(batch);
          if (!current()) return;
          if (!receipt?.applied) {
            set({ active: false, queueClaimed: false, loading: false, error: translate("serverRecommend.fm.queueNotApplied") });
            return;
          }
          const usedKeys = new Set<string>();
          markUsed(usedKeys, batch);
          const currentMode = usePlayerStore.getState().state?.playMode ?? "listLoop";
          const restorePlayMode = currentMode === "listLoop" ? get().restorePlayMode : currentMode;
          if (currentMode !== "listLoop") void ipc.setPlayMode("listLoop").catch(() => undefined);
          const queueRevision = typeof receipt.queueRevision === "number" && Number.isSafeInteger(receipt.queueRevision) && receipt.queueRevision >= 1
            ? receipt.queueRevision
            : null;
          set({
            active: true,
            queueClaimed: true,
            loading: false,
            account: null,
            stash,
            restorePlayMode,
            usedKeys,
            receivedCount: batch.length,
            serverRecommendationId: recommendationId,
            serverExcludeSongIds: payload.songIds.slice(-200),
            queueRevision,
            exhausted: false,
            pool: [],
            disliked: [],
            profile: null,
            quality: undefined,
            savedKeys: new Set(),
            playedKeys: new Set(),
          });
          writeResumeStash(stash);
          writeResumeFlag(true);
        } catch (error) {
          if (current()) set({ active: false, queueClaimed: false, loading: false, error: errMsg(error) });
        }
        return;
      }
      const library = await loadRadioLibrary(current);
      if (!library || !current()) return;
      const { pool, disliked, profile, quality, savedKeys, playedKeys } = library;
      if (pool.length === 0) {
        set({ loading: false, active: false, error: "暂无可推荐的歌曲，先收藏或播放一些音乐，也可以添加本地歌曲。" });
        return;
      }
      const usedKeys = new Set<string>();
      // 种子车道先占位：同歌手/同专辑的 3 首排在最前，其余名额交给引擎
      const lane = seedLane(pool, seed);
      markUsed(usedKeys, lane);
      // 上一轮会话排过的键：这一次整批避开它们。引擎排序是确定性的，只换种子
      // 还不足以让两次会话不同（用户反馈「每次重新打开 FM 播放的歌曲全都一模一样」）
      const avoidKeys = readLastSessionKeys();
      const rest = buildRadioBatch({
        pool,
        profile,
        taste: get().taste,
        usedKeys,
        disliked,
        playedKeys,
        savedKeys,
        quality,
        count: Math.max(1, RADIO_BATCH - lane.length),
        // 会话种子：不加这一行的话，同一份画像 + 同一个池子每次开始都会挑出
        // 一模一样的第一首和同一批队列（用户反馈「每次开始都是这一首歌」）
        variant: sessionVariant(),
        avoidKeys,
      });
      const batch = [...lane, ...rest];
      if (batch.length === 0) {
        set({ loading: false, active: false, error: "曲库里的歌都被筛掉了，试试放宽屏蔽列表" });
        return;
      }
      // 进入 FM 前把用户原来的播放列表整份抄下来：FM 只是「接管」播放器队列，
      // 退出（停止 FM）时要原样还回去 —— 对齐网易云，退出 FM 仍能接着放原列表。
      // 已经在 FM 里（queueClaimed）时不再抄一次，否则会把 FM 队列当成「原列表」。
      let stash = get().stash;
      let queueRevision: number | null = null;
      const before = usePlayerStore.getState();
      if (!get().queueClaimed && resumeStash !== undefined) {
        stash = resumeStash;
      } else if (!get().queueClaimed && before.queue.length > 0) {
        stash = {
          queue: [...before.queue],
          index: Math.min(Math.max(0, before.queueIndex ?? 0), before.queue.length - 1),
          positionMs: Math.max(0, Math.round(before.positionMs)),
          playing: before.state?.status === "playing",
        };
      }
      try {
        // 等 playQueue 真正落地（整队替换成功）才认领队列。整批撞上屏蔽列表
        // 被 Rust 滤光时会返回 Err("队列为空")：不接住这个 rejection 的话
        // active 还挂着 true，补歌会一直往旧队列里追加（2026-11-02 修复）。
        const receipt = await playBatch(batch);
        if (!current()) return;
        if (!receipt?.applied) {
          set({ loading: false, active: false, queueClaimed: false, error: "播放队列未接受 FM，本轮未接管队列。" });
          return;
        }
        queueRevision = receipt.queueRevision ?? null;
      } catch (err) {
        if (!current()) return;
        set({ loading: false, active: false, queueClaimed: false, error: errMsg(err) });
        return;
      }
      // 只有已接受的 Native 队列才计入本轮已用键和跨会话避让历史。
      markUsed(usedKeys, rest);
      writeLastSessionKeys(batch.map((track) => trackKey(track)));
      // FM 在随机 / 单曲循环模式下「下一首」会跳到队列里任意一首（页面上的
      // 「接下来」当场换成另一批，和刚看到的毫无关系）——用户反馈的就是这个。
      // 所以持有队列期间强制顺序播放，把用户原来的模式记下来，停止/让位时还回去。
      const currentMode = usePlayerStore.getState().state?.playMode ?? "listLoop";
      const restorePlayMode = currentMode === "listLoop" ? get().restorePlayMode : currentMode;
      if (currentMode !== "listLoop") {
        void ipc.setPlayMode("listLoop").catch(() => {
          // 切模式失败不该让 FM 起不来：最坏这次仍按用户原来的模式走
        });
      }
      set({
        loading: false,
        active: true,
        queueClaimed: true,
        queueRevision,
        restorePlayMode,
        stash,
        usedKeys,
        ...library,
        exhausted: false,
      });
      writeResumeStash(stash);
      writeResumeFlag(true);
    } catch (err) {
      if (current()) set({ loading: false, active: false, queueClaimed: false, error: errMsg(err) });
    } finally {
      const stillCurrent = current();
      if (pendingStartAction === action) pendingStartAction = null;
      if (pendingStartAbort === abortController) pendingStartAbort = null;
      if (action && !consumed) abandonPreparedPlayAction(action);
      if (session === radioSession && !stillCurrent) get().stop(false);
      if (session === radioSession && get().loading) set({ loading: false });
    }
  },

  stop: (restoreOriginal = true) => {
    pendingFmRestoreAbort?.abort();
    radioSession += 1;
    pendingServerFmRequest = null;
    pendingRestoreAbort?.abort();
    pendingRestoreAbort = null;
    pendingStartAbort?.abort();
    pendingStartAbort = null;
    pendingAppendAbort?.abort();
    pendingAppendAbort = null;
    if (pendingStartAction) abandonPreparedPlayAction(pendingStartAction);
    pendingStartAction = null;
    const { origin, restorePlayMode: restore, stash, queueRevision, queueClaimed } = get();
    const acceptedAction = accountQueueActionTicket;
    accountQueueActionTicket = null;
    set({
      origin: resolveRecommendationOrigin(
        useRecommendationSourceStore.getState().fm.origin,
        canShowServerRecommendations(useSongStyleStore.getState().styleAnalysisEnabled),
      ),
      active: false,
      queueClaimed: false,
      restorePlayMode: null,
      stash: null,
      restoring: false,
      loading: false,
      advancing: false,
      error: null,
      exhausted: false,
      seed: null,
      account: null,
      accountSelection: undefined,
      accountCursor: undefined,
      queueRevision: null,
      receivedCount: 0,
      serverRecommendationId: null,
      serverExcludeSongIds: [],
      accountFailureCount: 0,
      retryAt: 0,
      usedKeys: new Set(),
    });
    if (getActivePlayAttribution().playSource === "fm") {
      setActivePlayAttribution("other", null);
    }
    // 用户停止 FM / 队列让位：清除续播标记，下次启动不再自动进 FM
    writeResumeFlag(false);
    if (restore !== null) {
      // 把 FM 期间借走的播放模式还给用户：停 FM 只停「继续推歌」，
      // 不该顺手把「随机播放」这种个人设置也一起改掉
      void ipc.setPlayMode(restore).catch(() => {
        // 还原失败无碍播放；用户自己点一下模式按钮即可
      });
    }
    // 用户点「停止 FM」= 退出 FM：把进入前那份播放列表原样放回去
    if (restoreOriginal && queueClaimed) {
      const original = stash ?? { queue: [], index: 0, positionMs: 0, playing: false };
      if (origin === "account" &&
        (acceptedAction === null || !isPlayActionCurrent(acceptedAction) || queueRevision === null)) return;
      if (queueRevision !== null) {
        const stoppedSession = radioSession;
        const abortController = new AbortController();
        pendingRestoreAbort = abortController;
        // Native qualifies reservation without replacing pending B, then compares
        // this original owner again in the actual replacement commit. Never release
        // and read back a newer owner as permission to resurrect the stash.
        void restoreStash(original, set, {
          revision: queueRevision,
          isCurrent: () => stoppedSession === radioSession && !abortController.signal.aborted,
          signal: abortController.signal,
        }).finally(() => {
          if (pendingRestoreAbort === abortController) pendingRestoreAbort = null;
        });
        return;
      }
      void restoreStash(original, set);
    }
  },

  changeSelection: async (requested) => {
    if (get().loading) return;
    const source = useRecommendationSourceStore.getState().fm;
    if (source.origin !== "account") return;
    const options = useSourceRegistryStore.getState().sources.find(item => item.id === source.sourceId)?.accountFmOptions;
    const selection = resolveAccountFmSelection(options, requested);
    if (!selection) return;
    const state = get();
    if (!state.active || !state.queueClaimed) {
      saveAccountFmSelection(source.sourceId, selection);
      set({ selectionRevision: state.selectionRevision + 1 });
      return;
    }
    const account = state.account;
    const expectedRevision = state.queueRevision;
    const ownerTicket = capturePlayActionGeneration();
    if (!account || account.sourceId !== source.sourceId || expectedRevision === null ||
      !accountRecommendationContextIsCurrent(account) || !isPlayActionCurrent(ownerTicket) ||
      !queueBelongsToRadio(usePlayerStore.getState().queue, state.usedKeys)) { get().stop(false); return; }
    const selected = resolveAccountFmSelection(account.accountFmOptions, requested);
    if (!selected || (selected.mode === state.accountSelection?.mode && selected.scene === state.accountSelection?.scene)) return;
    const session = radioSession;
    const controller = new AbortController();
    pendingStartAbort = controller;
    let action: PreparedPlayAction | null = null;
    let reserving = false;
    let consumed = false;
    let commitAttempted = false;
    const current = (): boolean => session === radioSession && !controller.signal.aborted && get().active && get().queueClaimed &&
      get().account === account && get().queueRevision === expectedRevision && accountRecommendationContextIsCurrent(account) &&
      queueBelongsToRadio(usePlayerStore.getState().queue, state.usedKeys) &&
      (reserving ? !action || consumed || isPreparedPlayActionCurrent(action) : isPlayActionCurrent(ownerTicket));
    set({ loading: true, error: null });
    try {
      const pulled = await pullAccountRadioBatch(account, new Set(), current, undefined, selected);
      if (!pulled || !current()) return;
      const { page, batch } = pulled;
      if (!batch.length) { set({ error: translate("tools.fm.platformEmpty") }); return; }
      // Fetch failures leave the accepted queue's action current. Reserve only after
      // proving that no newer playback action or queue has superseded its owner.
      reserving = true;
      action = await reservePlayAction(expectedRevision);
      if (!action || !current()) { if (session === radioSession) get().stop(false); return; }
      pendingStartAction = action;
      const dependency = Promise.resolve();
      if (!bindPreparedPlayDependency(action, dependency)) return;
      consumed = true;
      commitAttempted = true;
      const receipt = await usePlayerStore.getState().playQueue(batch, 0, dependency,
        () => session === radioSession && !controller.signal.aborted && get().account === account &&
          accountRecommendationContextIsCurrent(account) && get().queueRevision === expectedRevision &&
          queueBelongsToRadio(usePlayerStore.getState().queue, state.usedKeys), controller.signal, expectedRevision);
      if (session !== radioSession || !accountRecommendationContextIsCurrent(account)) return;
      if (!isPlayActionCurrent(receipt.ticket)) { get().stop(false); return; }
      if (!receipt.applied || !Number.isSafeInteger(receipt.queueRevision) || (receipt.queueRevision ?? 0) < 1) { get().stop(false); return; }
      accountQueueActionTicket = receipt.ticket;
      const usedKeys = new Set<string>();
      markUsed(usedKeys, batch);
      saveAccountFmSelection(source.sourceId, selected);
      set({ accountSelection: selected, selectionRevision: state.selectionRevision + 1, usedKeys,
        receivedCount: batch.length, accountCursor: page.cursor, queueRevision: receipt.queueRevision,
        exhausted: page.exhausted, accountFailureCount: 0, retryAt: 0 });
    } catch (error) {
      if (session === radioSession && current()) {
        if (commitAttempted) get().stop(false);
        set({ error: safeAccountRecommendationError(error).message });
      }
    } finally {
      if (pendingStartAction === action) pendingStartAction = null;
      if (pendingStartAbort === controller) pendingStartAbort = null;
      if (action && !consumed) abandonPreparedPlayAction(action);
      if (session === radioSession && (!accountRecommendationContextIsCurrent(account) ||
        (!consumed && !current()))) get().stop(false);
      if (session === radioSession) set({ loading: false });
    }
  },

  setTaste: (taste) => {
    const effectiveOrigin = resolveRecommendationOrigin(
      useRecommendationSourceStore.getState().fm.origin,
      canShowServerRecommendations(useSongStyleStore.getState().styleAnalysisEnabled),
    );
    if (effectiveOrigin === "account" || get().taste === taste) return;
    pendingServerFmRequest = null;
    set({ taste });
    // 口味变了下一批就该按新口味排；已经在队列里的歌不动（不打断正在听的东西）
  },

  refill: (count = RADIO_BATCH) => {
    // A skip at the tail joins background supply instead of returning early on
    // `loading`. The session tag prevents an old request from blocking a new FM.
    if (pendingRefill?.session === radioSession) return pendingRefill.task;
    const session = radioSession;
    const task = (async () => {
      const state = get();
      if (!state.active || !state.queueClaimed || state.loading || state.exhausted) return;
      if (state.origin === "account") {
        const account = state.account;
        const expectedRevision = state.queueRevision;
        if (!account || !accountRecommendationContextIsCurrent(account) || expectedRevision === null || !Number.isSafeInteger(expectedRevision) || expectedRevision < 1) {
          get().stop(false);
          return;
        }
        if (!queueBelongsToRadio(usePlayerStore.getState().queue, state.usedKeys)) {
          get().stop(false);
          return;
        }
        if (Date.now() < state.retryAt) return;
        const session = radioSession;
        const controller = new AbortController();
        pendingAppendAbort?.abort();
        pendingAppendAbort = controller;
        const current = (): boolean => session === radioSession && !controller.signal.aborted && get().active && get().queueClaimed &&
          get().account === account && get().queueRevision === expectedRevision && accountRecommendationContextIsCurrent(account);
        set({ loading: true, error: null });
        let appendAttempted = false;
        try {
          const pulled = await pullAccountRadioBatch(account, state.usedKeys, current, state.accountCursor, state.accountSelection);
          if (!pulled || !current()) return;
          const { page, batch } = pulled;
          if (batch.length === 0) {
            // Empty/duplicate pulls cannot commit a cursor without an accepted queue mutation.
            set({ exhausted: true });
            return;
          }
          // The native compare-and-append is the authority even if the UI mirror is still old.
          if (!queueBelongsToRadio(usePlayerStore.getState().queue, state.usedKeys)) {
            get().stop(false);
            return;
          }
          appendAttempted = true;
          const receipt = await ipc.queueAppendIfCurrent(batch, expectedRevision, controller.signal);
          if (!current()) return;
          if (!receipt.applied || !Number.isSafeInteger(receipt.queueRevision) || receipt.queueRevision <= expectedRevision) {
            get().stop(false);
            return;
          }
          const usedKeys = new Set(state.usedKeys);
          markUsed(usedKeys, batch);
          set({ usedKeys, receivedCount: state.receivedCount + batch.length, queueRevision: receipt.queueRevision,
            accountCursor: page.cursor, exhausted: page.exhausted, accountFailureCount: 0, retryAt: 0 });
        } catch (error) {
          if (!current()) return;
          if (appendAttempted) {
            get().stop(false);
            set({ error: "无法验证本次队列追加回执，FM 已停止；请重新开始收听。" });
            return;
          }
          const failure = safeAccountRecommendationError(error);
          const failures = state.accountFailureCount + 1;
          const transient = failure.code === "NETWORK" || failure.code === "RATE_LIMIT" || failure.code === "UPSTREAM";
          if (!transient || failures >= 3) {
            get().stop(false);
            set({ error: failure.message });
          } else {
            const delay = Math.min(60_000, 5_000 * 2 ** (failures - 1));
            set({ error: failure.message, accountFailureCount: failures, retryAt: Date.now() + delay });
          }
        } finally {
          if (pendingAppendAbort === controller) pendingAppendAbort = null;
          if (session === radioSession && (get().account !== account || !accountRecommendationContextIsCurrent(account))) get().stop(false);
          if (session === radioSession) set({ loading: false });
        }
        return;
      }
      if (state.origin === "server") {
        const auth = useAuthStore.getState();
        if (
          !isSessionValid(auth.session) ||
          !canReadServerRecommendations(
            auth.session,
            auth.profile,
            useSongStyleStore.getState().styleAnalysisEnabled,
          )
        ) {
          get().stop(false);
          return;
        }
        if (!queueBelongsToRadio(usePlayerStore.getState().queue, state.usedKeys)) {
          get().stop(false);
          return;
        }
        if (Date.now() < state.retryAt) return;
        const currentSession = radioSession;
        const controller = new AbortController();
        pendingAppendAbort?.abort();
        pendingAppendAbort = controller;
        const current = (): boolean =>
          currentSession === radioSession &&
          !controller.signal.aborted &&
          get().active &&
          get().queueClaimed &&
          get().origin === "server" &&
          get().queueRevision === state.queueRevision;
        set({ loading: true, error: null });
        try {
          // A transport retry must replay the exact request accepted by Astral.
          // Capture platforms too: the installed source dictionary may change while waiting.
          if (pendingServerFmRequest?.session !== currentSession ||
              pendingServerFmRequest.request.taste !== state.taste) {
            pendingServerFmRequest = { session: currentSession, request: {
              requestId: generateRecommendUuid(),
              taste: state.taste,
              platforms: enabledServerRecommendPlatforms(),
              limit: Math.max(count, RADIO_BATCH),
              excludeSongIds: [...state.serverExcludeSongIds],
            } };
          }
          const payload = await fetchServerFmBatch(pendingServerFmRequest.request);
          if (!current()) return;
          pendingServerFmRequest = null;
          const batch = dedupe(payload.tracks).filter((track) => !state.usedKeys.has(trackKey(track)));
          if (batch.length === 0) {
            set({ exhausted: true, accountFailureCount: 0, retryAt: 0 });
            return;
          }
          if (!queueBelongsToRadio(usePlayerStore.getState().queue, state.usedKeys)) {
            get().stop(false);
            return;
          }
          let nextQueueRevision = state.queueRevision;
          if (state.queueRevision !== null) {
            const receipt = await ipc.queueAppendIfCurrent(batch, state.queueRevision, controller.signal);
            if (!current()) return;
            if (!receipt.applied || receipt.queueRevision <= state.queueRevision) {
              get().stop(false);
              return;
            }
            nextQueueRevision = receipt.queueRevision;
          } else {
            await ipc.queueAppend(batch);
            if (!current()) return;
          }
          const usedKeys = new Set(state.usedKeys);
          markUsed(usedKeys, batch);
          const mergedSongIds = Array.from(new Set([...state.serverExcludeSongIds, ...payload.songIds])).slice(-200);
          const nextRecommendationId = payload.recommendationId || state.serverRecommendationId;
          setActivePlayAttribution("fm", nextRecommendationId);
          set({
            usedKeys,
            receivedCount: state.receivedCount + batch.length,
            queueRevision: nextQueueRevision,
            serverRecommendationId: nextRecommendationId,
            serverExcludeSongIds: mergedSongIds,
            exhausted: false,
            accountFailureCount: 0,
            retryAt: 0,
          });
        } catch (error) {
          if (!current()) return;
          const failures = state.accountFailureCount + 1;
          if (failures >= 3) {
            set({ error: errMsg(error), accountFailureCount: failures, exhausted: true });
          } else {
            const delay = Math.min(60_000, 5_000 * 2 ** (failures - 1));
            set({ error: errMsg(error), accountFailureCount: failures, retryAt: Date.now() + delay });
          }
        } finally {
          if (pendingAppendAbort === controller) pendingAppendAbort = null;
          if (currentSession === radioSession) set({ loading: false });
        }
        return;
      }
      if (!state.profile) return;
      const session = radioSession;
      const current = (): boolean => session === radioSession && get().active && get().queueClaimed &&
        resolveRecommendationOrigin(
          useRecommendationSourceStore.getState().fm.origin,
          canShowServerRecommendations(useSongStyleStore.getState().styleAnalysisEnabled),
        ) === "app";
      // 队列被换走（双击别的歌单/清空队列/插了外曲）：FM 让位，绝不往别人的队列里追加。
      // 传 false：这是用户自己的选择，不要把我们抄下来的旧列表抢回去。
      if (!queueBelongsToRadio(usePlayerStore.getState().queue, state.usedKeys)) {
        get().stop(false);
        return;
      }
      set({ loading: true });
      try {
        const batch = buildRadioBatch({
          pool: state.pool,
          profile: state.profile,
          taste: state.taste,
          usedKeys: state.usedKeys,
          disliked: state.disliked,
          playedKeys: state.playedKeys,
          savedKeys: state.savedKeys,
          quality: state.quality,
          count,
          // 变体种子：同一次会话里同样一批候选也要能"换一批"
          variant: `${Date.now()}`,
        });
        if (batch.length === 0) {
          set({ loading: false, exhausted: true });
          return;
        }
        if (!current()) return;
        const revision = state.queueRevision;
        let queueRevision = revision;
        if (revision !== null) {
          const receipt = await ipc.queueAppendIfCurrent(batch, revision);
          if (!current()) return;
          if (!receipt.applied || receipt.queueRevision <= revision) { get().stop(false); return; }
          queueRevision = receipt.queueRevision;
        } else await ipc.queueAppend(batch);
        if (!current()) return;
        const usedKeys = new Set(get().usedKeys);
        markUsed(usedKeys, batch);
        set({ usedKeys, queueRevision });
      } catch (err) {
        if (current()) set({ error: errMsg(err) });
      } finally {
        if (current()) set({ loading: false });
      }
    })();
    const pending = { session, task };
    pendingRefill = pending;
    const clear = (): void => { if (pendingRefill === pending) pendingRefill = null; };
    void task.then(clear, clear);
    return task;
  },

  next: async () => {
    const state = get();
    if (!state.active || !state.queueClaimed || state.advancing) return;
    const session = radioSession;
    const intent = capturePlayActionGeneration();
    const pause = capturePauseGeneration();
    const before = usePlayerStore.getState();
    const index = before.queueIndex;
    const track = index === null ? undefined : before.queue[index];
    const current = (): boolean => session === radioSession && isPlayActionCurrent(intent) && pause === capturePauseGeneration() && get().active && get().queueClaimed;
    const sameTrack = (player: ReturnType<typeof usePlayerStore.getState>): boolean => {
      const latest = player.queue[player.queueIndex ?? -1];
      return player.queueIndex === index && !!track && !!latest && trackKey(track) === trackKey(latest);
    };
    set({ advancing: true });
    try {
      // The Native queue event may precede an append receipt. Join that receipt
      // before deciding that its new tracks belong to another queue.
      if (!queueBelongsToRadio(before.queue, state.usedKeys) && pendingRefill?.session === session) {
        await pendingRefill.task;
      }
      if (!current()) return;
      const player = usePlayerStore.getState();
      if (!queueBelongsToRadio(player.queue, get().usedKeys)) { get().stop(false); return; }
      if (!sameTrack(player)) return;
      if ((index ?? -1) >= player.queue.length - 1 && !get().exhausted) await get().refill();
      if (!current()) return;
      const latest = usePlayerStore.getState();
      if (!queueBelongsToRadio(latest.queue, get().usedKeys)) { get().stop(false); return; }
      if (!sameTrack(latest)) return;
      if (index === null || index >= latest.queue.length - 1) {
        set({ error: get().loading ? translate("tools.fm.preparingNext") : translate("tools.fm.noMore") });
        return;
      }
      set({ error: null });
      await latest.nextTrack(true);
    } catch (error) {
      if (session === radioSession) set({ error: errMsg(error) });
    } finally {
      if (session === radioSession) set({ advancing: false });
    }
  },

  dislike: async (track) => {
    const state = get();
    const effectiveOrigin = resolveRecommendationOrigin(
      useRecommendationSourceStore.getState().fm.origin,
      canShowServerRecommendations(useSongStyleStore.getState().styleAnalysisEnabled),
    );
    if (effectiveOrigin === "account") return;
    const session = radioSession;
    const current = (): boolean =>
      session === radioSession &&
      resolveRecommendationOrigin(
        useRecommendationSourceStore.getState().fm.origin,
        canShowServerRecommendations(useSongStyleStore.getState().styleAnalysisEnabled),
      ) === effectiveOrigin;
    try {
      await ipc.addDislikeSong(track);
    } catch (err) {
      // 屏蔽失败不该挡住切歌：把错误显示出来，但照常往下走
      if (!current()) return;
      set({ error: errMsg(err) });
    }
    void syncServerRecommendPreference(track, "block");
    if (!current()) return;
    // 池子里同键的候选就地标脏，下一批就不会再挑到它（Rust 侧 check_disliked 才是权威，
    // 这里只是让内存里的标记跟上，省掉一次整池重查）。键统一用 trackKey，
    // 与池子判定的口径一致 —— 双口径（歌名键）会让标记和判定对不上。
    const badKey = trackKey(track);
    if (effectiveOrigin === "app") {
      const disliked = state.pool.map((item, index) => {
        if (state.disliked[index] === true) return true;
        return trackKey(item) === badKey;
      });
      set({ disliked });
    }
    const player = usePlayerStore.getState();
    const currentTrack = player.queue[player.queueIndex ?? -1];
    if (currentTrack && trackKey(currentTrack) === badKey) await get().next();
    if (get().active && !get().exhausted) await get().refill(1);
  },

  ensure: async (remaining) => {
    const state = get();
    if (!state.active || !state.queueClaimed) return;
    // 归属核对必须排在补歌阈值之前：队列被换走时哪怕余量还很多（用户双击了
    // 自己的长歌单），FM 也要立刻让位。以前先看阈值，长队列一辈子触发不到这里，
    // queueClaimed 一直挂着，之后退出 FM 会把原列表盖到用户自己的队列上。
    // An account append can update the Native mirror before its receipt commits
    // usedKeys/cursor. Let that receipt settle ownership; Native still compares
    // the expected revision, and auth/provider revocation cancels immediately.
    if (state.loading) return;
    const player = usePlayerStore.getState();
    if (!queueBelongsToRadio(player.queue, state.usedKeys)) {
      // 同上：让位退出不还原原列表
      get().stop(false);
      return;
    }
    if (!shouldRefill(remaining)) return;
    await get().refill();
  },

  tick: async () => {
    const state = get();
    if (!state.active || !state.queueClaimed) return;
    const player = usePlayerStore.getState();
    const remaining = player.queue.length - (player.queueIndex ?? 0) - 1;
    await get().ensure(remaining);
  },
}));

useRadioStore.subscribe((state, previous) => {
  if (!state.active || !state.queueClaimed || (state.usedKeys === previous.usedKeys
    && state.exhausted === previous.exhausted && state.taste === previous.taste && previous.queueClaimed)) return;
  if (state.origin === "account" && (!state.account || state.queueRevision === null)) return;
  const owner = state.account;
  writeLiveFmSession({
    usedKeys: [...state.usedKeys], queueRevision: state.queueRevision, taste: state.taste, exhausted: state.exhausted, restorePlayMode: state.restorePlayMode,
    account: state.origin === "account" && owner && state.queueRevision !== null ? {
      sourceId: owner.sourceId, accountId: owner.accountId, accountSession: owner.accountSession,
      packVersion: owner.packVersion, cursor: state.accountCursor, receivedCount: state.receivedCount,
    } : null,
  });
});

export async function reconnectLiveFm(stillMounted: () => boolean, restoredQueueRevision?: number): Promise<void> {
  const saved = readLiveFmSession();
  const session = radioSession;
  const current = (): boolean => stillMounted() && session === radioSession && readResumeFlag()
    && !useRadioStore.getState().active && !useRadioStore.getState().loading;
  if (!current()) return;
  const queueRevision = restoredQueueRevision ?? saved?.queueRevision;
  if (queueRevision == null || !Number.isSafeInteger(queueRevision) || queueRevision < 1) { writeResumeFlag(false); return; }
  const usedKeys = new Set(saved?.usedKeys ?? usePlayerStore.getState().queue.map(trackKey));
  const ownsMirror = (): boolean => queueBelongsToRadio(usePlayerStore.getState().queue, usedKeys);
  if (!ownsMirror()) { writeResumeFlag(false); return; }
  await useRecommendationSourceStore.getState().load();
  if (!current()) return;
  const selection = useRecommendationSourceStore.getState().fm;
  const auth = useAuthStore.getState();
  const effectiveOrigin = resolveRecommendationOrigin(
    selection.origin,
    canShowServerRecommendations(useSongStyleStore.getState().styleAnalysisEnabled),
  );
  const sameNativeQueue = async (): Promise<boolean> => {
    const queue = await ipc.getQueue();
    if (!current()) return false;
    if (queue.queueRevision !== queueRevision || !ownsMirror() || !queueBelongsToRadio(queue.tracks, usedKeys)) {
      if (queue.queueRevision !== undefined) writeResumeFlag(false);
      return false;
    }
    return true;
  };
  const shared = { active: true, queueClaimed: true, restoring: false, usedKeys, queueRevision, stash: parseResumeStash(readResumeStash()),
    restorePlayMode: saved?.restorePlayMode ?? null, taste: saved?.taste ?? useRadioStore.getState().taste, exhausted: saved?.exhausted ?? false };
  if (effectiveOrigin === "account") {
    const owner = saved?.account;
    if (saved && (!owner || selection.sourceId !== owner.sourceId)) { writeResumeFlag(false); return; }
    let account: AccountRecommendationContext;
    try {
      account = await getAccountRecommendationContext("fm");
    } catch (error) {
      if (current()) useRadioStore.setState({ error: safeAccountRecommendationError(error).message });
      return;
    }
    if (!current() || !accountRecommendationContextIsCurrent(account)) return;
    if (owner && (account.accountId !== owner.accountId || account.accountSession !== owner.accountSession
      || account.packVersion !== owner.packVersion)) { writeResumeFlag(false); return; }
    if (!await sameNativeQueue() || !current() || !ownsMirror() || !accountRecommendationContextIsCurrent(account)) return;
    accountQueueActionTicket = capturePlayActionGeneration();
    useRadioStore.setState({ ...shared, origin: "account", account,
      accountSelection: readAccountFmSelection(account.sourceId, account.accountFmOptions),
      accountCursor: owner?.cursor, receivedCount: owner?.receivedCount ?? usedKeys.size });
  } else if (effectiveOrigin === "server") {
    if (saved?.account || !isSessionValid(auth.session)) { writeResumeFlag(false); return; }
    if (!await sameNativeQueue() || !current() || !ownsMirror()) return;
    setActivePlayAttribution("fm", null);
    useRadioStore.setState({
      ...shared,
      origin: "server",
      account: null,
      serverRecommendationId: null,
      serverExcludeSongIds: [],
      receivedCount: usedKeys.size,
      pool: [],
      disliked: [],
      profile: null,
      quality: undefined,
      savedKeys: new Set(),
      playedKeys: new Set(),
    });
  } else {
    if (saved?.account) { writeResumeFlag(false); return; }
    const library = await loadRadioLibrary(current);
    if (!library || !current()) return;
    if (!await sameNativeQueue() || !current() || !ownsMirror() || useRecommendationSourceStore.getState().fm !== selection) return;
    useRadioStore.setState({ ...shared, ...library, origin: "app", account: null });
  }
}

// Every main-window player.nextTrack entrance shares the FM supply guard.
registerFmNext(() => {
  const radio = useRadioStore.getState();
  return radio.active && radio.queueClaimed ? radio.next() : null;
});

// Selection changes are explicit relinquishment, not an invitation to restore or auto-start.
useRecommendationSourceStore.subscribe((state, previous) => {
  if (state.fmRevision === previous.fmRevision) return;
  useRadioStore.getState().stop(false);
});

useAuthStore.subscribe((state, previous) => {
  const radio = useRadioStore.getState();
  if (radio.origin !== "server" || (!radio.active && !radio.loading && pendingRestoreAbort === null)) return;
  if (state.session !== previous.session ||
      deriveAccountId(state.session, state.profile) !== deriveAccountId(previous.session, previous.profile) ||
      !isSessionValid(state.session) ||
      !canReadServerRecommendations(
        state.session,
        state.profile,
        useSongStyleStore.getState().styleAnalysisEnabled,
      )) {
    radio.stop(false);
  }
});

useSongStyleStore.subscribe((state, previous) => {
  if (state.styleAnalysisEnabled === previous.styleAnalysisEnabled || state.styleAnalysisEnabled) {
    return;
  }
  const radio = useRadioStore.getState();
  if (radio.origin !== "server" || (!radio.active && !radio.loading && pendingRestoreAbort === null)) {
    return;
  }
  radio.stop(false);
});

onAccountRecommendationContextChange((feature) => {
  if (feature !== undefined && feature !== "fm") return;
  const radio = useRadioStore.getState();
  if (radio.origin !== "account" || (!radio.active && !radio.loading && pendingRestoreAbort === null)) return;
  // The initial engine-ready notification may precede the first acknowledged context.
  // Auth/provider revocation cancels preparation and any still-pending owned restore.
  if (feature === "fm" || radio.account !== null || pendingRestoreAbort !== null) radio.stop(false);
});
