import { CircleAlert } from "lucide-react";

import { GridSkeleton, RowsSkeleton, SkeletonStatus } from "@/components/ui/skeleton";
import { Button } from "@/components/ui/button";
import { useT } from "@/lib/i18n";

/**
 * 骨架屏（UX 审查 High：加载超过 300ms 必须有形状反馈，「加载中…」文字算空白态）。
 * 形状对齐真实内容：曲目行 = 封面块 + 标题/副标题条 + 时长条；
 * 封面卡 = 方图 + 两行文字条（宽度与 CoverCard 一致）。
 * 整体 aria-hidden + animate-pulse，替换真实内容时无布局跳动。
 */

/** 曲目列表骨架（歌单 / 榜单 / 歌手 / 专辑详情共用）——形状实现收敛到 `ui/skeleton` */
export function TrackRowsSkeleton(props: { rows?: number }): React.JSX.Element {
  return <RowsSkeleton rows={props.rows ?? 8} />;
}

/** 封面网格骨架（与 CoverGrid 同为 auto-fill 128px 列，占位形状一致） */
export function CoverGridSkeleton(props: { count?: number }): React.JSX.Element {
  return <GridSkeleton count={props.count ?? 8} />;
}

/** 与首页两条横向滚动行共用相同的封面、行高及间隔，静态占位也能预留整行。 */
export function CoverRowSkeleton({ label, count }: { label: string; count: number }) {
  return (
    <>
      <SkeletonStatus label={label} />
      <div aria-hidden className="flex gap-3 overflow-hidden pb-2 motion-safe:animate-pulse">
        {Array.from({ length: count }, (_, i) => (
          <div key={i} className="w-32 shrink-0">
            <div className="aspect-square rounded-xl bg-gradient-to-br from-muted to-foreground/[0.07] ring-1 ring-inset ring-foreground/[0.035]" />
            <div className="mt-2.5 flex items-center text-xs leading-relaxed h-[1lh]">
              <div className="h-2.5 rounded-full bg-foreground/10" style={{ width: i % 2 ? "68%" : "84%" }} />
            </div>
            <div className="mt-0.5 flex h-[1lh] items-center text-2xs">
              <div className="h-2 rounded-full bg-foreground/[0.055]" style={{ width: i % 3 ? "42%" : "56%" }} />
            </div>
          </div>
        ))}
      </div>
    </>
  );
}

export function ShelfRetry({ section, onRetry, disabled }: {
  section: string; onRetry: () => void; disabled?: boolean;
}) {
  const tr = useT();
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border/65 bg-muted/30 px-4 py-3">
      <span role="status" className="flex items-center gap-2 text-xs text-muted-foreground">
        <CircleAlert size={15} aria-hidden />
        {tr("discovery.loadFailed", { section })}
      </span>
      <Button variant="outline" size="xs" onClick={onRetry} disabled={disabled}>{tr("common.retry")}</Button>
    </div>
  );
}

/** 详情页错误态：图标 + 原因 + 重试按钮（避免死胡同，审查 No Results 规范） */
export function ErrorRetry(props: {
  message: string;
  onRetry: () => void;
}): React.JSX.Element {
  return (
    <div className="flex flex-col items-center gap-3 py-12 text-center">
      <CircleAlert className="h-8 w-8 text-muted-foreground/50" />
      <p className="max-w-md text-sm text-destructive">{props.message}</p>
      <Button
        onClick={props.onRetry}
      >
        重试
      </Button>
    </div>
  );
}

/**
 * 全量拉取的进度带（`usePagedList` 的 all 模式）。
 *
 * 分母未知（多数音源不回总数），所以是不定长流动条，已加载条数由列表底部的
 * `ListLoadProgress` 给出，不做假百分比。原先只在歌手页本地定义，现在专辑 /
 * 每日新歌 / 有声节目 / 歌单广场 / 搜索也走 all 模式，抽到这里共用一份。
 */
export function LoadBar(): React.JSX.Element {
  return (
    <div
      role="progressbar"
      aria-label="正在加载全部内容"
      aria-valuetext="加载中"
      className="relative h-0.5 w-full overflow-hidden bg-secondary"
    >
      <div className="qm-progress-bar absolute inset-y-0 w-1/3 bg-primary" />
    </div>
  );
}

/**
 * all 模式的列表底部提示：**只在还没拉完时出现**，收尾后整条消失。
 *
 * 2026-10-30 用户要求（m05614）：列表一律进页即拉全量，不做滚动续页，因此底部
 * 不再有「继续下拉加载更多」「已经到底了」这类终态文案 —— 到底就是到底，不需要
 * 再告诉用户一次。加载中才提示，并同时给出已加载条数（分母未知，不给假百分比）。
 */
export function ListLoadProgress(props: {
  /** usePagedList 的 finished：整轮拉完就没有任何底部文案 */
  finished: boolean;
  /** 已加载条数 */
  count: number;
  /** 条数名词（默认「歌曲」） */
  noun?: string;
  /** 条数单位（默认「首」） */
  unit?: string;
}): React.JSX.Element | null {
  if (props.finished) return null;
  const noun = props.noun ?? "歌曲";
  const unit = props.unit ?? "首";
  return (
    <div role="status" className="py-4 text-center text-xs text-muted-foreground">
      正在加载其余{noun}… 已加载 {props.count} {unit}
    </div>
  );
}
