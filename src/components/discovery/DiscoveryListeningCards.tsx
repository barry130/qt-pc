import { useNavigate } from "@tanstack/react-router";
import { Antenna, ArrowUpRight, Pause, Play, Radio, RefreshCw, SkipForward, Square, X } from "lucide-react";
import { useT } from "@/lib/i18n";
import { useBroadcastStore } from "@/stores/broadcast";
import { usePlayerStore } from "@/stores/player";
import { radioOwnsQueue, useRadioStore } from "@/stores/radio";
import { DiscoveryAction, DiscoveryCard, type DiscoveryLayout } from "./DiscoveryCard";

export function FmDiscoveryCard({ layout }: { layout: DiscoveryLayout }): React.JSX.Element {
  const surface = layout === "codex" ? "overlay" : "glass";
  const translate = useT();
  const navigate = useNavigate();
  const ownsQueue = useRadioStore(radioOwnsQueue);
  const loading = useRadioStore(state => state.loading);
  const restoring = useRadioStore(state => state.restoring);
  const advancing = useRadioStore(state => state.advancing);
  const error = useRadioStore(state => state.error);
  const track = usePlayerStore(state => ownsQueue ? state.queue[state.queueIndex ?? -1] : undefined);
  const playbackStatus = usePlayerStore(state =>
    track && state.state?.track?.id === track.id && state.state.track.platform === track.platform
      ? state.state.status
      : null,
  );
  const preparing = restoring || (!ownsQueue && loading);
  const playing = ownsQueue && playbackStatus === "playing";
  const buffering = ownsQueue && (!playbackStatus || playbackStatus === "loading" || playbackStatus === "buffering");
  const failed = playbackStatus === "error";
  const description = track?.title ?? translate(error ? "discovery.fm.unavailable" : "discovery.fm.description");
  const subtitle = error ? translate("discovery.viewDetails") : track?.singer || translate("discovery.fm.subtitle");
  const status = preparing ? translate("discovery.preparing")
    : playing ? translate("listening.fm.playing")
    : buffering ? translate("listening.fm.buffering")
    : failed ? translate("discovery.playbackFailed")
    : ownsQueue ? translate("broadcast.paused")
    : undefined;
  const open = (): void => {
    void navigate({ to: ownsQueue ? "/radio/playing" : "/radio" });
  };
  return (
    <DiscoveryCard
      layout={layout}
      title={translate("nav.radio")}
      icon={Radio}
      tone="plum"
      cover={track?.picUrl}
      description={description}
      subtitle={subtitle}
      status={status}
      playing={playing}
      openLabel={translate(ownsQueue ? "listening.fm.open" : "nav.radio")}
      onOpen={open}
      actions={<>
        {preparing ? (
          <DiscoveryAction key="cancel" surface={surface} label={translate(restoring ? "listening.fm.cancelRestore" : "common.cancel")} icon={X}
            onClick={() => useRadioStore.getState().stop(false)} />
        ) : (
          <DiscoveryAction
            key={ownsQueue ? "toggle" : "start"}
            surface={surface}
            label={translate(playing ? "discovery.fm.pause" : ownsQueue ? failed ? "discovery.fm.retry" : "discovery.fm.resume" : "discovery.fm.start")}
            icon={failed ? RefreshCw : playing ? Pause : Play}
            loading={buffering}
            disabled={buffering}
            onClick={async () => {
              if (radioOwnsQueue(useRadioStore.getState())) await usePlayerStore.getState().toggle();
              else await useRadioStore.getState().start();
            }}
          />
        )}
        {ownsQueue && track && !preparing ? (
          <DiscoveryAction surface={surface} label={translate("discovery.fm.next")} icon={SkipForward} secondary loading={advancing} disabled={advancing}
            onClick={() => useRadioStore.getState().next()} />
        ) : null}
      </>}
    />
  );
}

export function BroadcastDiscoveryCard({ layout }: { layout: DiscoveryLayout }): React.JSX.Element {
  const surface = layout === "codex" ? "overlay" : "glass";
  const translate = useT();
  const navigate = useNavigate();
  const status = useBroadcastStore(state => state.status.state);
  const stationName = useBroadcastStore(state => state.status.stationName);
  const station = useBroadcastStore(state => state.currentStation);
  const error = useBroadcastStore(state => state.playbackError);
  const hasSession = status !== "idle";
  const playing = status === "playing";
  const buffering = status === "buffering";
  const failed = status === "error";
  const canRetry = !!station && station.lines.length > 0;
  const browse = (): void => { void navigate({ to: "/broadcast" }); };
  const label = failed && !canRetry ? translate("listening.browse")
    : failed ? translate("listening.live.reconnect")
    : playing ? translate("discovery.broadcast.pause")
    : buffering ? translate("listening.live.connecting")
    : translate("listening.live.resume");
  return (
    <DiscoveryCard
      layout={layout}
      title={translate("nav.broadcast")}
      icon={Antenna}
      tone="ocean"
      cover={hasSession ? station?.cover : undefined}
      containCover
      description={hasSession ? stationName || station?.name || translate("nav.broadcast") : translate("discovery.broadcast.description")}
      subtitle={hasSession ? failed || error ? translate("discovery.viewDetails")
        : station?.currentProgram || station?.region || translate("discovery.broadcast.subtitle")
        : translate("discovery.broadcast.subtitle")}
      status={hasSession ? translate(failed ? "listening.live.failed" : playing ? "listening.live.playing"
        : buffering ? "listening.live.connecting" : "broadcast.paused") : undefined}
      playing={playing}
      openLabel={translate(hasSession ? "listening.live.open" : "listening.browse")}
      onOpen={() => { void navigate({ to: hasSession ? "/broadcast/playing" : "/broadcast" }); }}
      actions={hasSession ? <>
        <DiscoveryAction
          key={station?.id ?? stationName ?? "live"}
          surface={surface}
          label={label}
          icon={failed && !canRetry ? ArrowUpRight : failed ? RefreshCw : playing ? Pause : Play}
          loading={buffering}
          disabled={buffering}
          onClick={async () => {
            const broadcast = useBroadcastStore.getState();
            if (broadcast.status.state === "idle" || (broadcast.status.state === "error" && !broadcast.currentStation?.lines.length)) browse();
            else if (broadcast.status.state === "error") await broadcast.retry();
            else if (broadcast.status.state === "playing") await broadcast.pause();
            else if (broadcast.status.state === "paused") await broadcast.resume();
          }}
        />
        <DiscoveryAction surface={surface} label={translate("listening.live.stop")} icon={Square} secondary
          onClick={() => useBroadcastStore.getState().stop()} />
      </> : undefined}
    />
  );
}
