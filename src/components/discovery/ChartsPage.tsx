import { useCallback, useEffect, useState } from "react";
import { errMsg } from "@/lib/utils";
import { useNavigate } from "@tanstack/react-router";
import type { Chart } from "@/types";
import { loadChartList } from "@/lib/chart-detail";
import { useChartDetails } from "./useChartDetails";
import { useVisibleRequest } from "@/hooks/useVisibleRequest";
import { useKeepAliveActive } from "@/components/layout/keepAliveActive";
import { useMusicSourceStore } from "@/stores/musicSource";
import { usePlayerStore } from "@/stores/player";
import { useSourceLabel, useSourceRegistryStore } from "@/stores/sourceRegistry";
import { ChartSpotlightCard, useSpotlightColumns } from "./ChartSpotlight";
import { ErrorRetry } from "./Skeletons";

import { EmptyState, GridSkeleton, PageHeader } from "@/components/ui";
/**
 * 排行榜（路由 /charts，DESIGN §5.2）。
 *
 * **版式与首页「榜单精选」是同一套**：同一张 `ChartSpotlightCard`（左封面 + 右前
 * 三首）、同一份几何常量、同一个 `useSpotlightColumns` 按内容区实测宽度算列数。
 * 差别只在「铺多大」—— 首页是 2 排的一条精选，本页是当前音源的全部榜单铺满整页。
 * 共用一套版式而不是各画一版长得像的，是为了「首页看到的那张榜，点『全部榜单』
 * 进来还是那张卡」：卡片会变样的话，用户会以为进了另一个地方。
 * 详情缓存也因此是共用的（`@/lib/chart-detail`），从首页点进来不必把整榜重拉一遍。
 *
 * **按指定音源展示，不做全源聚合** —— 聚合版把四个源的榜单拼成一屏，同源榜单
 * 被其它源的榜单隔开、顺序随注册表漂移，且任一源失败都会让整屏缺项。
 * 改成单源后：**跟随全局「音源设置」里选中的音源，页面本身不再放音源切换器**
 * （2026-10-06：顶部那排「网易云音乐/QQ音乐…」tag 删掉了——全局切换器已经在
 * 侧边栏/标题栏统一出口，页面里再放一排是重复入口，且两处状态容易打架）。
 * 换音源在全局切换即可，本页随之刷新。
 *
 * 本音源没有榜单时显示「该音源暂无榜单」，不再预先做 features.charts 过滤——
 * 跟随全局的情况下，用户看到的空缺原因必须真实：是这个源没有榜单，而不是
 * 不知道去哪里找。
 */
export function ChartsPage(): React.JSX.Element {
  const navigate = useNavigate();
  const play = usePlayerStore((s) => s.play);
  const activeSourceId = useMusicSourceStore((s) => s.activeSourceId);
  const sourceLabel = useSourceLabel(activeSourceId);
  // 注册表世代：装/卸/换数据包后 +1。本页 keep-alive 常驻，不盯世代的话，
  // 卸载包后旧榜单会一直残留（activeSourceId 不变，effect 永不重跑）。
  const metaGeneration = useSourceRegistryStore((s) => s.generation);

  const [charts, setCharts] = useState<Chart[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [reload, setReload] = useState(0);
  const active = useKeepAliveActive();
  const { results, prefetch, retry, playChart } = useChartDetails(activeSourceId, metaGeneration);
  /** 整页都是网格，ref 同时给 useSpotlightColumns 测宽和下面的可视区懒加载 */
  const { gridRef, cols } = useSpotlightColumns(charts.length > 0);

  useVisibleRequest(useCallback(() => {
    let cancelled = false;
    setCharts([]);
    setError(null);
    setLoading(activeSourceId !== "local");
    if (activeSourceId === "local") return;
    void (async () => {
      try {
        const list = await loadChartList(activeSourceId, metaGeneration);
        if (cancelled) return;
        setCharts(Array.isArray(list) ? list : []);
      } catch (err) {
        if (cancelled) return;
        setCharts([]);
        setError(errMsg(err));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [activeSourceId, metaGeneration]), reload);

  /**
   * 卡片详情按**可视区**懒加载 —— 本页与首页最要紧的一处刻意不同。
   *
   * 首页最多只展示 10 张卡（列数上限 × 2 排），所以它把这 10 个榜的详情一次并发
   * 打出去；本页是「全部榜单」出口、条数由源站决定（四个源都在 20 张上下），而
   * chartDetail 契约没有 limit、一次就是整榜（包内最多 200 条）。照首页那样全量并发
   * 会在进页瞬间甩出二十几个整榜请求，既慢又像爬虫。
   *
   * 所以卡片进视口（前面留 240px，同 PlaylistsPage 哨兵的口径）才去要它的前 3 首，
   * 没到的地方留着骨架屏。IntersectionObserver 在 observe 的下一帧就会为每个目标发
   * 一次初始回调，所以首屏那几张不需要额外的预热分支。
   *
   * 没有 IntersectionObserver（测试环境 / 老内核）时退回全量取：版式照旧，只是少了
   * 省流那一层，不能让页面在这里卡住不显示曲目。
   */
  useEffect(() => {
    if (!active || charts.length === 0) return;
    const grid = gridRef.current;
    if (grid === null) return;

    if (typeof IntersectionObserver === "undefined") {
      for (const chart of charts) prefetch(chart);
      return;
    }
    const cards = new Map(Array.from(grid.children, (node, index) => [node, charts[index]] as const));
    const io = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          const chart = cards.get(entry.target);
          if (chart) prefetch(chart);
          io.unobserve(entry.target);
        }
      },
      { rootMargin: "240px" },
    );
    for (const node of cards.keys()) io.observe(node);
    return () => {
      cards.clear();
      io.disconnect();
    };
    // cols 不是读值、只当重排信号：列数一变卡片位置全变，视口里是谁要重算一遍
  }, [active, charts, cols, gridRef, prefetch]);

  const openChart = (chart: Chart): void => {
    if (chart.contentType === "programs") {
      void navigate({
        to: "/audio-chart/$platform/$id",
        params: { platform: chart.platform, id: chart.id },
      });
      return;
    }
    void navigate({
      to: "/chart/$platform/$id",
      params: { platform: chart.platform, id: chart.id },
    });
  };

  return (
    <div className="flex h-full min-w-0 flex-col">
      <PageHeader
        title="排行榜"
        description={`跟随当前音源（${sourceLabel}），点歌名直接播放，点榜单名看全部歌曲`}
      />

      <div className="min-h-0 flex-1 overflow-y-auto px-6 pb-6 pt-2">
        {loading && charts.length === 0 && (
          <GridSkeleton count={12} padded={false} />
        )}
        {!loading && error && (
          <ErrorRetry message={`加载失败：${error}`} onRetry={() => setReload((count) => count + 1)} />
        )}
        {!loading && !error && charts.length === 0 && (
          <EmptyState title="该音源暂无榜单" />
        )}
        {charts.length > 0 && (
          <div
            ref={gridRef}
            className="grid gap-4"
            // 列数由容器实测宽度决定（见 useSpotlightColumns）；1fr 均分 → 每行铺满，
            // 卡片在 360px 基础上略微拉伸吃掉余数（与首页「榜单精选」同一行口径）
            style={{ gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))` }}
          >
            {charts.map((c) => (
              <ChartSpotlightCard
                key={`${c.platform}-${c.id}`}
                chart={c}
                tracks={results[`${c.platform}:${c.id}`]}
                onRetry={() => void retry(c)}
                onOpen={() => openChart(c)}
                onPlayAll={() => void playChart(c)}
                onPlayTrack={(t) => void play(t)}
              />
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
