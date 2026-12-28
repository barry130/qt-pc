import { useEffect, useRef, useState } from "react";
import { RefreshCw } from "lucide-react";
import { abandonPreparedPlayAction, bindPreparedPlayDependency, isPreparedPlayActionCurrent, reservePlayAction, resolvePreparedLine, usePlayerStore, type PreparedPlayAction } from "@/stores/player";
import { SourceTag } from "@/components/common/SourceTag";
import { findSourceCandidates, peekSourceCandidates } from "@/lib/source-switch";
import { formatTime } from "@/lib/lrc";
import { Button } from "@/components/ui";
import type { Track } from "@/types";
import {
  clearPreferredSource, preferredCandidate, readPlaybackPreference, savePreferredLine, savePreferredSource,
} from "@/lib/preferred-source";
import { playbackRouteOptions, type RouteOption } from "@/source-scripts";
import type { PreferredLine } from "@/source-scripts/source-update";
import { sourcePlayQualityOf } from "@/lib/source-quality";
import { SourceAvailabilityButton } from "./SourceAvailabilityButton";
import { clearPlayUrlCache } from "@/services/ipc";

/** 每页条数：与 findSourceCandidates 的默认 size 一致，缓存键要对齐才命中 */
const PAGE_SIZE = 5;

/** 换源只更改播放路由。队列、收藏和历史沿用原始平台与曲目标识。 */
export function SourceSwitchPanel(props: {
  track: Track;
  /** 点选候选后回调（就地替换 + 收起弹层由按钮侧处理） */
  onPick: (candidate: Track, original: Track, beforeResolve: Promise<unknown>) => void | Promise<void>;
}): React.JSX.Element {
  const [items, setItems] = useState<{ track: Track; score: number }[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [page, setPage] = useState(1);
  const [appending, setAppending] = useState(false);
  /** 重试计数：搜索失败后手动重跑（effect 依赖里参与触发） */
  const [attempt, setAttempt] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const [picking, setPicking] = useState(false);
  const [lines, setLines] = useState<RouteOption[]>([]);
  const [selected, setSelected] = useState<PreferredLine>();
  const [remember, setRemember] = useState(true);
  const [choiceError, setChoiceError] = useState("");
  const [itemsKey, setItemsKey] = useState("");
  const generation = useRef(0);
  const pendingChoice = useRef<Promise<PreparedPlayAction | null> | null>(null);
  // 搜索入参用最新 track（字段有更新时翻页也用新的），但**不进 effect 依赖**
  const trackRef = useRef(props.track);
  trackRef.current = props.track;
  const trackKey = `${props.track.platform}:${props.track.id}`;

  useEffect(() => {
    const token = ++generation.current;
    const original = trackRef.current;
    setError(null);
    setPage(1);
    setRefreshing(false);
    setAppending(false);
    setPicking(false);
    setLines([]);
    setSelected(undefined);
    setRemember(true);
    setChoiceError("");
    void playbackRouteOptions(original, sourcePlayQualityOf(original.platform)).then(result => {
      if (token === generation.current) setLines(result);
    }).catch((cause: unknown) => {
      if (token === generation.current) setChoiceError(cause instanceof Error ? cause.message : "读取播放线路失败");
    });
    void readPlaybackPreference(original).then(saved => {
      if (token === generation.current) setSelected(saved);
    }).catch(() => undefined);
    setItemsKey(trackKey);
    // 命中缓存时**不进 loading**：否则每次开弹层都要闪一下「正在搜索…」，
    // 缓存带来的即时感就没了（缓存是同步写、同步读的，见 lib/source-switch）
    const cached = peekSourceCandidates(original);
    if (cached !== null) {
      setItems(cached);
      setLoading(false);
    } else {
      setItems([]);
      setLoading(true);
      findSourceCandidates(original)
        .then((res) => {
          if (token === generation.current) setItems(res);
        })
        .catch((err: unknown) => {
          if (token === generation.current) setError(err instanceof Error ? err.message : String(err));
        })
        .finally(() => {
          if (token === generation.current) setLoading(false);
        });
    }
    return () => {
      generation.current += 1;
      void pendingChoice.current?.then((handle) => { if (handle) abandonPreparedPlayAction(handle); });
    };
    // 依赖必须是**稳定 key**而不是 track 对象本身：播放心跳每次快照都会造出一个
    // 字段全等的新 track 对象，按对象引用依赖会让这个 effect 无限重跑 —— 表现就是
    // 「正在搜索…」与结果列表交替闪（同一首歌被反复聚合搜索）。
  }, [trackKey, attempt]);

  /** 忽略缓存重搜（用户点「重新搜索」）：force 会覆盖缓存条目 */
  const refresh = (): void => {
    if (loading || refreshing || appending || picking) return;
    const token = generation.current;
    const original = trackRef.current;
    setRefreshing(true);
    setError(null);
    findSourceCandidates(original, { page: 1, size: PAGE_SIZE, force: true })
      .then((res) => {
        if (token !== generation.current) return;
        setItems(res);
        setPage(1);
      })
      .catch((err: unknown) => {
        if (token === generation.current) setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (token === generation.current) setRefreshing(false);
      });
  };

  const loadMore = (): void => {
    if (loading || refreshing || appending || picking) return;
    const token = generation.current;
    const original = trackRef.current;
    const next = page + 1;
    setAppending(true);
    findSourceCandidates(original, { page: next, size: PAGE_SIZE })
      .then((res) => {
        if (token !== generation.current) return;
        // 追加时按 key 去重（翻页可能带回头部的热门结果）
        setItems((prev) => {
          const seen = new Set(prev.map((it) => `${it.track.platform}:${it.track.id}`));
          const fresh = res.filter((it) => !seen.has(`${it.track.platform}:${it.track.id}`));
          return fresh.length > 0 ? [...prev, ...fresh] : prev;
        });
        setPage(next);
      })
      .catch(() => {
        if (token === generation.current) setError("加载更多失败，请重新搜索");
      })
      .finally(() => {
        if (token === generation.current) setAppending(false);
      });
  };

  const pick = async (preferred?: PreferredLine, candidate?: Track): Promise<void> => {
    if (itemsKey !== trackKey || refreshing || picking || pendingChoice.current) return;
    const original = trackRef.current;
    const token = generation.current;
    setPicking(true);
    setChoiceError("");
    const reservation = reservePlayAction();
    pendingChoice.current = reservation;
    try {
      const handle = await reservation;
      if (token !== generation.current || !handle || !isPreparedPlayActionCurrent(handle)) return;
      const ticket = preferred ? await resolvePreparedLine(handle, original, preferred) : undefined;
      if (token !== generation.current || !isPreparedPlayActionCurrent(handle)) return;
      if (!preferred) await clearPreferredSource(original);
      else if (remember) {
        if (preferred.lineId) await savePreferredLine(original, preferred, candidate);
        else if (candidate) await savePreferredSource(original, candidate);
      }
      // Invalidate old URLs even if a newer click arrived during the settings ACK.
      const beforeResolve = remember || !preferred ? clearPlayUrlCache(ticket) : Promise.resolve();
      void beforeResolve.catch(() => undefined);
      if (token !== generation.current || !isPreparedPlayActionCurrent(handle)) return;
      if (!bindPreparedPlayDependency(handle, beforeResolve)) return;
      const action = props.onPick(original, original, beforeResolve);
      await Promise.all([beforeResolve, action]);
      if (token === generation.current && (remember || !preferred)) setSelected(preferred);
    } catch (err) {
      if (token === generation.current) setChoiceError(err instanceof Error ? err.message : "换源失败，请重试");
    } finally {
      void reservation.then((handle) => { if (handle) abandonPreparedPlayAction(handle); });
      if (pendingChoice.current === reservation) pendingChoice.current = null;
      if (token === generation.current) setPicking(false);
    }
  };

  return (
    <div className="w-[380px] max-w-[80vw]">
      <div className="mb-2 flex items-center gap-1.5">
        <span className="mr-auto text-xs font-medium">播放线路</span>
        {selected && <Button size="xs" variant="ghost" disabled={picking} onClick={() => void pick()}>恢复自动</Button>}
        {[false, true].map(save => (
          <Button key={String(save)} variant={remember === save ? "secondary" : "ghost"} size="xs"
            aria-pressed={remember === save} disabled={picking} onClick={() => setRemember(save)}>
            {save ? "记住这首" : "仅本次"}
          </Button>
        ))}
      </div>
      {lines.length > 0 && <div className="mb-2 max-h-36 overflow-y-auto border-b border-border/60 pb-2">
        {lines.map(line => {
          const active = selected?.platform === line.platform && selected.lineId === line.lineId;
          return (
            <button key={line.platform + "/" + line.lineId} type="button" aria-pressed={active}
              disabled={picking || refreshing} onClick={() => void pick({ platform: line.platform, lineId: line.lineId })}
              className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs hover:bg-secondary/60 disabled:opacity-50">
              <span className="shrink-0 text-muted-foreground">{line.platformName}</span>
              <span className="min-w-0 flex-1 truncate">{line.name}</span>
              {active && <span className="text-primary">已记住</span>}
              <span className="text-2xs text-muted-foreground">{line.quality}</span>
            </button>
          );
        })}
      </div>}
      {picking && <div role="status" className="mb-2 text-xs text-muted-foreground">正在确认可播性…</div>}
      {choiceError && <div role="alert" className="mb-2 text-xs text-destructive">{choiceError}</div>}
      <div className="mb-2 flex items-center gap-1.5 text-2xs text-muted-foreground">
        <RefreshCw className="h-3 w-3" />
        <span className="min-w-0 flex-1 truncate">
          在其他音源里找「{props.track.title}」
        </span>
        {/* 结果有缓存（10 分钟内重开弹层直接复用），这里给一条强制重搜的路 */}
        <Button
          variant="ghost"
          size="xs"
          disabled={loading || refreshing || appending || picking}
          onClick={refresh}
          title="忽略缓存重新搜索"
        >
          {refreshing ? "搜索中…" : "重新搜索"}
        </Button>
      </div>
      {loading || itemsKey !== trackKey ? (
        <div className="py-4 text-center text-xs text-muted-foreground">正在搜索其他音源…</div>
      ) : error ? (
        <div className="py-3 text-center text-xs text-destructive">
          搜索失败：{error}
          <Button
            variant="link"
            onClick={() => setAttempt((a) => a + 1)}
            className="ml-2"
          >
            重试
          </Button>
        </div>
      ) : items.length === 0 ? (
        <div className="py-4 text-center text-xs text-muted-foreground">
          其他音源没有找到匹配的歌曲
        </div>
      ) : (
        <div className="max-h-72 overflow-y-auto">
          <div className="divide-y divide-border/60">
            {items.map((it) => (
              /* 三列定死：歌名（吃掉剩余宽度，永不塌成 0）/ 歌手（上限 42%）/ 时长。
                 旧版是 flex：歌名那格 `flex-1`（basis 0）+ 歌手 `shrink` 且基数是
                 内容宽。遇到「张信哲、万芳、莫文蔚、杨乃文…」这种十几个歌手的
                 Live 版，负数剩余空间全部由歌手那一格承担（歌名 shrink 基数 0，
                 一点都缩不动），结果**歌名和平台徽标被挤成 0 宽**，整行只剩一长条
                 灰色歌手名（2026-10-29 用户截图反馈）。grid 的 minmax(0,1fr) 给歌名
                 兜底，歌手列封顶 42% 后自己截断，徽标也就不会被吃掉。 */
              <div key={`${it.track.platform}:${it.track.id}`}>
              <button
                type="button"
                disabled={refreshing || picking}
                onClick={() => { void pick(preferredCandidate(it.track), it.track); }}
                // 截断后的全量文本靠原生 tooltip 兜底（歌手常常一屏放不下）
                title={`${it.track.title || "(无标题)"}${it.track.singer ? ` — ${it.track.singer}` : ""}`}
                className="grid w-full grid-cols-[minmax(0,1fr)_minmax(0,42%)_auto] items-center gap-2 rounded-md px-2 py-1.5 text-left transition-colors hover:bg-secondary/60 disabled:opacity-50"
              >
                <span className="flex min-w-0 items-center gap-1.5">
                  <span className="min-w-0 truncate text-xs text-foreground/90">
                    {it.track.title || "(无标题)"}
                  </span>
                  <SourceTag platform={it.track.platform} size="xs" />
                </span>
                <span className="min-w-0 truncate text-right text-2xs text-muted-foreground">
                  {/* 没有歌手就退回专辑，总比留一列空白有用 */}
                  {it.track.singer || it.track.album}
                </span>
                <span className="justify-self-end text-2xs tabular-nums text-muted-foreground/70">
                  {it.track.duration > 0 ? formatTime(it.track.duration * 1000) : ""}
                </span>
              </button>
              <SourceAvailabilityButton track={it.track} original={props.track} />
              {lines.filter(line => line.platform === it.track.platform).map(line => (
                <Button key={line.lineId} variant="ghost" size="xs" disabled={picking || refreshing}
                  onClick={() => void pick({ ...preferredCandidate(it.track), lineId: line.lineId }, it.track)}>
                  {line.name}
                </Button>
              ))}
              </div>
            ))}
          </div>
          {items.length >= 5 && (
            <Button
              variant="ghost"
              disabled={appending || refreshing || picking}
              onClick={loadMore}
              className="mt-1.5 w-full"
            >
              {appending ? "正在加载…" : "加载更多"}
            </Button>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * 就地换源：把队列里当前位置的曲目替换成候选（队列位置与播放进度不动），
 * 不在队列里（queueIndex === null）就单播候选。
 */
export async function replaceCurrentWithCandidate(candidate: Track, original?: Track, beforeResolve?: Promise<unknown>): Promise<void> {
  const { queue, queueIndex, playQueue, state, positionMs } = usePlayerStore.getState();
  if (original && (!state?.track || state.track.id !== original.id || state.track.platform !== original.platform)) return;
  const index = queueIndex !== null && queueIndex >= 0 && queueIndex < queue.length ? queueIndex : 0;
  const patched = queueIndex !== null && queueIndex >= 0 && queueIndex < queue.length
    ? [...queue.slice(0, queueIndex), candidate, ...queue.slice(queueIndex + 1)]
    : [candidate];
  const receipt = await (beforeResolve ? playQueue(patched, index, beforeResolve) : playQueue(patched, index));
  if (receipt.applied && positionMs > 0) await usePlayerStore.getState().seekTo(positionMs, receipt.ticket, receipt.target ?? undefined);
}
