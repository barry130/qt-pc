import { useCallback, useEffect, useRef, useState } from "react";
import { useNavigate } from "@tanstack/react-router";
import { BarChart3, ChevronRight, Disc3, PackageOpen, RefreshCw, Sparkles } from "lucide-react";
import type { Chart, Playlist, Track } from "@/types";
import { cn } from "@/lib/utils";
import { formatPlayCount } from "@/lib/format";
import { useT } from "@/lib/i18n";
import { CoverRowSkeleton, ShelfRetry } from "./Skeletons";
import { useChartDetails } from "./useChartDetails";
import { useVisibleRequest } from "@/hooks/useVisibleRequest";
import { loadChartList } from "@/lib/chart-detail";
import { toastError } from "@/stores/toast";
import { useAnySourceSupports, useSourceLabel, useSourceRegistryStore, useSourceSupports } from "@/stores/sourceRegistry";
import * as sourceApi from "@/source-scripts";
import { getRecommendations } from "@/source-scripts";
import { engineSnapshot, onEnginePhaseChange } from "@/source-engine/client";
import { useMusicSourceStore } from "@/stores/musicSource";
import { usePlayerStore } from "@/stores/player";
import { CoverCard, SectionTitle } from "./CoverCard";
import {
  ChartPlaceholders,
  ChartSpotlightCard,
  SPOTLIGHT_MAX_COLS,
  useSpotlightColumns,
} from "./ChartSpotlight";
import { HorizontalScroller } from "./HorizontalScroller";
import { TrackCard } from "./TrackCard";
import { LocalMixSection } from "@/components/mine/LocalMixSection";
import { useListPreferences } from "@/stores/listPreferences";
import { EmptyState } from "@/components/common/EmptyState";
import { NoticeBarHost } from "@/components/notice/qt-NoticeBar";
import { DiscoveryShortcuts } from "./DiscoveryShortcuts";
import { LocalHome } from "./LocalHome";
import { useKeepAliveActive } from "@/components/layout/keepAliveActive";

/**
 * 首页 / 发现（路由 /，DESIGN §5.2 / §5.3）。
 *
 * 布局自上而下：发现音乐封面卡片（快捷入口与播放控制）→ 榜单精选（卡片列数随内容区实测宽度
 * 自适应，封面 + 前三首）→ 新歌速递（横向歌曲卡）→ 推荐歌单（横向封面卡）。
 * 后两个区块同为一行横向滚动、条数一致（HOME_ROW_COUNT）：一上一下两个行，
 * 一行满一行空会被读成「数据没加载完」，同口径才像同一套版式。
 * 三个区块统一跟随全局音源（§6.4 要点 5）：榜单此前用四源聚合命令，但点进详情
 * 后该 chart 可能不属于当前源、详情页拉不到标题，故一并改为按源取。
 * 任一区块失败只降级为空区块，不弹全局错误（首页是聚合视图，允许部分为空）。
 *
 * 榜单精选取代了此前的「热门榜单」横向封面行：两处展示的是同一批榜单，
 * 而卡片版已经把「榜里有什么歌」摆出来了，封面行只是它的信息子集。
 */

/**
 * 榜单精选取几排。
 *
 * 改造前是写死的「两列 × 两排」= 4 张，现在列数随内容区实测宽度浮动，**排数不动**：
 * 只有列数变、排数不变，宽屏才是「同一块版式铺得更开」，而不是「下面又长出一截」。
 *
 * 这是**首页策略**：排行榜页（/charts）整页都是同一批卡，排数由榜单条数决定。
 * 卡片几何（最小宽度 / 列数上下限 / 每卡曲目条数）与 /charts 共用，见 ChartSpotlight。
 */
const SPOTLIGHT_ROWS = 2;
/** 首页「榜单精选」一次取回的榜单条数：刚好铺满上限列数 × 排数，多取是白拿 */
const SPOTLIGHT_FETCH = SPOTLIGHT_MAX_COLS * SPOTLIGHT_ROWS;

/**
 * 首页两条横滚行（新歌速递 / 推荐歌单）各自装多少张卡。
 *
 * 两行取同一个数：一条 20 一条 30 时，滑到底的时间不一样、右箭头消失的位置
 * 也不一样，用户会以为其中一行没加载完。20 是原来新歌速递的口径（一次请求的量），
 * 也够铺满宽屏再滑一屏。
 */
const HOME_ROW_COUNT = 20;

export function DiscoverPage(): React.JSX.Element {
  const activeSourceId = useMusicSourceStore((s) => s.activeSourceId);
  return activeSourceId === "local" ? <LocalHome /> : <OnlineHome activeSourceId={activeSourceId} />;
}

function OnlineHome({ activeSourceId }: { activeSourceId: string }): React.JSX.Element {
  const navigate = useNavigate();
  const tr = useT();
  const active = useKeepAliveActive();
  const play = usePlayerStore((s) => s.play);

  /** 稳定回调：封面卡 memo 的前提（卡片只把数据项递回来） */
  const openPlaylist = useCallback(
    (p: Playlist): void => {
      void navigate({
        to: "/playlist/$platform/$id",
        params: { platform: p.platform, id: p.id },
      });
    },
    [navigate],
  );

  // 功能面门控（v4 契约）：数据包声明当前源有没有新歌流/歌单载体、还有没有
  // 任何源有榜单。不支持的区块/快捷入口直接不渲染，也不发对应请求；
  // 未声明（旧包）一律按支持处理，页面与门控上线前完全一致。
  const order = useListPreferences((prefs) => prefs.order);
  const hidden = useListPreferences((prefs) => prefs.hidden);
  const supportsLatest = useSourceSupports(activeSourceId, "latest");
  const supportsPlaylists = useSourceSupports(activeSourceId, "playlists");
  const supportsChartEntry = useAnySourceSupports("charts");
  const showLatest = supportsLatest && !hidden.includes("latest");
  const showPlaylists = supportsPlaylists && !hidden.includes("playlists");
  // 热门榜单区块跟随当前音源（getCharts(activeSourceId)），按当前源判断
  const showCharts = useSourceSupports(activeSourceId, "charts") && !hidden.includes("charts");

  // 注册表世代：装/卸/换数据包后 +1。本页是 keep-alive 常驻页，effect 依赖
  // 只有 activeSourceId 的话，卸载包后旧榜单/歌单/新歌会一直残留（id 没变、
  // 门控对空注册表保守放行，两个依赖都不动，effect 永不重跑）。
  const metaGeneration = useSourceRegistryStore((s) => s.generation);

  const [songs, setSongs] = useState<Track[]>([]);
  const [playlists, setPlaylists] = useState<Playlist[]>([]);
  const [charts, setCharts] = useState<Chart[]>([]);
  const [latestState, setLatestState] = useState<"loading" | "ready" | "error">("loading");
  const [playlistState, setPlaylistState] = useState<"loading" | "ready" | "error">("loading");
  const [chartState, setChartState] = useState<"loading" | "ready" | "error">("loading");
  const [latestRetry, setLatestRetry] = useState(0);
  const [playlistRetry, setPlaylistRetry] = useState(0);
  const { results, load, prefetch, retry, playChart } = useChartDetails(activeSourceId, metaGeneration);
  const chartRequest = useRef<symbol | null>(null);
  // 骨架和真实卡片共用一个网格和列数，加载完成时不重建尺寸监听。
  const spotlightGridMounted = showCharts && (chartState === "loading" || charts.length > 0);
  const { gridRef: spotlightRef, cols: spotlightCols } = useSpotlightColumns(spotlightGridMounted);
  /**
   * 首页「榜单精选」实际展示的条数 = 实测列数 × 排数，再被真实拿到的榜单数封顶。
   *
   * 它是**派生值**而不是 state：列数一变，条数和「拉哪几个榜的详情」都要跟着变，
   * 三处（展示、详情 effect、刷新）读同一个数才不会各算各的。
   */
  const spotlightCount = Math.min(charts.length, spotlightCols * SPOTLIGHT_ROWS);
  /** 刷新按钮的在飞态（只挡重复点击，不挡卡片渲染） */
  const [refreshing, setRefreshing] = useState(false);
  const [enginePhase, setEnginePhase] = useState(() => engineSnapshot().phase);
  const pluginsMissing = useSourceRegistryStore(state => state.ready && !state.catalog.length);
  useEffect(() => {
    if (!active) return;
    setEnginePhase(engineSnapshot().phase);
    return onEnginePhaseChange(setEnginePhase);
  }, [active]);

  // 新歌速递 + 推荐歌单（跟随音源；功能面声明不支持时跳过请求，区块同步隐藏）
  useVisibleRequest(useCallback(() => {
    let cancelled = false;
    setSongs([]);
    if (!showLatest) return;
    setLatestState("loading");
    void sourceApi.getLatestSongs(activeSourceId, HOME_ROW_COUNT, 0).then((tracks) => {
      if (cancelled) return;
      setSongs(Array.isArray(tracks) ? tracks.slice(0, HOME_ROW_COUNT) : []);
      setLatestState("ready");
    }).catch(() => { if (!cancelled) setLatestState("error"); });
    return () => { cancelled = true; };
  }, [showLatest, activeSourceId]), `${metaGeneration}:${latestRetry}`);

  useVisibleRequest(useCallback(() => {
    let cancelled = false;
    setPlaylists([]);
    if (!showPlaylists) return;
    setPlaylistState("loading");
    void getRecommendations(activeSourceId, null, 1).then((items) => {
      if (cancelled) return;
      setPlaylists(Array.isArray(items) ? items.slice(0, HOME_ROW_COUNT) : []);
      setPlaylistState("ready");
    }).catch(() => { if (!cancelled) setPlaylistState("error"); });
    return () => { cancelled = true; };
  }, [showPlaylists, activeSourceId]), `${metaGeneration}:${playlistRetry}`);

  // 热门榜单 —— 跟随当前音源（与 /charts 页面同口径；全源聚合会混入其它源的榜，
  // 点进详情后该 chart 不属于当前源，详情页拿不到标题）。没有任何源有榜单时跳过。
  useVisibleRequest(useCallback(() => {
    const request = Symbol();
    chartRequest.current = request;
    setRefreshing(false);
    setCharts([]);
    if (!showCharts) return;
    setChartState("loading");
    void loadChartList(activeSourceId, metaGeneration).then((items) => {
      if (request !== chartRequest.current) return;
      setCharts(Array.isArray(items) ? items.slice(0, SPOTLIGHT_FETCH) : []);
      setChartState("ready");
    }).catch(() => { if (request === chartRequest.current) setChartState("error"); });
    return () => {
      chartRequest.current = null;
    };
  }, [showCharts, activeSourceId, metaGeneration]));

  useEffect(() => {
    if (!showCharts || !active) return;
    for (const chart of charts.slice(0, spotlightCount)) prefetch(chart);
  }, [charts, showCharts, spotlightCount, prefetch, active]);

  const refreshSpotlight = async (): Promise<void> => {
    if (refreshing) return;
    const request = Symbol();
    chartRequest.current = request;
    setRefreshing(true);
    if (!charts.length) setChartState("loading");
    try {
      const list = await loadChartList(activeSourceId, metaGeneration);
      if (request !== chartRequest.current) return;
      const fresh = list.slice(0, SPOTLIGHT_FETCH);
      setCharts(fresh);
      setChartState("ready");
      await Promise.all(fresh.slice(0, spotlightCols * SPOTLIGHT_ROWS).map((chart) => load(chart, true)));
    } catch {
      if (request === chartRequest.current) {
        if (!charts.length) setChartState("error");
        toastError("榜单刷新失败，请重试");
      }
    } finally {
      if (request === chartRequest.current) setRefreshing(false);
    }
  };

  /** 榜单卡片打开：节目型榜单走节目列表，普通榜单走歌曲榜单详情。 */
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

  const sourceLabel = useSourceLabel(activeSourceId);

  return (
    <div className="flex h-full min-w-0 flex-col overflow-y-auto pb-5 [&>*]:shrink-0 codex:mx-auto codex:max-w-[1440px]">
      {/* 首页通告栏（后端 display & 2）：没通告时组件自己返回 null，不留空白 */}
      <NoticeBarHost />
      {!hidden.includes("shortcuts") && (
        <div style={{ order: order.indexOf("shortcuts") + 1 }}>
          <DiscoveryShortcuts sourceLabel={sourceLabel} songs={songs} playlists={playlists} charts={charts}
            showLatest={supportsLatest} showPlaylists={supportsPlaylists} showCharts={supportsChartEntry} />
        </div>
      )}

      {enginePhase === "error" && (
        <section className="mt-4 px-6">
          <div className="flex flex-wrap items-center gap-3 rounded-xl border border-border/55 bg-foreground/[0.02] px-4 py-3 dark:bg-foreground/[0.035] codex:border-border codex:bg-card">
            <PackageOpen className="h-4 w-4 shrink-0 text-primary" />
            <div className="min-w-0 flex-1 text-xs leading-relaxed text-muted-foreground">
              音源引擎未能启动，搜索、歌单、榜单、歌词与在线试听暂不可用；请重启应用重试。
            </div>
          </div>
        </section>
      )}
      {enginePhase !== "error" && pluginsMissing && (
        <section className="mt-4 px-6">
          <div className="flex flex-wrap items-center gap-3 rounded-xl border border-border/55 bg-foreground/[0.02] px-4 py-3 dark:bg-foreground/[0.035] codex:border-border codex:bg-card">
            <PackageOpen className="h-4 w-4 shrink-0 text-primary" />
            <div className="min-w-0 flex-1 text-xs leading-relaxed text-muted-foreground">
              在插件中心启用一个音乐平台，即可查找歌曲、浏览歌单和在线播放。
            </div>
            <button
              type="button"
              onClick={() =>
                void navigate({ to: "/settings/$section", params: { section: "source-package" } })
              }
              className="rounded-full border border-border px-3 py-1.5 text-xs font-medium transition-colors hover:bg-accent hover:text-accent-foreground"
            >
              去安装
            </button>
          </div>
        </section>
      )}

      {!hidden.includes("mix") && <div style={{ order: order.indexOf("mix") + 1 }}><LocalMixSection /></div>}

      {/* 榜单精选（跟随当前音源；当前源没声明榜单时整块隐藏）。
          列数随内容区实测宽度浮动（见 useSpotlightColumns）：左封面 + 右前三首。
          比原来的横向封面行多给了一层信息，所以原来那条「热门榜单」行已经删掉，
          不再重复展示同一批榜单。 */}
      {showCharts && (
      <section style={{ order: order.indexOf("charts") + 1 }} className="mt-6 px-6">
        <SectionTitle
          title={tr("discovery.section.charts")}
          action={
            <div className="flex items-center gap-3">
              <button
                type="button"
                onClick={() => void refreshSpotlight()}
                disabled={refreshing || chartState === "loading"}
                title={tr("discovery.refreshCharts")}
                aria-label={tr("discovery.refreshCharts")}
                className="text-muted-foreground transition-colors hover:text-foreground disabled:opacity-50"
              >
                <RefreshCw className={cn("h-3.5 w-3.5", refreshing && "animate-spin")} />
              </button>
              <button
                type="button"
                onClick={() => void navigate({ to: "/charts" })}
                className="flex items-center gap-0.5 text-xs text-muted-foreground transition-colors hover:text-foreground"
              >
                {tr("discovery.allCharts")}
                <ChevronRight className="h-3 w-3" />
              </button>
            </div>
          }
        />
        {chartState === "error" ? (
          <ShelfRetry section={tr("discovery.section.charts")} disabled={refreshing} onRetry={() => void refreshSpotlight()} />
        ) : !spotlightGridMounted ? (
          <EmptyState variant="block" size="sm" className="py-8" icon={BarChart3} title="暂无榜单" />
        ) : (
          <div
            ref={spotlightRef}
            className={cn("grid gap-4", chartState === "loading" && "motion-safe:animate-pulse")}
            style={{ gridTemplateColumns: `repeat(${spotlightCols}, minmax(0, 1fr))` }}
          >
            {chartState === "loading" ? (
              <ChartPlaceholders count={spotlightCols * SPOTLIGHT_ROWS} label={tr("discovery.loading.charts")} />
            ) : charts.slice(0, spotlightCount).map((c) => (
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
      </section>
      )}

      {/* 新歌速递（跟随当前源；当前源无新歌流时整块隐藏） */}
      {showLatest && (
      <section style={{ order: order.indexOf("latest") + 1 }} className="mt-6 px-6">
        <SectionTitle
          title={tr("discovery.section.latest")}
          action={
            <button
              type="button"
              onClick={() => void navigate({ to: "/daily" })}
              className="flex items-center gap-0.5 text-xs text-muted-foreground transition-colors hover:text-foreground"
            >
              {tr("discovery.moreReleases")}
              <ChevronRight className="h-3 w-3" />
            </button>
          }
        />
        {latestState === "loading" ? (
          <CoverRowSkeleton label={tr("discovery.loading.latest")} count={HOME_ROW_COUNT} />
        ) : latestState === "error" ? (
          <ShelfRetry section={tr("discovery.section.latest")} onRetry={() => setLatestRetry(value => value + 1)} />
        ) : songs.length === 0 ? (
          <EmptyState variant="block" size="sm" className="py-8" icon={Sparkles} title="暂无新歌" />
        ) : (
          <HorizontalScroller>
            {songs.map((t, i) => (
              <TrackCard
                key={`${t.id}-${i}`}
                track={t}
                onPlay={() => void play(t)}
              />
            ))}
          </HorizontalScroller>
        )}
      </section>
      )}

      {/* 推荐歌单（跟随当前源；当前源无歌单载体时整块隐藏） */}
      {showPlaylists && (
      <section style={{ order: order.indexOf("playlists") + 1 }} className="mt-6 px-6">
        <SectionTitle
          title={tr("discovery.section.playlists")}
          action={
            <button
              type="button"
              onClick={() => void navigate({ to: "/playlists" })}
              className="flex items-center gap-0.5 text-xs text-muted-foreground transition-colors hover:text-foreground"
            >
              {tr("discovery.playlistHub")}
              <ChevronRight className="h-3 w-3" />
            </button>
          }
        />
        {playlistState === "loading" ? (
          <CoverRowSkeleton label={tr("discovery.loading.playlists")} count={HOME_ROW_COUNT} />
        ) : playlistState === "error" ? (
          <ShelfRetry section={tr("discovery.section.playlists")} onRetry={() => setPlaylistRetry(value => value + 1)} />
        ) : playlists.length === 0 ? (
          <EmptyState variant="block" size="sm" className="py-8" icon={Disc3} title="暂无推荐歌单" />
        ) : (
          // 与「新歌速递」同款横向滚动行（同宽卡片、同箭头、同滚轮转横滚）。
          // 此前是一行静态网格（CoverGrid maxRows={1}），滑不动也点不到被裁掉的歌单。
          <HorizontalScroller>
            {playlists.map((p) => (
              <CoverCard
                key={p.id}
                layout="row"
                name={p.name}
                picUrl={p.picUrl}
                subtitle={p.playCount ? `${formatPlayCount(p.playCount)}次播放` : ""}
                item={p}
                onPick={openPlaylist}
              />
            ))}
          </HorizontalScroller>
        )}
      </section>
      )}
    </div>
  );
}

/**
 * 区块空态：图标 + 一句话说明，虚线框轻量占位。
 * 替换此前的裸文本 <p>——空态与正常内容共用同一版式骨架（圆角容器），
 * 数据到达后切换不会产生明显的排版跳变。
 */
/* 空态统一走 @/components/common/EmptyState（原先的本地 EmptyBlock 已并入） */
