import { create } from "zustand";
import { useMemo } from "react";
import { listen } from "@tauri-apps/api/event";
import type {
  RegistryQuality,
  RegistrySource,
  SourceQualityProfile,
} from "@/types";
import {
  DEFAULT_SEARCH_PAGE_MAX,
  fetchSourceQualityProfile,
  getSourceRegistry,
} from "@/source-scripts";
import { onEnginePhaseChange } from "@/source-engine/client";
import { useMusicSourceStore } from "@/stores/musicSource";
import {
  SOURCE_META_CHANGED_EVENT,
  SOURCE_PACK_CHANGED_EVENT,
} from "@/services/ipc";
import { SOURCE_PLAY_LOGIN_CHANGED_EVENT, sourceVipTierOf } from "@/lib/source-auth";
import {
  setSourceDownloadQuality,
  setSourcePlayQuality,
  sourceDownloadQualityOf,
  sourcePlayQualityOf,
} from "@/lib/source-quality";
import {
  policyOrder,
  readSourcePolicy,
  reconcileSourcePolicyCatalog,
  sourcePolicyError,
  sourcePolicySnapshot,
  SOURCE_POLICY_CHANGED_EVENT,
  type SourcePolicy,
} from "@/lib/source-policy";
import { defaultSourcePolicy, policySourceEnabled } from "@/lib/source-policy-model";

/**
 * 音源/音质注册表（数据包声明，宿主不内置清单）——DESIGN §6.2/§6.4。
 *
 * 数据包经 `__qtEntries.sourceRegistry()` 声明音源（id/名称/短名/色值，
 * 顺序即 UI 展示顺序）与音质档位；后续新增/下线音源、调整音质只需发新
 * 数据包。PC 的数据包在线安装（不随应用内置），清单随安装/升级的数据包
 * 版本变化；引擎未就绪或旧版包无该入口时列表为空且 ready=false，各页面
 * 选项为空、展示名兜底「未知」，本地音乐不受影响。
 *
 * 刷新时机：AppShell 挂载后 ensure()（幂等，成功过就不再请求）；引擎
 * phase 变为 ready（onEnginePhaseChange，含 error→ready 自愈）与播放包
 * 安装/切换触发的复位后由下次 ensure/refresh 兜住；数据包安装/启用/卸载/
 * 回滚（source-meta-changed）时**无论 ready 与否都强制 refresh**——注册表
 * 来自数据包，新包可能改功能面自述（如某源 latest 翻 true），不重取的话
 * 侧栏「每日新歌」这类入口要等重启才出现（2026-10-06 真机实测暴露）。
 * 注册表每次实际变化还会递增 generation 世代——常驻缓存页把它放进数据
 * effect 的依赖，装/卸/换包后页面旧数据自动清空重取（否则卸载包后首页
 * 仍残留旧包的榜单/歌单/新歌，因为那些 effect 只依赖 activeSourceId）。
 */
interface SourceRegistryStore {
  /** Full package catalog, including disabled sources for account management and saved-track labels. */
  catalog: RegistrySource[];
  policy: SourcePolicy;
  policySupported: boolean;
  /** 数据包声明的音源清单（顺序即切换器/引导页的展示顺序） */
  sources: RegistrySource[];
  /** 数据包声明的音质档位（设置页/播放条的选项来源） */
  qualities: RegistryQuality[];
  /** 已成功取到注册表（区分「还没取到」与「取到但为空」） */
  ready: boolean;
  /** 注册表世代：每次 load() 落地且内容/就绪态有实际变化时 +1。常驻缓存页
   *  （KeepAlive 的发现/每日新歌/歌单广场/榜单）把它放进数据 effect 依赖——
   *  装/卸/换数据包后旧列表自动清空重取，不需要重启或切页（2026-10-06：
   *  用户卸载全部音源包后首页仍残留旧榜单/歌单/新歌，根因就是这些页面的
   *  effect 只依赖 activeSourceId，卸载包不改变它）。 */
  generation: number;
  /** 各源当前生效的音质档位清单（v12 契约，包侧 getSourceQualities 的缓存）：
   *  「登录态 → 官方档位」的判定在数据包内（它持有播放面凭据与 officialQualities
   *  自述），宿主只把账号会员档作为数据传入并缓存结果。注册表装载/登录态变化
   *  后重查。 */
  profiles: Record<string, SourceQualityProfile>;
  /** 幂等拉取：成功过就直接返回，未成功则发起/搭车同一次加载 */
  ensure: () => Promise<void>;
  /** 强制重取（失败静默——注册表不是页面主数据，维持原清单） */
  refresh: () => Promise<void>;
  /** 重查各源生效音质清单（逐源调包侧 getSourceQualities，单源失败静默跳过） */
  refreshQualityProfiles: () => Promise<void>;
}

let inflight: Promise<void> | null = null;
let disposed = false;
const cleanup: Array<() => void> = [];
const retryTimers = new Set<number>();
function registerCleanup(fn: (() => void) | void): void {
  if (!fn) return;
  // Native listen() can finish registering after the module was replaced.
  if (disposed) fn(); else cleanup.push(fn);
}
function scheduleRetry(retry: () => void, delay: number): void {
  if (disposed) return;
  const timer = window.setTimeout(() => {
    retryTimers.delete(timer);
    if (!disposed) retry();
  }, delay);
  retryTimers.add(timer);
}
import.meta.hot?.dispose?.(() => {
  disposed = true;
  for (const dispose of cleanup.splice(0)) dispose();
  for (const timer of retryTimers) window.clearTimeout(timer);
  retryTimers.clear();
  if (profileRefreshTimer !== null) window.clearTimeout(profileRefreshTimer);
});
let policyListenerBound = false;
function enabledCatalog(catalog: RegistrySource[], policy: SourcePolicy): RegistrySource[] {
  return policyOrder(policy, catalog).filter(source => policySourceEnabled(policy, source.id));
}
function catalogSources(state: SourceRegistryStore): RegistrySource[] {
  return state.catalog.length > 0 ? state.catalog : state.sources;
}
function bindPolicyListener(): void {
  if (policyListenerBound) return;
  policyListenerBound = true;
  const onPolicyChanged = (): void => {
    if (disposed) return;
    const state = useSourceRegistryStore.getState();
    const policy = sourcePolicySnapshot();
    const sources = enabledCatalog(state.catalog, policy);
    useSourceRegistryStore.setState({ policy, sources, generation: state.generation + 1 });
    if (state.ready) validateActiveSource(sources);
  };
  window.addEventListener(SOURCE_POLICY_CHANGED_EVENT, onPolicyChanged);
  registerCleanup(() => window.removeEventListener(SOURCE_POLICY_CHANGED_EVENT, onPolicyChanged));
}

/** 播放包安装/切换/卸载会热切换引擎页：若注册表还没取到（首次 ensure 时
 *  引擎未就绪），换页完成后补取。模块内只绑一次。 */
let packListenerBound = false;
function bindPackListener(): void {
  if (packListenerBound) return;
  packListenerBound = true;
  void listen(SOURCE_PACK_CHANGED_EVENT, () => {
    if (useSourceRegistryStore.getState().ready) return;
    const retry = (): void => {
      void useSourceRegistryStore.getState().ensure();
    };
    scheduleRetry(retry, 800);
    scheduleRetry(retry, 2500);
  }).then(registerCleanup).catch(() => {
    packListenerBound = false;
  });
}

/** 数据包安装/启用/卸载/回滚会热装载引擎的 meta 槽：注册表由数据包声明，
 *  新包可能整个换掉内容（新源上线、功能面翻转），所以**不看 ready、一律强制
 *  refresh**。引擎页接到同一广播后要 fetch+import 新包才换 entries，立即取
 *  会撞到旧注册表——与播放包监听同款的延迟重试兜住这个装载窗口。模块内只绑一次。 */
let metaListenerBound = false;
function bindMetaListener(): void {
  if (metaListenerBound) return;
  metaListenerBound = true;
  void listen(SOURCE_META_CHANGED_EVENT, () => {
    const retry = (): void => {
      void useSourceRegistryStore.getState().refresh();
    };
    scheduleRetry(retry, 800);
    scheduleRetry(retry, 2500);
  }).then(registerCleanup).catch(() => {
    metaListenerBound = false;
  });
}

/** 引擎 error→ready 自愈（后台重探恢复）不广播 source-pack-changed——直接
 *  订阅引擎相位：转 ready 且注册表还没取到时立刻补取，避免「引擎恢复了、
 *  音源清单却一直空到下一次手动刷新」。模块内只绑一次。 */
let phaseHookBound = false;
function bindPhaseHook(): void {
  if (phaseHookBound) return;
  phaseHookBound = true;
  registerCleanup(onEnginePhaseChange((p) => {
    if (disposed || p !== "ready") return;
    if (useSourceRegistryStore.getState().ready && !sourcePolicyError()) return;
    void useSourceRegistryStore.getState().ensure();
  }));
}

async function load(set: (partial: Partial<SourceRegistryStore>) => void): Promise<void> {
  if (disposed) return;
  bindPackListener();
  bindMetaListener();
  bindPhaseHook();
  bindProfileListeners();
  bindPolicyListener();
  try {
    await readSourcePolicy();
    if (disposed) return;
    const registry = await getSourceRegistry();
    if (disposed) return;
    const before = useSourceRegistryStore.getState();
    if (registry === null) {
      // 引擎未就绪 / 旧版数据包无入口 / 包被卸载：清空并保持未就绪。
      // 此前有内容（卸载包）才递增世代——本来就空就别惊动常驻页。
      const hadContent =
        before.ready || before.sources.length > 0 || before.qualities.length > 0;
      set({
        sources: [],
        catalog: [],
        policySupported: false,
        qualities: [],
        profiles: {},
        ready: false,
        ...(hadContent ? { generation: before.generation + 1 } : {}),
      });
      return;
    }
    // 内容有实际变化才递增世代：source-meta-changed 的两次延迟重试
    // （800/2500ms）会各跑一次 refresh，包内容没变就不让常驻页白刷一轮。
    const changed =
      !before.ready ||
      JSON.stringify(before.catalog) !== JSON.stringify(registry.sources) ||
      JSON.stringify(before.qualities) !== JSON.stringify(registry.qualities);
    if (registry.sourcePolicyVersion === 1) {
      // First-seen platforms are enabled once, but an explicit all-off policy
      // remains all-off. A failed preference write must not hide the catalog.
      await reconcileSourcePolicyCatalog(registry.sources.map(source => source.id)).catch(() => undefined);
      if (disposed) return;
    }
    const policy = sourcePolicySnapshot();
    const sources = enabledCatalog(registry.sources, policy);
    set({
      catalog: registry.sources,
      sources,
      policy,
      policySupported: registry.sourcePolicyVersion === 1,
      qualities: registry.qualities,
      ready: true,
      ...(changed ? { generation: before.generation + 1 } : {}),
    });
    validateActiveSource(sources);
    // 注册表落地后重查各源生效音质清单（换包可能换官方档位自述）
    void useSourceRegistryStore.getState().refreshQualityProfiles();
  } finally {
    inflight = null;
  }
}

/** 注册表加载后纠正全局音源：换包后原音源可能已下线（存档里也可能存着
 *  脏值），回退到数据包声明的第一个音源，避免页面拿死 id 请求。 */
function validateActiveSource(sources: RegistrySource[]): void {
  // Unreadable settings temporarily hide online sources; they are not a user selection.
  // Never persist a fallback until an authoritative policy has been read.
  if (disposed || sourcePolicyError()) return;
  const music = useMusicSourceStore.getState();
  const current = music.activeSourceId;
  if (current === "local") return;
  if (sources.some((s) => s.id === current)) return;
  music.setActiveSource(sources[0]?.id ?? "local");
}

export const useSourceRegistryStore = create<SourceRegistryStore>()((set, get) => ({
  catalog: [],
  policy: defaultSourcePolicy(),
  policySupported: false,
  sources: [],
  qualities: [],
  ready: false,
  generation: 0,
  profiles: {},
  ensure: () => {
    // A catalog can be ready while the policy read failed transiently. In that
    // state the next ensure must retry instead of treating the empty view as
    // a stable all-off configuration.
    if (get().ready && !sourcePolicyError()) return Promise.resolve();
    if (inflight) return inflight;
    inflight = load(set);
    return inflight;
  },
  refresh: () => {
    if (inflight) return inflight;
    inflight = load(set);
    return inflight;
  },
  refreshQualityProfiles: async () => {
    const sources = get().sources;
    if (disposed || sources.length === 0) return;
    const entries = await Promise.all(
      sources.map(async (s): Promise<[string, SourceQualityProfile] | null> => {
        try {
          // 会员档是账号数据（宿主持有），判定逻辑在包内：官方清单按它过滤 min 档位
          const profile = await fetchSourceQualityProfile(s.id, sourceVipTierOf(s.id));
          return [s.id, profile];
        } catch {
          // 单源失败（引擎忙/旧包）不拖垮其它源；profile 缺失 = 回落普通子集
          return null;
        }
      }),
    );
    if (disposed) return;
    const profiles: Record<string, SourceQualityProfile> = {};
    for (const entry of entries) {
      if (entry !== null) profiles[entry[0]] = entry[1];
    }
    set({ profiles });
    migrateStaleQualities(profiles);
  },
}));

/**
 * 清单翻面后的存量档位迁移（2026-10-25 用户需求：切开关后没有之前那个音质，
 * 直接默认最高）：官方清单和平台清单**双向**生效——原存档位（官方档名或第三
 * 方档名）不在当前生效清单里 → 该平台播放/下载档位自动改存清单最高档。官方
 * 清单来自包侧 profile（已按会员档过滤）；平台清单回落数据包声明的 qualities
 * 子集。写入走 setSource*Quality（落库+推引擎+广播），展示与取链下一次读到
 * 的就是迁移后的值；setSource*Quality 内部值没变会短路，不会循环。
 */
function migrateStaleQualities(profiles: Record<string, SourceQualityProfile>): void {
  const sources = useSourceRegistryStore.getState().sources;
  for (const [source, profile] of Object.entries(profiles)) {
    const ids =
      profile.mode === "official" && profile.qualities.length > 0
        ? profile.qualities.map((q) => q.id)
        : (sources.find((s) => s.id === source)?.qualities ?? []);
    if (ids.length === 0) continue;
    const highest = ids[ids.length - 1];
    if (!ids.includes(sourcePlayQualityOf(source))) {
      void setSourcePlayQuality(source, highest).catch(() => undefined);
    }
    if (!ids.includes(sourceDownloadQualityOf(source))) {
      void setSourceDownloadQuality(source, highest).catch(() => undefined);
    }
  }
}

/**
 * 生效音质清单的刷新时机（模块内只绑一次）：播放面登录态变化（账号写入/
 * 开关切换/退出）时清单必然翻面——250ms 去抖等 setAuth 对包的灌入落地后再
 * 重查，避免读到旧凭据状态。
 */
let profileListenersBound = false;
let profileRefreshTimer: number | null = null;
function bindProfileListeners(): void {
  if (profileListenersBound) return;
  profileListenersBound = true;
  const debouncedRefresh = (): void => {
    if (disposed) return;
    if (profileRefreshTimer !== null) window.clearTimeout(profileRefreshTimer);
    profileRefreshTimer = window.setTimeout(() => {
      profileRefreshTimer = null;
      void useSourceRegistryStore.getState().refreshQualityProfiles();
    }, 250);
  };
  window.addEventListener(SOURCE_PLAY_LOGIN_CHANGED_EVENT, debouncedRefresh);
  registerCleanup(() => window.removeEventListener(SOURCE_PLAY_LOGIN_CHANGED_EVENT, debouncedRefresh));
}

// ---------- 非响应式读取（事件/工具层用；组件请用下面的 hook 版本） ----------

export function registrySourceIds(): string[] {
  return useSourceRegistryStore.getState().sources.map((s) => s.id);
}

export function registryHasSource(id: string): boolean {
  return useSourceRegistryStore.getState().sources.some((s) => s.id === id);
}

/** ---------- 响应式展示辅助（组件用，注册表加载完成后自动重渲染） ---------- */

/** 音源展示名：本地固定「本地」，注册表外的 id 兜底「未知」（加载中短暂可见） */
export function useSourceLabel(id: string): string {
  return useSourceRegistryStore((s) => {
    if (id === "local") return "本地";
    return catalogSources(s).find((item) => item.id === id)?.name ?? "未知";
  });
}

/**
 * 音源**简称**（`sourceRegistry` 的 `short`，如「网易云」「QQ」）：歌名旁的小徽标用。
 * 列表里歌名本来就长，全名（「网易云音乐」）会把歌名挤掉一截；旧版数据包没有
 * `short` 字段时退回全名，再不行退回「未知」——徽标宁可长一点，也不能是空的。
 */
export function useSourceShort(id: string): string {
  return useSourceRegistryStore((s) => {
    if (id === "local") return "本地";
    const found = catalogSources(s).find((item) => item.id === id);
    return found?.short || found?.name || "未知";
  });
}

/**
 * 取展示名的函数版本：列表/循环渲染里逐项调 hook 不行，先在组件顶层拿一次
 * 这个函数再在 map 里用（内部订阅注册表，加载完成后整页自动重渲染）。
 */
export function useSourceLabelFn(): (id: string) => string {
  const sources = useSourceRegistryStore((s) => catalogSources(s));
  return (id: string): string => {
    if (id === "local") return "本地";
    return sources.find((item) => item.id === id)?.name ?? "未知";
  };
}

/** 音源徽标底色（#rrggbb；本地与未知源用中性灰） */
export function useSourceColor(id: string): string {
  return useSourceRegistryStore((s) =>
    catalogSources(s).find((item) => item.id === id)?.color ?? (id === "local" ? "#8b93a7" : "#8b92a1"),
  );
}

/**
 * 该音源的搜索类接口每页条数上限 —— 由数据包声明（包侧 platforms/*.ts 的
 * searchPageMax 自述），宿主不再内置「哪个源最多几条」的清单。
 *
 * 详情页（歌手/专辑）用它当每页条数：上游对超限请求的处理各不相同
 * （qq 要 100 会返回 0 条、酷狗恒给 30），而 usePagedList 靠
 * 「本页条数 === 请求条数」判断还有没有下一页，所以这个值必须等于上游真实上限。
 * 注册表未就绪/旧版包未声明时退回 DEFAULT_SEARCH_PAGE_MAX。
 */
export function useSearchPageMax(id: string): number {
  return useSourceRegistryStore((s) => {
    if (id === "local") return DEFAULT_SEARCH_PAGE_MAX;
    const declared = catalogSources(s).find((item) => item.id === id)?.searchPageMax;
    return typeof declared === "number" && Number.isFinite(declared) && declared > 0
      ? Math.floor(declared)
      : DEFAULT_SEARCH_PAGE_MAX;
  });
}

/**
 * 该源的 latest() 是否有 offset 分页语义（包侧 platforms/*.ts 的
 * `latestUsesOffset` 自述，宿主不硬编码「哪个源能翻页」）。
 *
 * 每日新歌页靠它决定要不要无限上拉：包侧只有 `latestUsesOffset === true`
 * 的平台才透传 offset（qt-sources actions/aggregate.ts 的 allLatestBatches），
 * 其余平台的 latest 恒取第一页——给它传递增的 offset 会每次拿回同一批数据，
 * 页面看起来一直在翻、列表却一条都不涨。这类平台应当取完第一页就停。
 *
 * 保守方向是**不翻页**：未声明（旧版数据包 / 注册表还没拉到）按 false，
 * 与包侧 `latestUsesOffset === true` 才透传的默认一致，最坏只是少翻几页，
 * 不会出现「翻了十页都是同一批歌」。
 */
export function useLatestUsesOffset(id: string): boolean {
  return useSourceRegistryStore(
    (s) => catalogSources(s).find((item) => item.id === id)?.latestUsesOffset === true,
  );
}

/** ---------- 功能面门控（v4 契约，展示用） ---------- */

/** 数据包可声明的「功能面」：该源有没有排行榜 / 歌单载体 / 歌手页 / 专辑 / 新歌流 */
export type SourceFeature = "charts" | "playlists" | "artist" | "album" | "latest";

/**
 * 某音源是否支持某项功能（UI 展示门控的唯一入口，与移动端 stores/source-registry.ts
 * 的 supports() 同语义）。保守方向是**不隐藏**：
 * - 未声明（v3 及更早的旧包、`local`/未知 id、注册表还没拉到）→ true，与旧包行为一致；
 * - 声明为 false → false，页面据此不渲染该源的这个功能入口/区块/页签。
 */
export function useSourceSupports(id: string, feature: SourceFeature): boolean {
  return useSourceRegistryStore((s) => {
    if (!policySourceEnabled(s.policy, id)) return false;
    const flag = catalogSources(s).find((item) => item.id === id)?.features?.[feature];
    return flag !== false;
  });
}

/**
 * 是否**存在**支持某项功能的源（聚合级门控）。全部源都声明不支持 → false，
 * 页面级入口整体隐藏（如侧栏「排行榜」）。注册表还没拉到（空清单）按 true 处理——
 * 门控只在拿到明确声明后才收口。
 */
export function useAnySourceSupports(feature: SourceFeature): boolean {
  return useSourceRegistryStore((s) => {
    if (s.sources.length === 0) return !s.ready;
    return s.sources.some((item) => item.features?.[feature] !== false);
  });
}

/**
 * 官方档位清单 → 展示模型（v12）：包侧 getSourceQualities 已经完成「登录态
 * 判定 + 会员档过滤」（判定逻辑在数据包内，宿主不写死平台知识），这里只把
 * profile 缓存映射成展示模型。profile 缺失/官方清单未生效返回 []（调用方
 * 回落注册表普通子集）。
 */
function officialQualitiesFromProfile(
  profile: SourceQualityProfile | undefined,
): RegistryQuality[] {
  if (profile?.mode !== "official") return [];
  return profile.qualities
    .filter((q) => typeof q?.id === "string" && q.id.length > 0 && typeof q?.name === "string")
    .map((q) => ({ id: q.id, name: q.name }));
}

/** ---------- 音质/排序门控（v5 契约） ---------- */

/**
 * 音质档位的高低序（**高→低**），从注册表的 `qualities` 派生。
 *
 * 包侧 `QUALITIES` 按「低→高」声明（qt-sources/src/registry.ts 明确写了数组序
 * = 从低到高，因为 play-guard 的 qualityLadder() 直接反转它），所以这里取反。
 *
 * 为什么不再硬编码：原实现写死 `["flac","320","128"]`，包一加新档位就与真实
 * 高低序脱节。2026-10 加 `flac24bit` 后实测后果：`clampQualityForPlatform` 里
 * `QUALITY_RANKS.indexOf("flac24bit") = -1` ⇒ 走 `return declared[0]`，
 * **任何**平台的下载都从「母带 24bit」掉到「标准 128k」（下载按钮调用它，
 * 播放路径不经过，故只有下载坏）。
 */
/**
 * 档位高低序的公开版本（**高→低**）：播放取链回退阶梯
 * （lib/quality-fallback.ts 的 `qualityFallbackLadder`）要按同一套顺序逐档重试，
 * 不能自己另排一份（两处口径分叉会让降档顺序与音质菜单相反）。
 */
export function qualityRanksOf(qualities: RegistryQuality[]): string[] {
  return qualities.map((q) => q.id).reverse();
}

/**
 * 某源可用的音质档位（v5 契约：包侧 qualities 子集过滤全局档位）。
 *
 * 语义按「保守方向是不隐藏」：未声明（v4 及更早的旧包、`local`/未知 id、
 * 注册表还没拉到）→ 全部档位，与旧包行为一致；声明了子集 → 只保留子集里的
 * 档位（如 B 站无真无损，flac 不再出现在音质选项里）。声明的 id 与全局档位
 * 对不上时退回全部，宁可多展示也不把选项清空。
 *
 * v12 生效档位清单（包侧判定）：数据包 getSourceQualities 已按「播放面登录
 * 态 + officialQualities 自述 + 会员档」算好该源当前生效的清单，宿主只缓存
 * （store.profiles）并展示——登录后看到的就是官方那几档（官方名），未登录
 * 或包侧判定未生效时回落注册表普通子集。profile 未拉到/为空再回普通子集。
 *
 * 实现注意：zustand v5 的 selector 就是 useSyncExternalStore 的 getSnapshot，
 * 每次调用返回新数组（filter/`?? []`）会让快照不稳定并陷入无限重渲染——
 * 先取稳定的 store 字段，再用 useMemo 派生。
 */
export function useSourceQualities(id: string | null): RegistryQuality[] {
  const sources = useSourceRegistryStore((s) => catalogSources(s));
  const qualities = useSourceRegistryStore((s) => s.qualities);
  const profiles = useSourceRegistryStore((s) => s.profiles);
  return useMemo(() => {
    const source = id === null ? undefined : sources.find((item) => item.id === id);
    const official = officialQualitiesFromProfile(id === null ? undefined : profiles[id]);
    if (official.length > 0) return official;
    const declared = source?.qualities;
    if (declared === undefined || declared.length === 0) return qualities;
    const out = qualities.filter((q) => declared.includes(q.id));
    return out.length > 0 ? out : qualities;
  }, [sources, qualities, profiles, id]);
}

/** 稳定的空排序数组（快照稳定，见 useSourceQualities 的实现注意） */
const EMPTY_SORTS: { id: string; name: string }[] = [];

/**
 * 某源当前生效的音质档位清单（**非响应式**函数版，与 useSourceQualities 同
 * 口径）：store.profiles 里包侧判定的官方清单优先，否则包侧 qualities 子集，
 * 再退全局档位。音源平台管理页每张卡片的音质下拉用它（.map 里不能调 hook）。
 */
export function sourceQualityOptionsOf(id: string): RegistryQuality[] {
  const state = useSourceRegistryStore.getState();
  const source = catalogSources(state).find((item) => item.id === id);
  const official = officialQualitiesFromProfile(state.profiles[id]);
  if (official.length > 0) return official;
  const declared = source?.qualities;
  if (declared === undefined || declared.length === 0) return state.qualities;
  const out = state.qualities.filter((q) => declared.includes(q.id));
  return out.length > 0 ? out : state.qualities;
}

/**
 * 某源的歌单广场排序选项（v5 契约）。未声明 / 空数组（qq/kw/bili）→ []，
 * 页面据此不渲染排序选择器；有多个选项时展示（wyy 最热/最新、kg 最热/最新/推荐）。
 */
export function usePlaylistSorts(id: string | null): { id: string; name: string }[] {
  const sources = useSourceRegistryStore((s) => catalogSources(s));
  return useMemo(() => {
    if (id === null) return EMPTY_SORTS;
    const sorts = sources.find((item) => item.id === id)?.playlistSorts;
    return sorts ?? EMPTY_SORTS;
  }, [sources, id]);
}

/** 该源当前生效的官方档位 id 清单（profile 缓存，非响应式；未生效返回 []） */
function officialProfileIds(platform: string | null | undefined): string[] {
  if (platform == null) return [];
  return officialQualitiesFromProfile(useSourceRegistryStore.getState().profiles[platform]).map(
    (q) => q.id,
  );
}

/**
 * 把请求档归一到该源当前生效的档位面（v12）：官方清单生效时旧档名经包侧下发
 * 的 aliases 映射到官方 level id（映射表随包，宿主不再内置平台知识）；清单
 * 未生效或映射后仍不在清单里 = 原样返回。播放预解析、引擎取链桥与钳位共用，
 * 保证「用户请求的档」和「阶梯/比对用的档」同一口径。放在本模块（而非
 * quality-fallback）：它要读注册表状态，而 quality-fallback 已反向依赖本模块，
 * 放那边会成环。
 */
export function normalizeQualityForSource(platform: string, wanted: string): string {
  const state = useSourceRegistryStore.getState();
  const official = officialProfileIds(platform);
  if (official.length === 0 || official.includes(wanted)) return wanted;
  const alias = state.profiles[platform]?.aliases[wanted];
  return alias !== undefined && official.includes(alias) ? alias : wanted;
}

/**
 * 把期望音质钳到该源声明可用的档位（v5 契约；非响应式函数版，事件/下载
 * 发起层用）。不可用时取「最接近的一档」：先向下降（想要 flac 但该源只声明
 * 320/128 → 320），降不到再取最接近的更高一档。未声明（旧包）原样返回。
 *
 * v12：包侧判定官方清单生效时，可用档整体换成官方清单（与 useSourceQualities
 * 同口径——下载发起的钳位也要跟展示一致）。
 */
export function clampQualityForPlatform(
  platform: string | null | undefined,
  rawWanted: string,
): string {
  const state = useSourceRegistryStore.getState();
  const source = platform == null ? undefined : catalogSources(state).find((item) => item.id === platform);
  const official = officialProfileIds(platform);
  // 存量请求档可能是旧第三方档名（官方清单生效时）：经包侧 aliases 归一到
  // 官方 level，否则旧档名不在官方清单里、被钳到清单最高档（jymaster）
  const wanted =
    official.length > 0 && platform != null
      ? normalizeQualityForSource(platform, rawWanted)
      : rawWanted;
  const declared = official.length > 0 ? official : source?.qualities;
  if (declared === undefined || declared.length === 0) return wanted;
  if (declared.includes(wanted)) return wanted;
  const ranks = qualityRanksOf(state.qualities);
  if (official.length > 0) {
    // 官方档 id（standard…jymaster）不在全局档位表里：把官方清单（低→高）
    // 反转后插到高位，官方档之间才有正确的高低关系（jymaster→jyeffect→
    // hires→…逐级降档），否则下面 indexOf 全是 -1、想要官方档会被错误钳到
    // 清单最低档。
    ranks.unshift(...[...official].reverse());
  }
  // 档位序为空（注册表还没装好/旧包没给）＝对高低一无所知，此时不动请求值：
  // 与「未声明就不动」同一保守口径，宁可原样发出去让包侧按线路能力兜底。
  if (ranks.length === 0) return wanted;
  const wantedRank = ranks.indexOf(wanted);
  if (wantedRank < 0) return declared[0]!;
  // 向下降：可用档里取 ≤ 想要排名的最高一档
  let best: string | null = null;
  let bestRank = -1;
  for (const q of declared) {
    const rank = ranks.indexOf(q);
    if (rank < 0) continue;
    if (rank <= wantedRank && rank > bestRank) {
      best = q;
      bestRank = rank;
    }
  }
  if (best !== null) return best;
  // 想要的档位以下没有可用档 → 取最接近的更高一档
  let up: string | null = null;
  let upRank = ranks.length;
  for (const q of declared) {
    const rank = ranks.indexOf(q);
    if (rank < 0) continue;
    if (rank < upRank) {
      up = q;
      upRank = rank;
    }
  }
  return up ?? wanted;
}
