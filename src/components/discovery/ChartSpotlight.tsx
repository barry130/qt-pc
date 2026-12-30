import { useLayoutEffect, useRef, useState } from "react";
import { Headphones, Play } from "lucide-react";
import type { Chart, Track } from "@/types";
import { qtresCoverUrl } from "@/lib/lrc";
import { SourceTag } from "@/components/common/SourceTag";
import { SkeletonStatus } from "@/components/ui/skeleton";

/**
 * 「榜单精选」版式的几何常量。
 *
 * 首页 / 与 /charts（排行榜）**共用这一套**，两页的卡片大小、列数上限、每行间的
 * 疏密因此天然一致 —— 排行榜页是把首页那块版式铺满整页，不是另做一版长得像的。
 * 只把几何放这里；「取几条、点刷新绕不绕缓存」这类页面策略留在各自页面。
 */
/** 常规窗口至少两列，窄侧栏布局下允许单列，避免前三首被封面挤掉。 */
export const SPOTLIGHT_MIN_COLS = 2;
/**
 * 列数上限 5。
 *
 * 首页那边它同时决定了最多一次拉几个榜的详情（见 DiscoverPage 的 SPOTLIGHT_FETCH）；
 * 每多展示一张卡就多一次 chartDetail 请求，不封顶的话 4K 屏会一次甩出十几个请求。
 * 排行榜页虽然整页都是卡，但按可视区懒加载详情，同样不需要更大的列数。
 */
export const SPOTLIGHT_MAX_COLS = 5;
/**
 * 卡片的最小宽度（px）与卡片间隙（与 grid 的 gap-4 对齐）。
 *
 * 360 的来由：卡片左侧是 80px 封面，右侧一列曲目（名次 + 歌名 - 歌手），
 * 两侧各 16px 内边距、中间 12px 间距 —— 再窄曲目名就只剩几个字。
 * 与 CoverGrid 的 128 不是一回事：那是纯封面卡，这里一张卡的信息量顶三张封面。
 */
export const SPOTLIGHT_CARD_MIN_W = 360;
export const SPOTLIGHT_GAP = 16;
/** 每张卡右侧的曲目条数 */
export const SPOTLIGHT_TRACKS = 3;

function ChartTrackPlaceholders() {
  return Array.from({ length: SPOTLIGHT_TRACKS }, (_, i) => (
    <li key={i} aria-hidden className="flex h-6 items-center gap-2 px-1.5">
      <span className="size-2.5 shrink-0 rounded bg-foreground/10" />
      <span className="h-2 rounded-full bg-foreground/[0.075]" style={{ width: ["71%", "84%", "55%"][i] }} />
    </li>
  ));
}

export function ChartPlaceholders({ count, label }: { count: number; label: string }) {
  return (
    <>
      <SkeletonStatus label={label} />
      {Array.from({ length: count }, (_, i) => (
        <div key={i} aria-hidden className="min-w-0 rounded-xl border border-border/55 bg-foreground/[0.02] p-4 codex:rounded-none codex:border-0 codex:border-t codex:bg-transparent codex:px-0">
          <div className="mb-3 flex h-[1lh] items-center text-base">
            <span className="h-3 w-2/5 rounded-full bg-foreground/10" />
          </div>
          <div className="flex items-start gap-3">
            <div className="size-20 shrink-0 rounded-lg bg-muted" />
            <ol className="min-w-0 flex-1"><ChartTrackPlaceholders /></ol>
          </div>
        </div>
      ))}
    </>
  );
}

/**
 * 榜单卡网格的列数：按**容器实测宽度**算，不用 Tailwind 的视口断点 —— 主内容区
 * 会被侧边栏和播放队列面板挤压，视口宽度对不上内容区宽度（同 CoverGrid 的口径）。
 *
 * 用 useLayoutEffect 而不是 useEffect：测到之前会先按初始列数画一帧，等 effect
 * 再改成 3~5 列，宽屏上能看见卡片「重新排版」的那一下。布局阶段同步测完，第一帧
 * 就是最终列数。
 *
 * `mounted` 是重测触发条件：空态时渲染的是空区块、没有 grid 可测，等数据到了
 * grid 才出现、这个布尔量翻转，effect 才拿得到 ref（依赖 ref.current 本身不触发重跑）。
 */
export function useSpotlightColumns(mounted: boolean): {
  gridRef: React.RefObject<HTMLDivElement | null>;
  cols: number;
} {
  const gridRef = useRef<HTMLDivElement | null>(null);
  const [cols, setCols] = useState(SPOTLIGHT_MIN_COLS);

  useLayoutEffect(() => {
    const el = gridRef.current;
    if (el === null || typeof ResizeObserver === "undefined") return;
    const measure = (): void => {
      const w = el.clientWidth;
      // 切走（KeepAliveOutlet 的 display:none）时宽度归零，保留上一次的列数，
      // 切回来 ResizeObserver 会再报一次真实宽度
      if (w <= 0) return;
      const c = Math.floor((w + SPOTLIGHT_GAP) / (SPOTLIGHT_CARD_MIN_W + SPOTLIGHT_GAP));
      const minCols = w < 520 ? 1 : SPOTLIGHT_MIN_COLS;
      setCols(Math.max(minCols, Math.min(SPOTLIGHT_MAX_COLS, c)));
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [mounted]);

  return { gridRef, cols };
}

/**
 * 「榜单精选」卡片：左侧榜单封面 + 右侧前 3 首，点歌名直接播这一首，
 * 点封面上的播放键把整张榜入队。首页区块与排行榜页共用。
 *
 * 与 CoverCard 的区别是信息密度：这里要一眼看到榜里有什么歌，所以封面缩小到
 * 80px，右侧换成曲目列表。封面仍走 qtres:// 透传（DESIGN §6.13，带 Referer）。
 *
 * 卡片根节点是 div 而不是 button —— 内部还有「播放」和三条曲目各自可点，
 * button 套 button 是非法 HTML，浏览器会把内层拆出去。
 *
 * 底色用极轻的中性前景微染 `bg-foreground/[0.02]`（深色 `dark:bg-foreground/[0.035]`）
 * 而不是 `bg-card/60`：主内容画布 `<main>` 已有半透明毛玻璃层，再叠纯白 `--card`
 * 会在壁纸和彩色皮肤下形成刺眼白块（DESIGN §9.8 表面语言）。
 */
export function ChartSpotlightCard(props: {
  chart: Chart;
  tracks: Track[] | null | undefined;
  onRetry: () => void;
  onOpen: () => void;
  onPlayAll: () => void;
  onPlayTrack: (track: Track) => void;
}): React.JSX.Element {
  const { chart, tracks, onRetry, onOpen, onPlayAll, onPlayTrack } = props;
  const total = tracks?.length;
  const cover = qtresCoverUrl(chart.picUrl);
  const [loadFailed, setLoadFailed] = useState(false);

  /**
   * 右上角提示。参考稿这里是「刚刚更新 / 更新 19 首」这类刷新信息，但契约的
   * Chart 只有 description、没有更新时间，四个源里也只有两个会填 description
   * （酷狗恒空串、QQ 恒 null）。与其编一个时间，不如用真实拿得到的曲目数 ——
   * 形状一致（都读作「这个榜有多少东西」），且不会随时间撒谎。
   */
  const hint = total !== undefined && total > 0
    ? `共 ${total} ${chart.contentType === "programs" ? "个节目" : "首"}`
    : null;
  const isPrograms = chart.contentType === "programs";

  return (
    <div className="group flex flex-col rounded-xl border border-border/55 bg-foreground/[0.02] p-4 transition-colors duration-base hover:border-border/80 hover:bg-foreground/[0.045] dark:bg-foreground/[0.035] dark:hover:bg-foreground/[0.06] codex:rounded-none codex:border-0 codex:border-t codex:border-border codex:bg-transparent codex:px-0 codex:pt-4 codex:shadow-none codex:hover:bg-transparent">
      {/* 整条标题行都是「进榜单详情」的命中区：只让标题那几个字可点太小，右侧的
          「共 N 首」看着也是这一条的一部分，点它没反应就是坏的。
          所以整行做成一个按钮、标题退成 span —— 按钮里不能再套按钮。
          -mx-2 / -mt-1 配 px-2 / pt-1 把命中区扩进卡片内边距，文字位置一动没动。 */}
      <button
        type="button"
        onClick={onOpen}
        title={chart.name}
        className="-mx-2 -mt-1 mb-3 flex items-baseline justify-between gap-3 rounded px-2 pt-1 text-left transition-colors hover:text-primary"
      >
        <span className="min-w-0 truncate text-base font-semibold">{chart.name}</span>
        {hint !== null ? (
          <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
            {hint}
          </span>
        ) : null}
      </button>

      <div className="flex items-start gap-3">
        <div className="relative h-20 w-20 shrink-0">
          <div data-cover-art className="group/cover relative h-full w-full overflow-hidden rounded-lg ring-1 ring-inset ring-foreground/[0.06]">
            <button
              type="button"
              onClick={onOpen}
              aria-label={`查看榜单 ${chart.name}`}
              className="block h-full w-full"
            >
              {cover && !loadFailed ? (
                <img
                  src={cover}
                  alt=""
                  loading="lazy"
                  className="h-full w-full object-cover"
                  onError={() => setLoadFailed(true)}
                />
              ) : (
                // 部分榜单不给图（见 CoverCard 同款兜底），用首字 + 渐变占位
                <div className="flex h-full w-full items-center justify-center bg-gradient-to-br from-secondary via-muted to-secondary">
                  <span className="select-none text-2xl font-semibold text-muted-foreground/50">
                    {chart.name.slice(0, 1)}
                  </span>
                </div>
              )}
            </button>
            <button
              type="button"
              onClick={isPrograms ? onOpen : onPlayAll}
              disabled={!isPrograms && total === 0}
              aria-label={isPrograms ? `浏览榜单节目 ${chart.name}` : `播放榜单 ${chart.name}`}
              className="absolute bottom-1 right-1 flex h-8 w-8 items-center justify-center rounded-full bg-primary text-primary-foreground shadow-raised transition-opacity duration-base hover:opacity-90 disabled:hidden"
            >
              {isPrograms ? <Headphones className="h-4 w-4" /> : <Play className="h-4 w-4 fill-current" />}
            </button>
          </div>
        </div>

        <ol className={tracks === undefined && !isPrograms ? "min-w-0 flex-1 motion-safe:animate-pulse" : "min-w-0 flex-1"}>
          {isPrograms ? (
            <li className="px-1 py-1 text-xs text-muted-foreground">
              点击查看节目列表
            </li>
          ) : tracks === null ? (
            <li className="flex items-center gap-2 px-1 py-1 text-xs text-muted-foreground">
              加载失败
              <button type="button" onClick={onRetry} aria-label={`重试加载 ${chart.name}`} className="text-primary hover:underline">
                重试
              </button>
            </li>
          ) : tracks === undefined ? (
            <ChartTrackPlaceholders />
          ) : (
            tracks.slice(0, SPOTLIGHT_TRACKS).map((t, i) => (
              <li key={`${t.id}-${i}`}>
                <button
                  type="button"
                  onClick={() => onPlayTrack(t)}
                  title={`${t.title} - ${t.singer}`}
                  className="flex w-full items-center gap-2 rounded-md px-1.5 py-1 text-left transition-colors duration-fast hover:bg-secondary/65 hover:text-foreground"
                >
                  <span className="w-3 shrink-0 text-xs tabular-nums text-muted-foreground">
                    {i + 1}
                  </span>
                  <span className="flex min-w-0 flex-1 items-center gap-1.5 text-xs">
                    <span className="truncate">{t.title}</span>
                    <SourceTag platform={t.platform} size="xs" />
                    <span className="min-w-0 shrink truncate text-muted-foreground">- {t.singer}</span>
                  </span>
                </button>
              </li>
            ))
          )}
          {!isPrograms && total === 0 ? (
            <li className="px-1 py-1 text-xs text-muted-foreground">暂无曲目</li>
          ) : null}
        </ol>
      </div>
    </div>
  );
}
