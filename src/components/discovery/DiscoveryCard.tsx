import { useRef, useState } from "react";
import { ArrowUpRight, LoaderCircle, type LucideIcon } from "lucide-react";
import { qtresImageSrc } from "@/lib/lrc";
import { useT } from "@/lib/i18n";
import { cn } from "@/lib/utils";
import { toastError } from "@/stores/toast";

const TONES = {
  sage: { cover: "bg-[#628780]", footer: "bg-[#324f49]" },
  plum: { cover: "bg-[#856676]", footer: "bg-[#563d4d]" },
  ocean: { cover: "bg-[#587c91]", footer: "bg-[#2e4b60]" },
  clay: { cover: "bg-[#ad7d61]", footer: "bg-[#704d3b]" },
  olive: { cover: "bg-[#8b9169]", footer: "bg-[#4e573c]" },
  slate: { cover: "bg-[#747e96]", footer: "bg-[#424c66]" },
  charcoal: { cover: "bg-[#787b7a]", footer: "bg-[#424645]" },
} as const;

export function DiscoveryCard(props: {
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
}): React.JSX.Element {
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
        className={cn(
          "block w-full overflow-hidden rounded-lg text-left text-white transition-shadow duration-base hover:shadow-raised focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background codex:grid codex:min-w-0 codex:flex-1 codex:grid-cols-[3.5rem_minmax(0,1fr)] codex:content-start codex:gap-x-3 codex:gap-y-1 codex:bg-transparent codex:p-4 codex:text-foreground codex:hover:shadow-none",
          tone.footer,
        )}
      >
        <div className={cn("relative aspect-square overflow-hidden text-white codex:col-start-1 codex:row-span-2 codex:row-start-1 codex:w-14 codex:rounded-lg codex:bg-muted", tone.cover)}>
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
              <div className="flex h-3/4 w-3/4 items-center justify-center rounded-full border border-white/15 codex:border-transparent">
                <div className="flex h-3/4 w-3/4 items-center justify-center rounded-full border border-white/25 codex:border-transparent">
                  <Icon className="h-1/2 w-1/2 text-white/75 codex:h-6 codex:w-6 codex:text-muted-foreground" strokeWidth={1} />
                </div>
              </div>
            </div>
          )}
          <div className="absolute inset-0 bg-gradient-to-b from-black/60 via-transparent to-black/35 codex:hidden" />
          <div className="absolute inset-x-0 top-0 flex items-start gap-2 p-3 codex:hidden">
            <Icon className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
            <h2 className="min-w-0 text-base font-semibold leading-snug">{props.title}</h2>
          </div>
          {!props.actions ? <ArrowUpRight aria-hidden="true" className="absolute bottom-4 right-4 h-5 w-5 text-white/85 codex:hidden" /> : null}
        </div>
        <h2 className="hidden min-w-0 truncate text-sm font-medium codex:col-start-2 codex:row-start-1 codex:block">{props.title}</h2>
        <div className="min-h-16 px-3 py-2.5 codex:col-start-2 codex:row-start-2 codex:min-h-0 codex:p-0">
          <p className="truncate text-sm font-medium leading-6 codex:text-xs codex:font-normal codex:leading-5" title={props.description}>{props.description}</p>
          <p className="truncate text-xs leading-5 text-white/80 codex:text-muted-foreground" title={props.subtitle}>{props.subtitle}</p>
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
}): React.JSX.Element {
  const translate = useT();
  const inFlight = useRef(false);
  const [pending, setPending] = useState(false);
  const Icon = pending || props.loading ? LoaderCircle : props.icon;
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
        "flex shrink-0 items-center justify-center rounded-full transition-transform duration-fast focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white focus-visible:ring-offset-2 focus-visible:ring-offset-black disabled:cursor-wait disabled:opacity-60 motion-safe:enabled:hover:scale-110 codex:rounded-lg codex:focus-visible:ring-ring codex:focus-visible:ring-offset-background codex:motion-safe:enabled:hover:scale-100",
        props.secondary ? "h-8 w-8 bg-black/40 text-white hover:bg-black/60 codex:bg-secondary codex:text-foreground codex:hover:bg-accent" : "h-10 w-10 bg-white text-zinc-900 hover:bg-white/90 codex:h-8 codex:w-8 codex:bg-foreground codex:text-background codex:hover:bg-foreground/85",
      )}
    >
      <Icon aria-hidden="true" className={cn("h-4 w-4", (pending || props.loading) && "animate-spin motion-reduce:animate-none")} />
    </button>
  );
}
