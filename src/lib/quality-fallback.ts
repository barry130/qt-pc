/** 插件宿主统一执行线路、跨平台匹配与降档；这里只保留曲目偏好和专辑上限。 */
import * as ipc from "@/services/ipc";
import { resolvePlayUrlDetailed } from "@/source-scripts";
import { normalizeQualityForSource, qualityRanksOf, useSourceRegistryStore } from "@/stores/sourceRegistry";
import { rememberPlayUrlLine } from "@/source-scripts/playurl-line";
import type { PlayUrlLine, ResolveOptions } from "@/source-engine/client";
import { broadcastPlayUrlLine } from "@/lib/play-url-broadcast";
import type { Track } from "@/types";
import { readPlaybackPreference } from "@/lib/preferred-source";
import { sourcePlayQualityOf } from "@/lib/source-quality";
import { sourceEnabled, sourcePolicyRevision, assertSourcePolicyCurrent, waitSourcePolicy } from "./source-policy";

/** 一次回退取链的完整结果（失败时 url 为空串，其余字段为「没测出来」） */
export interface FallbackResolveResult {
  url: string;
  /** 本次失败是否只是环境问题（弱网 / 引擎页未就绪 / 应答超时） */
  stalled: boolean;
  referer: string;
  size: number | null;
  actualQuality: string;
  line?: PlayUrlLine | null;
  officialNote?: string;
  cacheEpoch?: number;
  /** 真正出链的档位（空串 = 没有出链）；与请求档不同即说明发生了降档 */
  quality: string;
  /** 手选音源使用其独立音质，供调用方比较真正的请求档与降档结果。 */
  requestedQuality?: string;
}

/**
 * 「这个专辑实际能出到哪一档」的记忆（跨曲目复用）。
 *
 * 为什么需要：降档阶梯虽然能出链，但**每次都要先把高档位跑满**。2026-10-17 实测
 * QQ 有声书：320 跑满 9s 链预算才判失败，再花 1s 走 128 —— 首次点一集要等约
 * 11s。而有声书一集就是一个独立 track（id 不同），引擎的地址缓存按
 * `platform:trackId:quality` 存，**跨集完全不命中**，于是每一集都要重付这 11s。
 *
 * 所以这里按 `平台:专辑` 记住「实际出链的最高档」：同一张专辑后续的曲目直接从
 * 这一档起试，不再白跑注定失败的高档位。一张专辑内的曲目编码是一致的（有声书
 * 更是整本同一套转码），因此这个记忆在真实场景里成立。
 *
 * 两个安全阀：
 * - 专辑名为空时**不记**（否则所有「未知专辑」的曲目会共用一个键，把别处的结论
 *   串过来）；
 * - 只在「请求档高于实际出链档」时记（真实观测到降档），不会凭空压低档位。
 *
 * 代价：若某张专辑里个别曲目其实有更高档，会被这张专辑此前的结论带着走。相比
 * 「每集固定多等 9 秒」，这个方向是可接受的 —— 且清缓存（设置 → 播放地址）即可复位。
 */
const qualityCeiling = new Map<string, string>();
const CEILING_CAP = 128;

function ceilingKeyOf(platform: string, album: string): string {
  return `${platform}:${album.trim().toLowerCase()}`;
}

/** 记下这张专辑实际能出的最高档（内部用；专辑名为空直接忽略） */
function rememberCeiling(platform: string, album: string, quality: string): void {
  const name = album.trim();
  if (name.length === 0 || quality.length === 0) return;
  const key = ceilingKeyOf(platform, name);
  const known = qualityCeiling.get(key);
  const ranks = qualityRanksOf(useSourceRegistryStore.getState().qualities);
  const rankOf = (q: string): number => ranks.indexOf(q);
  // 已有结论取两者中更高的那一档：先遇到低档、后遇到高档时要能升回去
  if (known !== undefined && rankOf(known) >= 0 && rankOf(quality) >= 0 && rankOf(known) <= rankOf(quality)) {
    return;
  }
  qualityCeiling.delete(key);
  qualityCeiling.set(key, quality);
  while (qualityCeiling.size > CEILING_CAP) {
    const oldest = qualityCeiling.keys().next().value;
    if (oldest === undefined) break;
    qualityCeiling.delete(oldest);
  }
}

/** 这张专辑已知能出的最高档（没有结论返回 null） */
export function peekQualityCeiling(platform: string, album: string): string | null {
  const name = album.trim();
  if (name.length === 0) return null;
  return qualityCeiling.get(ceilingKeyOf(platform, name)) ?? null;
}

// normalizeQualityForSource（v11 旧档名→官方 level 归一）定义在
// stores/sourceRegistry（要读注册表状态且本模块已依赖它，放这里会成环），
// 这里转出口给播放预解析/引擎桥沿用同一份。
export { normalizeQualityForSource } from "@/stores/sourceRegistry";

/** 清空档位记忆（设置页「播放地址」清理 / 测试用） */
export function clearQualityCeilingCache(): number {
  const count = qualityCeiling.size;
  qualityCeiling.clear();
  return count;
}

/**
 * 该曲目平台的档位回退阶梯（从请求档一路往下，最低一档收尾）。
 *
 * 请求档不在该源声明的阶梯上时（例如上次用 flac、切到只声明 128/320 的源，
 * 或注册表还没拉到）按**该源最好的可用档**起试，与 clampQualityForPlatform
 * 的钳位口径一致：拿一个该源根本不会出的档去试只会白烧一次 Range 预检。
 * 阶梯彻底为空（注册表未就绪）时才照原样只试请求档。
 *
 * `album` 给了且这张专辑此前被观测到只能出更低档时，起点直接降到那一档
 * （见 qualityCeiling 的注释：有声书每集都会重付一次高档位的失败预算）。
 */
export function qualityFallbackLadder(platform: string, rawWanted: string, album = ""): string[] {
  // 存量请求档可能是旧第三方档名（v11 前选的 flac/flac24bit）：官方清单生效时
  // 先归一到官方 level，阶梯起点才落得到位
  const wanted = normalizeQualityForSource(platform, rawWanted);
  const registry = useSourceRegistryStore.getState();
  const source = registry.sources.find((item) => item.id === platform);
  // v12：包侧 getSourceQualities 判定官方清单生效（播放面登录态等，逻辑在包内）
  // 时按官方清单起阶梯（与 useSourceQualities/clampQualityForPlatform 同口径）。
  // 官方清单按「低→高」声明且 id 不在全局档位表里，阶梯直接用清单自身倒序；
  // 未生效再回源声明子集。
  const official = (registry.profiles[platform]?.mode === "official"
    ? registry.profiles[platform]!.qualities
    : []
  )
    .filter((q) => q !== null && typeof q === "object" && typeof q.id === "string" && q.id.length > 0)
    .map((q) => q.id);
  const declared = source?.qualities;
  // 全局档位表按「高→低」排（qualityRanksOf 内部取反，见其注释）
  const allRanks = qualityRanksOf(registry.qualities);
  const ladder =
    official.length > 0
      ? [...official].reverse()
      : declared === undefined || declared.length === 0
        ? allRanks
        : allRanks.filter((q) => declared.includes(q));
  const cleaned = ladder.filter((q) => q.length > 0);
  if (cleaned.length === 0) return [wanted];
  let start = cleaned.indexOf(wanted);
  const ceiling = peekQualityCeiling(platform, album);
  if (ceiling !== null) {
    const ceilingRank = cleaned.indexOf(ceiling);
    // 只在「记忆档比请求档低」时下调起点；请求档本来就更低（用户手动选了 128）
    // 或记忆档不在该源阶梯上时不动。
    if (ceilingRank >= 0 && (start < 0 || ceilingRank > start)) start = ceilingRank;
  }
  return start >= 0 ? cleaned.slice(start) : cleaned;
}

function candidateQuality(origin: string, target: string, wanted: string, originalQuality?: string): string {
  if (originalQuality === undefined || originalQuality === wanted) return sourcePlayQualityOf(target);
  // 播放条用原平台的档位。先转为通用别名，再由目标插件决定官方档位和降档顺序。
  const aliases = useSourceRegistryStore.getState().profiles[origin]?.aliases ?? {};
  const equivalent = Object.keys(aliases).find(key => aliases[key] === wanted) ?? wanted;
  return normalizeQualityForSource(target, equivalent);
}

/** 仅当偏好和原生缓存代次都仍有效时，才提交地址和命中线路。 */
export async function resolvePlayUrlWithFallback(
  track: Track,
  wanted: string,
  options: ResolveOptions & {
    playIntent?: number;
    /** 原生同曲重载。沿用手选线路，地址和线路回执由本次加载单独接收。 */
    manualReload?: { originalQuality: string };
    current?: () => boolean;
    deferLine?: (publish: () => void) => void;
  } = {},
): Promise<FallbackResolveResult> {
  await waitSourcePolicy();
  const policyToken = sourcePolicyRevision();
  const { playIntent, current, purpose = "play", refresh } = options;
  const preference = async () => {
    if (options.preferred) return options.preferred;
    const saved = await readPlaybackPreference(track);
    return saved && sourceEnabled(saved.platform) ? saved : undefined;
  };
  for (let attempt = 0; attempt < 3; attempt++) {
    const preferred = await preference();
    const requested = purpose === "play" && preferred?.targetSong && preferred.platform !== track.platform
      ? candidateQuality(track.platform, preferred.platform, wanted, options.manualReload?.originalQuality)
      : wanted;
    const ceiling = purpose === "play" && !preferred
      ? peekQualityCeiling(track.platform, track.album) ?? undefined : undefined;
    const result = await resolvePlayUrlDetailed(track, requested, {
      purpose, preferred, refresh, ceiling, deferCache: true,
    });
    assertSourcePolicyCurrent(policyToken);
    const latest = await preference();
    assertSourcePolicyCurrent(policyToken);
    if (current && !current()) throw new Error("播放操作已取消");
    if (JSON.stringify(latest) !== JSON.stringify(preferred)) continue;
    if (!result.url) return { ...result, quality: "" };
    const quality = result.resolvedQuality || requested;
    if (purpose === "play" && !options.manualReload) {
      const route = playIntent !== undefined && preferred
        ? { ...preferred, lineId: preferred.lineId || result.line?.lineId || "" } : undefined;
      await ipc.setResolvedPlayUrl(track, wanted, result.url, result.referer, result.size,
        result.actualQuality, result.cacheEpoch, ...(playIntent === undefined ? [] : [playIntent, route]));
      if (current && !current()) throw new Error("播放操作已取消");
      assertSourcePolicyCurrent(policyToken);
      if (!preferred && quality !== requested && result.line?.kind !== "cross") {
        rememberCeiling(track.platform, track.album, quality);
      }
      const publish = () => {
        rememberPlayUrlLine(track, wanted, result.line ?? null, result.officialNote);
        if (quality !== wanted) rememberPlayUrlLine(track, quality, result.line ?? null, result.officialNote);
        broadcastPlayUrlLine(track, wanted);
      };
      if (options.deferLine) options.deferLine(publish);
      else publish();
    }
    return { ...result, quality, ...(requested !== wanted ? { requestedQuality: requested } : {}) };
  }
  throw new Error("音源选择已变化，请重新播放");
}
