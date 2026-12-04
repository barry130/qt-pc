import { useState } from "react";
import { RotateCcw, RotateCw } from "lucide-react";
import { Link } from "@tanstack/react-router";
import { Button, Select } from "@/components/ui";
import { capturePlayActionGeneration, usePlayerStore } from "@/stores/player";
import { setSpeed } from "@/services/ipc";
import { SPEED_OPTIONS, speedLabel } from "@/lib/fx";
import { useT } from "@/lib/i18n";
import { errMsg } from "@/lib/utils";
import { toastError } from "@/stores/toast";

export function PodcastSkip({ seconds }: { seconds: -15 | 30 }): React.JSX.Element {
  const t = useT();
  const ready = usePlayerStore((s) => s.state?.track?.platform === "podcast" &&
    s.state.playTarget?.id === s.state.track.id &&
    (s.state.status === "playing" || s.state.status === "paused") &&
    s.state.cast?.capabilities.seek !== false);
  const label = t(seconds < 0 ? "listening.podcast.rewind" : "listening.podcast.forward");
  return <Button variant="ghost" size="sm" icon={seconds < 0 ? <RotateCcw /> : <RotateCw />}
    aria-label={label} title={label} disabled={!ready} onClick={() => {
    const player = usePlayerStore.getState();
    const state = player.state;
    if (!state?.playTarget || state.track?.platform !== "podcast" || state.playTarget.id !== state.track.id ||
        state.cast?.capabilities.seek === false || !["playing", "paused"].includes(state.status)) return;
    const at = player.positionMs + seconds * 1000;
    const target = Math.max(0, player.durationMs > 0 ? Math.min(at, player.durationMs - 1) : at);
    void player.seekTo(target, capturePlayActionGeneration(), state.playTarget).catch((e) => toastError(errMsg(e)));
  }}><span className="tabular-nums">{Math.abs(seconds)}</span></Button>;
}

export function PodcastTools(): React.JSX.Element {
  const t = useT();
  const speed = usePlayerStore((s) => s.state?.speed ?? 1);
  const casting = usePlayerStore((s) => s.state?.cast != null);
  const [busy, setBusy] = useState(false);
  return <div className="flex shrink-0 flex-wrap items-center justify-end gap-3">
    <span className="text-xs text-muted-foreground">{t("listening.podcast.reader")}</span>
    <Select aria-label={t("listening.podcast.speed")} wrapperClassName="w-28" controlSize="sm" value={speed} disabled={casting || busy}
      title={casting ? t("listening.podcast.castRate") : undefined}
      onChange={(e) => {
        const state = usePlayerStore.getState().state;
        if (state?.track?.platform !== "podcast" || !state.playTarget || state.cast) return;
        setBusy(true);
        void setSpeed(Number(e.target.value), state.playTarget).catch((error) => toastError(errMsg(error)))
          .finally(() => setBusy(false));
      }}>
      {SPEED_OPTIONS.map((value) => <option key={value} value={value}>{speedLabel(value)}</option>)}
    </Select>
    <Link to="/podcast" className="text-xs text-primary hover:underline">{t("listening.podcast.library")}</Link>
  </div>;
}
