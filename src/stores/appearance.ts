import { create } from "zustand";
import { getAppearance, setAppearance } from "@/services/ipc";
import { normalizeFontStyle } from "@/lib/fonts";
import { createCustomPalette, normalizeCustomPalette } from "@/lib/skins";
import { DEFAULT_APPEARANCE, type AppearancePreference } from "@/types";

/**
 * 外观偏好全局状态（DESIGN §9.2 / R7）。
 * 唯一持久化位置是 SQLite settings 表（经 IPC），不用 localStorage，
 * 避免双份状态。启动时 load() 从库中读一次；之后内存为准、写库异步跟随。
 */

interface AppearanceStore {
  preference: AppearancePreference;
  /** 是否已完成首次从库中加载（避免默认值闪一下再跳变） */
  loaded: boolean;
  /**
   * 首次读取是否**成功**。false 表示当前 preference 只是默认值、
   * 并不代表库里的真实值 —— 此时绝不能把默认值写回去（会把用户已存的外观覆盖掉）。
   */
  loadOk: boolean;
  /** 写库失败的用户可读原因；null = 内存与库一致。设置页据此提示「未保存」。 */
  saveError: string | null;
  load: () => Promise<void>;
  update: (patch: Partial<AppearancePreference>) => Promise<void>;
  /** 手动重试落库（提示条上的「重试」） */
  retrySave: () => Promise<void>;
}

/**
 * 写库失败后的自动重试节奏（毫秒）。用完仍失败就停在「未保存」提示，
 * 交回给用户手动重试 —— 不无限重试，避免库长期不可用时刷屏/耗电。
 */
const RETRY_DELAYS_MS = [1_000, 3_000, 9_000];
/** 待落库的最新值（重试时写它，永远写"最后一次"而不是中间态） */
let pendingSave: AppearancePreference | null = null;
/** 写库串行链（见 flushSave）：保证同一时刻只有一趟 setAppearance 在飞 */
let saveChain: Promise<void> = Promise.resolve();
let retryTimer: number | null = null;
let retryIndex = 0;

function clearRetry(): void {
  if (retryTimer !== null) {
    window.clearTimeout(retryTimer);
    retryTimer = null;
  }
}

function mergeAppearance(
  base: Partial<AppearancePreference> | null | undefined,
  patch?: Partial<AppearancePreference>,
): AppearancePreference {
  const merged = { ...DEFAULT_APPEARANCE, ...base, ...patch };
  const customPalette = merged.customPalette == null
    ? undefined
    : normalizeCustomPalette(
        merged.customPalette,
        createCustomPalette(merged.skinId, merged.customColor),
      );
  return {
    ...merged,
    cardStyle: merged.cardStyle === "flat" ? "flat" : "outlined",
    accentStyle:
      merged.accentStyle === "mono" || merged.accentStyle === "crimson" || merged.accentStyle === "brass"
        ? merged.accentStyle
        : "skin",
    coverRadius: merged.coverRadius === "sharp" ? "sharp" : "soft",
    wallpaperOpacity:
      merged.wallpaperOpacity === "light" || merged.wallpaperOpacity === "strong"
        ? merged.wallpaperOpacity
        : "medium",
    customPalette,
    fontStyle: normalizeFontStyle(merged.fontStyle),
    customFontName: typeof merged.customFontName === "string" ? merged.customFontName : "",
  };
}

export const useAppearanceStore = create<AppearanceStore>()((set, get) => ({
  preference: DEFAULT_APPEARANCE,
  loaded: false,
  loadOk: false,
  saveError: null,
  load: async () => {
    try {
      const saved = await getAppearance();
      // 字段级合并：旧版本存档缺新字段时回落默认值
      set({ preference: mergeAppearance(saved), loaded: true, loadOk: true });
    } catch {
      // IPC 失败（如库未就绪）：保持默认值，但**标记未读到**，
      // 于是 update 不会拿默认值去覆盖库里的真实值（P2-8）。
      set({ loaded: true, loadOk: false });
    }
  },

  /**
   * 内存立即生效（交互不能等 IO），随后异步落库。
   * 失败不再静默吞掉：记 saveError 让设置页显示「未保存」，并按 RETRY_DELAYS_MS
   * 自动重试 —— 以前是「界面显示已生效、重启却回滚」，用户无从察觉（P2-8）。
   */
  update: async (patch) => {
    const next = mergeAppearance(get().preference, patch);
    set({ preference: next });

    // 从没成功读到过库里的值：先把真实值读回来再写，否则会用默认值覆盖用户设置。
    if (!get().loadOk) {
      try {
        const saved = await getAppearance();
        const merged = mergeAppearance(saved, patch);
        set({ preference: merged, loadOk: true });
        pendingSave = merged;
      } catch {
        set({
          saveError: "未能读取已保存的外观设置，已仅在本机界面生效（改动未写入数据库）",
        });
        return;
      }
    } else {
      pendingSave = next;
    }

    retryIndex = 0;
    clearRetry();
    await flushSave(set, get);
  },

  retrySave: async () => {
    if (pendingSave === null) {
      pendingSave = get().preference;
    }
    retryIndex = 0;
    clearRetry();
    await flushSave(set, get);
  },
}));

/**
 * 把 pendingSave 写库；失败则按 RETRY_DELAYS_MS 退避重试，用尽后留下 saveError。
 * 抽成函数是为了让 update / retrySave / 定时器三条路径共用同一套语义。
 */
function flushSave(
  set: (partial: Partial<AppearanceStore>) => void,
  get: () => AppearanceStore,
): Promise<void> {
  // 串行化：并发的 `setAppearance` 会互相超车——先发出的旧 payload 可能后落地，
  // 把用户刚改的最新值又覆盖回去（P1 缺陷，2026-10-29 修）。排成一条链之后，
  // 「最后一次改动的 payload 最后写库」与用户操作顺序一致。
  // 失败分支不复用链上的 reject：一条写失败不该让后续写入全部短路。
  saveChain = saveChain.then(
    () => doFlushSave(set, get),
    () => doFlushSave(set, get),
  );
  return saveChain;
}

/**
 * 真正写库的那一趟（串行链里的单次任务）。失败按 RETRY_DELAYS_MS 退避重试，
 * 用尽后留下 saveError。抽出来是为了让 update / retrySave / 定时器三条路径
 * 共用同一套语义，同时把「排队」与「写入」分开。
 */
async function doFlushSave(
  set: (partial: Partial<AppearanceStore>) => void,
  get: () => AppearanceStore,
): Promise<void> {
  const payload = pendingSave;
  if (payload === null) return;
  try {
    await setAppearance(payload);
    // 只清掉「自己这一版」：写库期间用户又改过时 pendingSave 已经换成新对象，
    // 那是还没落库的最新值 —— 以前无条件置 null，会把它连带清掉，排队的 flush
    // 看到 null 直接返回，界面新值、库里旧值，saveError 还是 null（C05）。
    retryIndex = 0;
    if (pendingSave === payload) pendingSave = null;
    set({ saveError: null });
  } catch (e: unknown) {
    const reason = e instanceof Error ? e.message : String(e);
    if (retryIndex < RETRY_DELAYS_MS.length) {
      const delay = RETRY_DELAYS_MS[retryIndex];
      retryIndex += 1;
      set({ saveError: `外观设置保存失败，正在重试（${retryIndex}/${RETRY_DELAYS_MS.length}）：${reason}` });
      clearRetry();
      retryTimer = window.setTimeout(() => {
        retryTimer = null;
        void flushSave(set, get);
      }, delay);
      return;
    }
    set({ saveError: `外观设置保存失败（已重试 ${RETRY_DELAYS_MS.length} 次），重启后会回滚：${reason}` });
  }
}
