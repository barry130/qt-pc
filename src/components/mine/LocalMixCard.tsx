import { useState } from "react";
import { ArrowUpRight, Music2 } from "lucide-react";
import { qtresCoverUrl } from "@/lib/lrc";

function MixCover({ url }: { url: string }): React.JSX.Element {
  const [failed, setFailed] = useState(false);
  const cover = qtresCoverUrl(url);
  return (
    <div className="flex aspect-square items-center justify-center overflow-hidden rounded-lg bg-muted shadow-sm codex:shadow-none">
      {cover && !failed ? (
        <img src={cover} alt="" loading="lazy" className="h-full w-full object-cover" onError={() => setFailed(true)} />
      ) : <Music2 className="h-7 w-7 text-muted-foreground/50" />}
    </div>
  );
}

/** 纯展示卡片；取数与路由由首页区块管理。 */
export function LocalMixCard(props: {
  title: string;
  subtitle: string;
  coverUrls: string[];
  onOpen: () => void;
}): React.JSX.Element {
  const covers = props.coverUrls.filter(Boolean).slice(0, 3);
  return (
    <button
      type="button"
      onClick={props.onOpen}
      className="group w-[clamp(12.5rem,calc((100cqw-3.5rem)/4),16rem)] min-w-0 shrink-0 snap-start rounded-xl border border-border/55 bg-foreground/[0.02] p-3.5 text-left transition-colors hover:border-primary/35 hover:bg-foreground/[0.045] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring dark:bg-foreground/[0.035] dark:hover:bg-foreground/[0.06] codex:rounded-lg codex:border-transparent codex:bg-muted/60 codex:p-3 codex:hover:border-border codex:hover:bg-muted"
    >
      <div className="mb-3 grid grid-cols-3 gap-2" aria-hidden="true">
        {[0, 1, 2].map((i) => <MixCover key={`${i}:${covers[i] ?? ""}`} url={covers[i] ?? ""} />)}
      </div>
      <div className="flex items-center justify-between gap-2">
        <span className="truncate text-sm font-semibold">{props.title}</span>
        <ArrowUpRight className="h-4 w-4 shrink-0 text-muted-foreground transition-colors group-hover:text-primary" />
      </div>
      <p className="mt-1 truncate text-xs text-muted-foreground" title={props.subtitle}>{props.subtitle}</p>
    </button>
  );
}
