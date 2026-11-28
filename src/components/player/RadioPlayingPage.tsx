import { useNavigate } from "@tanstack/react-router";
import { Radio } from "lucide-react";
import { usePlayerStore } from "@/stores/player";
import { radioOwnsQueue, useRadioStore } from "@/stores/radio";
import { useBroadcastStore } from "@/stores/broadcast";
import { useT } from "@/lib/i18n";
import { Button, EmptyState } from "@/components/ui";
import { PlayingPage } from "@/components/PlayingPage";
import { ListeningPageShell } from "./ListeningPageShell";

/**
 * 私人 FM 播放页。FM 放的也是歌：在播时直接用普通播放页（歌词、翻译、逐字、
 * 风格、背景、右键菜单都一致），附加 FM 操作，不覆盖原有风格的布局。
 * 队列不归 FM（未开始 / 已被别的播放接管）或广播在播时，显示空态引导。
 */
export function RadioPlayingPage(): React.JSX.Element {
  const t = useT();
  const navigate = useNavigate();
  const active = useRadioStore(radioOwnsQueue);
  const error = useRadioStore(s => s.error);
  const loading = useRadioStore(s => s.loading);
  const restoring = useRadioStore(s => s.restoring);
  const stop = useRadioStore(s => s.stop);
  const hasTrack = usePlayerStore(s => s.state?.track != null);
  const broadcast = useBroadcastStore(s => s.status.state !== "idle");
  if (active && hasTrack && !broadcast) return <PlayingPage fm />;
  return (
    <ListeningPageShell title={t("nav.radio")} browse="/radio">
      <EmptyState icon={Radio} title={t(broadcast ? "listening.live.active" : restoring ? "listening.fm.restoring" : loading || active ? "listening.fm.loading" : "listening.fm.inactive")}
        description={broadcast ? t("listening.live.activeHint") : error || t(restoring ? "listening.fm.restoringHint" : loading || active ? "listening.fm.loadingHint" : "listening.fm.inactiveHint")}
        action={restoring && !broadcast
          ? <Button onClick={() => stop(false)}>{t("listening.fm.cancelRestore")}</Button>
          : <Button onClick={() => void navigate({ to: broadcast ? "/broadcast/playing" : "/radio" })}>{t(broadcast ? "listening.live.open" : "listening.fm.choose")}</Button>} />
    </ListeningPageShell>
  );
}
