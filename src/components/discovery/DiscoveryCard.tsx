import { useRef, useState } from "react";
import { LoaderCircle, type LucideIcon } from "lucide-react";
import { qtresImageSrc } from "@/lib/lrc";
import { useT } from "@/lib/i18n";
import { cn } from "@/lib/utils";
import { toastError } from "@/stores/toast";
import { DiscoveryGlassHero } from "./DiscoveryGlassHero";

// 无封面时的方形底色：一组低彩度、同明度的深色，白字对比均 ≥4.6:1；封面图加载后被盖住。
// 2026-12-01 简约化：去掉了卡片底部的深色色条与同心圆装饰，说明文字直接落在页面底色上，
// 颜色只留在方形封面里——首页一排卡片读起来是「一排封面」，而不是一排色块。
const TONES = {
  sage: "bg-gradient-to-br from-[#688881] to-[#4f6964]",
  plum: "bg-gradient-to-br from-[#896d7d] to-[#67525e]",
  ocean: "bg-gradient-to-br from-[#628094] to-[#496171]",
  clay: "bg-gradient-to-br from-[#9e7d6c] to-[#795f52]",
  olive: "bg-gradient-to-br from-[#838b6d] to-[#646b53]",
  slate: "bg-gradient-to-br from-[#737c94] to-[#565d70]",
  charcoal: "bg-gradient-to-br from-[#797c80] to-[#5a5c60]",
} as const;

export type DiscoveryLayout = "hero" | "compact" | "codex";

export interface DiscoveryCardProps {
  layout: DiscoveryLayout;
  title: string;
  description: string;
  subtitle: string;
  icon: LucideIcon;
  tone: keyof typeof TONES;
  cover?: string | null;
  containCover?: boolean;
  openLabel?: string;
  onOpen: () => void;
  status?: string;
  playing?: boolean;
  actions?: React.ReactNode;
}

export function DiscoveryCard(props: DiscoveryCardProps): React.JSX.Element {
  if (props.layout !== "codex") return <DiscoveryGlassHero {...props} />;
  return <CodexCard {...props} />;
}

function CodexCard(props: DiscoveryCardProps): React.JSX.Element {
  const coverUrl = qtresImageSrc(props.cover);
  const [failedCover, setFailedCover] = useState<string | null>(null);
  const hasCover = coverUrl !== null && failedCover !== coverUrl;
  const tone = TONES[props.tone];
  const Icon = props.icon;
  return (
    <article
      aria-label={props.title}
      className="group/discovery relative w-[clamp(10rem,calc((100cqw-5.5rem)/6),13rem)] shrink-0 snap-start codex:flex codex:min-w-0 codex:w-auto codex:rounded-xl codex:border codex:border-border codex:bg-card codex:transition-colors codex:hover:border-input codex:hover:bg-muted/50"
    >
      <button
        type="button"
        aria-label={props.openLabel ?? props.title}
        onClick={props.onOpen}
        className="block w-full rounded-lg text-left text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background codex:grid codex:min-w-0 codex:flex-1 codex:grid-cols-[3.5rem_minmax(0,1fr)] codex:content-start codex:gap-x-3 codex:gap-y-1 codex:bg-transparent codex:p-4"
      >
        <div className={cn("relative aspect-square overflow-hidden rounded-lg text-white transition-[filter] duration-base group-hover/discovery:brightness-105 codex:col-start-1 codex:row-span-2 codex:row-start-1 codex:w-14 codex:bg-muted", tone)}>
          {hasCover ? (
            <img
              src={coverUrl}
              alt=""
              loading="lazy"
              className={cn(
                "h-full w-full transition-transform duration-slow motion-safe:group-hover/discovery:scale-105",
                props.containCover ? "bg-white object-contain p-5 codex:p-1" : "object-cover",
              )}
              onError={() => setFailedCover(coverUrl)}
            />
          ) : (
            <div className="absolute inset-0 flex items-center justify-center pt-4 codex:pt-0" aria-hidden="true">
              <Icon className="h-[28%] w-[28%] text-white/70 codex:h-6 codex:w-6 codex:text-muted-foreground" strokeWidth={1.25} />
            </div>
          )}
          <div className="absolute inset-0 bg-gradient-to-b from-black/40 via-transparent to-black/25 backdrop-blur-[1px] codex:hidden" />
          <div className="absolute inset-x-0 top-0 flex items-start gap-2 p-3 codex:hidden">
            <Icon className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
            <h2 className="min-w-0 text-base font-semibold leading-snug">{props.title}</h2>
          </div>
        </div>
        <h2 className="hidden min-w-0 truncate text-sm font-medium codex:col-start-2 codex:row-start-1 codex:block">{props.title}</h2>
        <div className="min-h-14 px-0.5 pt-2.5 codex:col-start-2 codex:row-start-2 codex:min-h-0 codex:p-0">
          <p className="truncate text-sm font-medium leading-6 codex:text-xs codex:font-normal codex:leading-5" title={props.description}>{props.description}</p>
          <p className="truncate text-xs leading-5 text-muted-foreground" title={props.subtitle}>{props.subtitle}</p>
        </div>
      </button>
      {props.actions || props.status ? (
        <div className="pointer-events-none absolute inset-x-0 top-0 flex aspect-square items-end gap-1.5 p-2 codex:static codex:aspect-auto codex:shrink-0 codex:flex-col codex:justify-center codex:gap-1 codex:p-0 codex:pr-4">
          <span role="status" className={cn("flex min-w-0 flex-1 items-center gap-1 pb-2 text-xs text-white codex:flex-none codex:pb-0 codex:text-muted-foreground", !props.status && "codex:sr-only")}>
            {props.playing ? <span aria-hidden="true" className="h-1.5 w-1.5 shrink-0 rounded-full bg-current" /> : null}
            <span className="truncate" title={props.status}>{props.status}</span>
          </span>
          <div className="pointer-events-auto flex shrink-0 items-center gap-1.5">{props.actions}</div>
        </div>
      ) : null}
    </article>
  );
}

export function DiscoveryAction(props: {
  label: string;
  icon: LucideIcon;
  onClick: () => void | Promise<void>;
  disabled?: boolean;
  loading?: boolean;
  secondary?: boolean;
  surface?: "overlay" | "glass";
}): React.JSX.Element {
  const translate = useT();
  const inFlight = useRef(false);
  const [pending, setPending] = useState(false);
  const Icon = pending || props.loading ? LoaderCircle : props.icon;
  const glass = props.surface === "glass";
  const invoke = async (): Promise<void> => {
    if (inFlight.current || props.disabled) return;
    inFlight.current = true;
    setPending(true);
    try {
      await props.onClick();
    } catch {
      toastError(translate("discovery.actionFailed"));
    } finally {
      inFlight.current = false;
      setPending(false);
    }
  };
  return (
    <button
      type="button"
      aria-label={props.label}
      title={props.label}
      aria-busy={pending || props.loading}
      disabled={props.disabled || pending}
      onClick={() => void invoke()}
      className={cn(
        glass
          ? "flex shrink-0 items-center justify-center rounded-full transition-all duration-fast focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:cursor-wait disabled:opacity-60 motion-safe:enabled:hover:scale-105"
          : "flex shrink-0 items-center justify-center rounded-full transition-transform duration-fast focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white focus-visible:ring-offset-2 focus-visible:ring-offset-black disabled:cursor-wait disabled:opacity-60 motion-safe:enabled:hover:scale-110 codex:rounded-lg codex:focus-visible:ring-ring codex:focus-visible:ring-offset-background codex:motion-safe:enabled:hover:scale-100",
        glass
          ? props.secondary
            ? "h-7 w-7 border border-border/60 bg-background/60 text-foreground/80 backdrop-blur-sm hover:border-primary/40 hover:bg-primary/10 hover:text-primary"
            : "h-8 w-8 bg-primary text-primary-foreground shadow-sm hover:brightness-110"
          : props.secondary
            ? "h-8 w-8 bg-black/40 text-white hover:bg-black/60 codex:bg-secondary codex:text-foreground codex:hover:bg-accent"
            : "h-10 w-10 bg-white text-zinc-900 hover:bg-white/90 codex:h-8 codex:w-8 codex:bg-foreground codex:text-background codex:hover:bg-foreground/85",
      )}
    >
      <Icon aria-hidden="true" className={cn(glass && props.secondary ? "h-3.5 w-3.5" : "h-4 w-4", (pending || props.loading) && "animate-spin motion-reduce:animate-none")} />
    </button>
  );
}
