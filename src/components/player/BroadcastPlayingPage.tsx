import { useNavigate } from "@tanstack/react-router";
import { Antenna, Pause, Play, RefreshCw, Square, Star } from "lucide-react";
import { useBroadcastStore } from "@/stores/broadcast";
import { Button, EmptyState } from "@/components/ui";
import { ListeningPageShell } from "./ListeningPageShell";
import { useT } from "@/lib/i18n";
import { qtresImageSrc } from "@/lib/lrc";
import { useLiveCaptionStore } from "@/stores/liveSubtitles";
import { showDesktopLyric } from "@/services/ipc";
import { LiveCaptionsTrigger } from "./LiveCaptionsButton";
import { useState } from "react";

export function BroadcastPlayingPage(): React.JSX.Element {
  const t = useT();
  const captionText = useLiveCaptionStore(s => s.latestText);
  const captionEnabled = useLiveCaptionStore(s => s.broadcastEnabled);
  const captionError = useLiveCaptionStore(s => s.error);
  const [desktopError, setDesktopError] = useState("");
  const navigate = useNavigate();
  const station = useBroadcastStore(s => s.currentStation);
  const cover = qtresImageSrc(station?.cover);
  const status = useBroadcastStore(s => s.status);
  const error = useBroadcastStore(s => s.playbackError);
  const favorites = useBroadcastStore(s => s.favorites);
  const toggleFavorite = useBroadcastStore(s => s.toggleFavorite);
  const pause = useBroadcastStore(s => s.pause);
  const resume = useBroadcastStore(s => s.resume);
  const retry = useBroadcastStore(s => s.retry);
  const stop = useBroadcastStore(s => s.stop);
  const volume = useBroadcastStore(s => s.volume);
  const setVolume = useBroadcastStore(s => s.setVolume);
  const live = status.state === "playing";
  const failed = status.state === "error";
  const favorite = station ? favorites.some(item => item.id === station.id) : false;
  return (
    <ListeningPageShell title={t("listening.live.title")} browse="/broadcast">
      {status.stationId ? <div className="mx-auto flex min-h-full max-w-4xl flex-col justify-center gap-8 @[44rem]:flex-row @[44rem]:items-center @[44rem]:gap-14">
        <div className="mx-auto flex aspect-square w-[min(60vw,280px)] shrink-0 items-center justify-center overflow-hidden rounded-xl bg-muted">
          {cover ? <img src={cover} alt="" className="h-full w-full object-contain" /> : <Antenna className="h-24 w-24 text-muted-foreground" />}
        </div>
        <div className="min-w-0 flex-1">
          <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground"><span className={`h-2 w-2 rounded-full ${live ? "bg-primary" : "bg-muted-foreground"}`} />{t(live ? "listening.live.playing" : failed ? "listening.live.failed" : status.state === "paused" ? "broadcast.paused" : "listening.live.connecting")}</p>
          <h2 className="mt-3 break-words text-2xl font-semibold leading-snug tracking-tight">{status.stationName}</h2>
          <p className="mt-3 text-sm text-muted-foreground">{[station?.region, station?.tags].filter(Boolean).join(" · ")}</p>
          {station?.currentProgram ? <p className="mt-4 text-sm">{t("listening.live.program", { program: station.currentProgram })}</p> : null}
          <p className="mt-3 text-xs text-muted-foreground">{status.lineName}</p>
          {error || status.error ? <p role="alert" className="mt-3 text-sm text-destructive">{error || status.error}</p> : null}
          <div className="mt-6 flex flex-wrap items-center gap-3">
            <Button variant="primary" size="lg" disabled={status.state === "buffering" || (failed && !station)} icon={failed ? <RefreshCw /> : live ? <Pause /> : <Play />}
              onClick={() => void (failed ? retry() : live ? pause() : resume())}>{t(failed ? "listening.live.reconnect" : live ? "player.pause" : status.state === "buffering" ? "listening.live.connecting" : "listening.live.resume")}</Button>
            <Button size="lg" icon={<Star fill={favorite ? "currentColor" : "none"} />} disabled={!station}
              onClick={() => { if (station) toggleFavorite(station); }}>{t(favorite ? "listening.live.unfavorite" : "listening.live.favorite")}</Button>
            <Button variant="ghost" icon={<Square />} onClick={stop}>{t("broadcast.stop")}</Button>
          </div>
          <label className="mt-8 flex max-w-sm items-center gap-4 text-sm text-muted-foreground">
            {t("player.volume")}<input aria-label={t("broadcast.volume")} className="min-w-0 flex-1 accent-primary" type="range" min={0} max={1} step={0.01} value={volume} onChange={event => setVolume(Number(event.target.value))} /><span className="w-10 text-right tabular-nums">{Math.round(volume * 100)}%</span>
          </label>
          <p className="mt-5 text-xs text-muted-foreground">{t("listening.live.hint")}</p>
          <section className="mt-6 border-t border-border/70 pt-5" aria-label={t("settings.ai.subtitleLiveCaptions")}>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-sm font-semibold">{t("settings.ai.subtitleLiveCaptions")}</h3>
              <div className="flex items-center gap-2">
                <LiveCaptionsTrigger />
                <Button size="sm" variant="ghost" onClick={() => {
                  setDesktopError("");
                  void showDesktopLyric().catch(error => setDesktopError(String(error)));
                }}>{t("broadcast.desktopLyric")}</Button>
              </div>
            </div>
            <p className="mt-3 break-words text-base leading-relaxed" role="status" aria-live="polite">
              {captionError || (status.state === "paused" ? t("broadcast.paused") : captionText || t(captionEnabled ? "broadcast.captionWaiting" : "broadcast.captionOff"))}
            </p>
            <p className="mt-3 text-xs leading-relaxed text-muted-foreground">{t("broadcast.captionHint")}</p>
            {desktopError ? <p className="mt-2 text-sm text-destructive" role="alert">{desktopError}</p> : null}
          </section>
          <Button className="mt-5" variant="outline" onClick={() => void navigate({ to: "/broadcast" })}>{t("listening.live.switch")}</Button>
        </div>
      </div> : <EmptyState icon={Antenna} title={t("listening.live.stopped")} description={t("listening.live.emptyHint")}
        action={<Button onClick={() => void navigate({ to: "/broadcast" })}>{t("listening.browse")}</Button>} />}
    </ListeningPageShell>
  );
}
