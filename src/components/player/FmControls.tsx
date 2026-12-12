import { memo, useState } from "react";
import { ListMusic, RefreshCw, ThumbsDown } from "lucide-react";
import type { Track } from "@/types";
import { usePlayerStore } from "@/stores/player";
import { useRadioStore } from "@/stores/radio";
import { useT } from "@/lib/i18n";
import { cn } from "@/lib/utils";
import { Popover } from "@/components/common/Popover";
import { Button } from "@/components/ui";

/**
 * 私人 FM 的专属操作：不喜欢（仅本地推荐）+「接下来」浮层（含补充推荐）。
 * 挂在播放页歌词工具条上，与搜索歌词 / 字号 / 偏移同一行，所以四种播放页风格
 * 都保留各自的封面与歌词布局；播放、上下首、收藏、进度、音量、投屏仍由底部播放条负责。
 */
export const FmControls = memo(function FmControls(props: { track: Track }): React.JSX.Element {
  const { track } = props;
  const t = useT();
  const account = useRadioStore((s) => s.account);
  const loading = useRadioStore((s) => s.loading);
  const advancing = useRadioStore((s) => s.advancing);
  const exhausted = useRadioStore((s) => s.exhausted);
  const error = useRadioStore((s) => s.error);
  const dislike = useRadioStore((s) => s.dislike);
  const refill = useRadioStore((s) => s.refill);
  const queue = usePlayerStore((s) => s.queue);
  const index = usePlayerStore((s) => s.queueIndex);
  const upcoming = index === null ? [] : queue.slice(index + 1, index + 6);
  const [open, setOpen] = useState(false);

  return (
    <div role="group" aria-label={t("listening.fm.actions")} className="flex items-center gap-1">
      {!account ? (
        <Button variant="ghost" className="px-2 text-foreground/80" aria-label={t("listening.fm.dislike")} title={t("listening.fm.dislikeHint")}
          disabled={advancing} onClick={() => void dislike(track)}>
          <ThumbsDown className="h-3.5 w-3.5" aria-hidden />
          {t("listening.fm.dislike")}
        </Button>
      ) : null}
      <Popover
        open={open}
        onOpenChange={setOpen}
        trigger={(state) => (
          <Button variant="ghost" className={cn("px-2 text-foreground/80", state.open && "bg-accent text-foreground")}
            aria-haspopup="dialog" aria-expanded={state.open} onClick={state.toggle}>
            <ListMusic className="h-3.5 w-3.5" aria-hidden />
            {t("listening.fm.upcoming")}
          </Button>
        )}
      >
        {() => (
          <section role="dialog" aria-label={t("listening.fm.upcoming")}
            className="absolute right-0 top-full z-30 mt-2 w-72 rounded-xl border border-border bg-popover/95 p-3 text-popover-foreground shadow-raised backdrop-blur-xl">
            <div className="mb-2 flex items-center justify-between">
              <h3 className="text-xs text-muted-foreground">{t("listening.fm.upcoming")}</h3>
              <Button variant="ghost" size="xs" disabled={loading || exhausted} onClick={() => void refill()}>
                <RefreshCw className={cn("h-3 w-3", loading && "animate-spin")} aria-hidden />
                {t("listening.fm.refill")}
              </Button>
            </div>
            {upcoming.length > 0 ? (
              <ol data-testid="fm-upcoming" className="qt-dropdown-scroll flex flex-col">
                {upcoming.map((song, i) => (
                  <li key={`${song.platform}:${song.id}:${i}`} className="flex min-w-0 items-baseline gap-2 py-1 text-sm">
                    <span className="min-w-0 truncate" title={song.title}>{song.title}</span>
                    <span className="min-w-0 shrink truncate text-xs text-muted-foreground" title={song.singer}>{song.singer}</span>
                  </li>
                ))}
              </ol>
            ) : (
              <p className="py-1 text-xs text-muted-foreground">
                {t(loading ? "listening.fm.preparing" : exhausted ? "listening.fm.exhausted" : "listening.fm.emptyQueue")}
              </p>
            )}
            {error ? <p role="alert" className="mt-2 text-xs text-destructive">{error}</p> : null}
          </section>
        )}
      </Popover>
    </div>
  );
});
