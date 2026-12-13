import { useState } from "react";
import { ChevronRight } from "lucide-react";
import { qtresImageSrc } from "@/lib/lrc";
import { cn } from "@/lib/utils";
import type { DiscoveryCardProps } from "./DiscoveryCard";

export function DiscoveryGlassHero(props: DiscoveryCardProps): React.JSX.Element {
  const hero = props.layout === "hero";
  const url = qtresImageSrc(props.cover);
  const [failed, setFailed] = useState<string | null>(null);
  const hasCover = url !== null && url !== failed;
  const Icon = props.icon;

  return (
    <article data-surface-card aria-label={props.title} className={cn(
      "group/quick relative isolate flex min-w-0 items-center overflow-hidden rounded-2xl border border-border/55 bg-foreground/[0.02] transition-colors duration-base hover:border-border/80 hover:bg-foreground/[0.045] dark:bg-foreground/[0.035]",
      hero ? "min-h-[146px] bg-gradient-to-br from-primary/12 via-primary/5 to-primary/10" : "min-h-[68px]",
    )}>
      {hero && hasCover && (
        <img src={url} alt="" loading="lazy" onError={() => setFailed(url)} className="pointer-events-none absolute inset-0 -z-10 h-full w-full scale-125 object-cover opacity-20 blur-2xl saturate-125" />
      )}
      <button type="button" aria-label={props.openLabel ?? props.title} onClick={props.onOpen}
        className={cn(
          "flex min-w-0 flex-1 items-center gap-3 self-stretch text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
          hero ? "flex-row-reverse p-4" : "px-3 py-2.5",
        )}>
        <span className={cn(
          "flex shrink-0 items-center justify-center overflow-hidden rounded-xl bg-gradient-to-br from-primary/16 to-transparent text-primary ring-1 ring-inset ring-foreground/[0.07]",
          hero ? "size-[84px] border border-white/40 bg-card/60 shadow-lg dark:border-white/15" : "size-11",
        )} data-cover-art>
          {hasCover ? (
            <img src={url} alt="" loading="lazy" onError={() => setFailed(url)} className={cn(
              "size-full transition-transform duration-slow motion-safe:group-hover/quick:scale-105",
              props.containCover ? "bg-white object-contain p-1" : "object-cover",
            )} />
          ) : <Icon className={hero ? "size-7" : "size-[18px]"} aria-hidden="true" />}
        </span>
        <div className={cn("min-w-0 flex-1", hero && "flex flex-col justify-between self-stretch")}>
          <h2 className={cn("flex max-w-full items-center gap-1.5", hero
            ? "w-fit rounded-full border border-border/50 bg-background/55 px-2.5 py-1 text-2xs font-medium"
            : "text-sm font-semibold leading-tight")}>
            {hero && <Icon className="size-3.5 shrink-0 text-primary" aria-hidden="true" />}
            <span className="truncate">{props.title}</span>
            {hero && <ChevronRight className="size-3 shrink-0" aria-hidden="true" />}
          </h2>
          <div className="mt-1 min-w-0">
            <div className="flex min-w-0 items-center gap-1.5">
              {props.status && (
                <span role="status" className="inline-flex shrink-0 items-center gap-1 rounded-full bg-primary/12 px-1.5 py-0.5 text-2xs text-primary">
                  {props.playing && <span aria-hidden="true" className="size-1.5 rounded-full bg-current" />}
                  {props.status}
                </span>
              )}
              <p title={props.description} className={cn("truncate", hero ? "text-base font-semibold" : "text-xs text-muted-foreground")}>
                {props.description}
              </p>
            </div>
            {(hero || props.status) && <p className="mt-0.5 truncate text-xs text-muted-foreground" title={props.subtitle}>{props.subtitle}</p>}
          </div>
        </div>
      </button>
      {props.actions && <div className={cn("flex shrink-0 items-center gap-1 pr-2.5", hero && "flex-col gap-2")}>{props.actions}</div>}
    </article>
  );
}
