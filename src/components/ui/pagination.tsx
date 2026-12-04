import { ChevronLeft, ChevronRight } from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "./button";

/**
 * 翻页条：全应用唯一的「上一页 · 位置 · 下一页」外观。
 *
 * 以前三处各画一版：曲库维护是默认按钮 +「1 / 3」，听歌报告是描边小按钮 + 左侧「共 N 条」，
 * 播客字幕是幽灵按钮 +「前 200 句 / 后 200 句」，按钮档位、对齐和文字层级都不一样。
 * 现在统一为：左侧可选摘要（`summary`），右侧（或居中）一组「‹ 上一页 · 位置 · 下一页 ›」。
 *
 * 组件只管外观与语义，不做分页计算：能否前后翻（`canPrev` / `canNext`）和位置文字由调用方给出，
 * 偏移量、页码、加载中禁用这些业务条件留在页面里，套组件时不必改动原有的边界判断。
 */
export function Pagination(props: {
  /** 左侧摘要（「共 120 条 · 1-30」），不传则只有翻页组 */
  summary?: React.ReactNode;
  /** 两个按钮之间的位置文字（「2 / 5」「201–400 / 1000」） */
  status?: React.ReactNode;
  canPrev: boolean;
  canNext: boolean;
  onPrev: () => void;
  onNext: () => void;
  /** 按钮文字（同时是读屏名称），默认「上一页」/「下一页」 */
  prevLabel?: string;
  nextLabel?: string;
  /** 没有摘要时翻页组的位置：end 靠右（默认，列表底部）；center 居中（正文上方的分段阅读） */
  align?: "end" | "center";
  /** 整条翻页导航的读屏名称，默认「分页」 */
  label?: string;
  className?: string;
}): React.JSX.Element {
  return (
    <nav
      aria-label={props.label ?? "分页"}
      className={cn(
        "flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2 text-2xs text-muted-foreground",
        props.summary == null && (props.align === "center" ? "justify-center" : "justify-end"),
        props.className,
      )}
    >
      {props.summary != null && <span className="mr-auto min-w-0 truncate tabular-nums">{props.summary}</span>}
      <div className="flex shrink-0 items-center gap-1">
        <Button
          variant="outline"
          size="xs"
          disabled={!props.canPrev}
          onClick={props.onPrev}
          icon={<ChevronLeft className="h-3.5 w-3.5" aria-hidden />}
        >
          {props.prevLabel ?? "上一页"}
        </Button>
        {props.status != null && props.status !== "" && (
          <span className="min-w-12 px-1.5 text-center tabular-nums">{props.status}</span>
        )}
        <Button
          variant="outline"
          size="xs"
          disabled={!props.canNext}
          onClick={props.onNext}
          iconRight={<ChevronRight className="h-3.5 w-3.5" aria-hidden />}
        >
          {props.nextLabel ?? "下一页"}
        </Button>
      </div>
    </nav>
  );
}
