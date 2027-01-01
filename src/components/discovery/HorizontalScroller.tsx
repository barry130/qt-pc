import { Children, useEffect, useRef, useState } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { cn } from "@/lib/utils";

/** 首页卡片行通过原生横滑或左右箭头翻页，纵向滚轮交给所在页面。 */
export function HorizontalScroller(props: {
  children: React.ReactNode;
  variant?: "default" | "discovery";
  codexGrid?: boolean;
}): React.JSX.Element {
  const ref = useRef<HTMLDivElement | null>(null);
  const [atStart, setAtStart] = useState(true);
  const [atEnd, setAtEnd] = useState(true);
  const childCount = Children.toArray(props.children).length;

  const syncEdges = (): void => {
    const el = ref.current;
    if (!el) return;
    const max = el.scrollWidth - el.clientWidth;
    setAtStart(el.scrollLeft <= 1);
    setAtEnd(el.scrollLeft >= max - 1);
  };

  useEffect(() => {
    syncEdges();
    const el = ref.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(syncEdges);
    ro.observe(el);
    return () => ro.disconnect();
  }, [childCount]);

  const scrollByPage = (dir: 1 | -1): void => {
    const el = ref.current;
    if (!el) return;
    el.scrollBy({
      left: dir * Math.max(240, el.clientWidth * 0.8),
      behavior: window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth",
    });
  };

  return (
    <div className={cn("group/scroller relative", props.codexGrid && "codex:@container")}>
      <div
        ref={ref}
        data-scroll-axis="x"
        onScroll={syncEdges}
        className={cn(
          "flex snap-x overflow-x-auto pb-2 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden",
          props.variant === "discovery" ? "gap-4 rounded-lg p-1" : "gap-3",
          props.codexGrid && "codex:grid codex:grid-cols-1 codex:gap-3 codex:overflow-visible codex:p-0 codex:@min-[32rem]:grid-cols-2 codex:@min-[56rem]:grid-cols-3",
        )}
      >
        {props.children}
      </div>

      <div className={cn("pointer-events-none absolute inset-x-0 z-10", props.variant === "discovery" ? "inset-y-1" : `top-0 ${COVER_H}`, props.codexGrid && "codex:hidden")}>
        <ScrollArrow side="left" hidden={atStart} alwaysVisible={props.variant === "discovery"} onClick={() => scrollByPage(-1)} />
        <ScrollArrow side="right" hidden={atEnd} alwaysVisible={props.variant === "discovery"} onClick={() => scrollByPage(1)} />
      </div>
    </div>
  );
}

/** 横向卡片行里的卡片固定 `w-32`（128px），封面是 `aspect-square` → 封面方块恒为 128px */
const COVER_H = "h-32";

function ScrollArrow(props: {
  side: "left" | "right";
  hidden: boolean;
  alwaysVisible?: boolean;
  onClick: () => void;
}): React.JSX.Element | null {
  if (props.hidden) return null;
  return (
    <button
      type="button"
      aria-label={props.side === "left" ? "向左滚动" : "向右滚动"}
      onClick={props.onClick}
      className={cn(
        "pointer-events-auto absolute top-1/2 flex h-8 w-8 -translate-y-1/2 items-center justify-center rounded-full border border-border bg-card/90 text-foreground shadow-raised transition-opacity hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring group-hover/scroller:opacity-100 group-focus-within/scroller:opacity-100",
        props.alwaysVisible ? "opacity-100" : "opacity-0",
        props.side === "left" ? "left-0" : "right-0",
      )}
    >
      {props.side === "left" ? (
        <ChevronLeft className="h-4 w-4" />
      ) : (
        <ChevronRight className="h-4 w-4" />
      )}
    </button>
  );
}
