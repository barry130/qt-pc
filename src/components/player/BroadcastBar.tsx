import { useLocation, useNavigate } from "@tanstack/react-router";
import { Antenna, Pause, Play, RefreshCw, Square, Volume2 } from "lucide-react";
import { useBroadcastStore } from "@/stores/broadcast";
import { Button } from "@/components/ui";
import { useT } from "@/lib/i18n";
import { qtresImageSrc } from "@/lib/lrc";
import { useAppearanceStore } from "@/stores/appearance";
import { isPlaybackPage } from "@/lib/playback-page";
import { cn } from "@/lib/utils";

export function BroadcastBar(): React.JSX.Element {
  const t = useT();
  const navigate = useNavigate();
  const status = useBroadcastStore(s => s.status);
  const station = useBroadcastStore(s => s.currentStation);
  const cover = qtresImageSrc(station?.cover);
  const pause = useBroadcastStore(s => s.pause);
  const resume = useBroadcastStore(s => s.resume);
  const retry = useBroadcastStore(s => s.retry);
  const stop = useBroadcastStore(s => s.stop);
  const volume = useBroadcastStore(s => s.volume);
  const setVolume = useBroadcastStore(s => s.setVolume);
  const failed = status.state === "error";
  const codex = useAppearanceStore((state) => state.preference.uiTheme === "codex");
  const pathname = useLocation().pathname;
  const compactLayout = codex && !isPlaybackPage(pathname);
  // 默认主题非播放页：与 PlayerBar 同一套播放坞外观（外框底部的圆角条）
  const docked = !codex && !isPlaybackPage(pathname);
  return (
    <div className={cn(
      "relative z-20 flex h-20 shrink-0 items-center gap-4",
      docked ? "h-[74px] w-full rounded-xl border border-border/45 bg-card/75 px-4 shadow-[0_4px_20px_-6px_rgba(0,0,0,0.12),inset_0_1px_0_rgba(255,255,255,0.4)] backdrop-blur-xl dark:shadow-[0_6px_24px_-8px_rgba(0,0,0,0.45),inset_0_1px_0_rgba(255,255,255,0.06)]" : "border-t border-border/70 bg-background px-6",
      compactLayout && "h-auto min-h-20 flex-wrap gap-3 py-3",
    )}>
      <button type="button" className="flex min-w-0 flex-1 items-center gap-3 rounded-md text-left focus-visible:ring-2 focus-visible:ring-ring" aria-label={t("listening.live.open")} onClick={() => void navigate({ to: "/broadcast/playing" })}>
        <span className={cn("flex h-12 w-12 shrink-0 items-center justify-center overflow-hidden rounded-lg bg-muted", compactLayout && "h-11 w-11")}>
          {cover ? <img src={cover} alt="" className="h-full w-full object-contain" /> : <Antenna className="h-6 w-6 text-primary" />}
        </span>
        <span className="min-w-0"><span className="block truncate text-sm font-medium">{status.stationName}</span><span className="block text-xs text-muted-foreground">{t(failed ? "listening.live.retryHint" : status.state === "paused" ? "listening.live.paused" : status.state === "buffering" ? "listening.live.connecting" : "listening.live.barStatus")}</span></span>
      </button>
      <label className="flex shrink-0 items-center gap-2 text-muted-foreground">
        <Volume2 aria-hidden="true" className="h-4 w-4" />
        <input type="range" min={0} max={1} step={0.05} value={volume} aria-label={t("broadcast.volume")}
          className="w-24 accent-primary" onChange={event => setVolume(Number(event.target.value))} />
      </label>
      <Button icon={failed ? <RefreshCw /> : status.state === "playing" ? <Pause /> : <Play />} disabled={status.state === "buffering" || (failed && !station)}
        onClick={() => void (failed ? retry() : status.state === "playing" ? pause() : resume())}>{t(failed ? "common.retry" : status.state === "playing" ? "player.pause" : "listening.fm.resume")}</Button>
      <Button variant="ghost" icon={<Square />} onClick={stop}>{t("listening.live.stop")}</Button>
    </div>
  );
}
