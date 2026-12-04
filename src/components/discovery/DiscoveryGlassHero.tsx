import { useState } from "react";
import { useNavigate } from "@tanstack/react-router";
import {
  Antenna,
  ArrowUpRight,
  CalendarDays,
  ChevronRight,
  Disc3,
  FileMusic,
  Flame,
  Heart,
  Pause,
  Play,
  Radio,
  RefreshCw,
  SkipForward,
  Sparkles,
  Square,
  X,
  type LucideIcon,
} from "lucide-react";
import type { Chart, Playlist, Track } from "@/types";
import { useT } from "@/lib/i18n";
import { qtresImageSrc } from "@/lib/lrc";
import { useBroadcastStore } from "@/stores/broadcast";
import { usePlayerStore } from "@/stores/player";
import { radioOwnsQueue, useRadioStore } from "@/stores/radio";
import { DiscoveryAction } from "./DiscoveryCard";

function HeroAmbientBackdrop(props: { cover?: string | null }): React.JSX.Element {
  const url = qtresImageSrc(props.cover);
  const [failed, setFailed] = useState<string | null>(null);
  const ok = url !== null && failed !== url;
  return (
    <div aria-hidden="true" className="pointer-events-none absolute inset-0 -z-10 overflow-hidden">
      {ok ? (
        <img
          src={url}
          alt=""
          loading="lazy"
          onError={() => setFailed(url)}
          className="h-full w-full scale-125 object-cover opacity-25 blur-2xl saturate-125 transition-transform duration-slow motion-safe:group-hover/hero:scale-[1.35]"
        />
      ) : null}
      <div className="absolute -left-10 -top-10 h-40 w-40 rounded-full bg-primary/18 blur-3xl" />
      <div className="absolute -bottom-12 right-6 h-36 w-36 rounded-full bg-primary/12 blur-2xl" />
      <div className="absolute inset-0 bg-gradient-to-r from-background/50 via-background/25 to-transparent dark:from-background/55 dark:via-background/25 dark:to-transparent" />
    </div>
  );
}

function HeroThumbnail(props: { cover?: string | null }): React.JSX.Element {
  const url = qtresImageSrc(props.cover);
  const [failed, setFailed] = useState<string | null>(null);
  const ok = url !== null && failed !== url;
  return (
    <div className="relative h-[84px] w-[84px] shrink-0 overflow-hidden rounded-xl border border-white/50 bg-card/60 shadow-[0_10px_24px_-8px_rgba(0,0,0,0.24)] ring-1 ring-inset ring-black/5 dark:border-white/15">
      {ok ? (
        <img
          src={url}
          alt=""
          loading="lazy"
          onError={() => setFailed(url)}
          className="h-full w-full object-cover transition-transform duration-slow motion-safe:group-hover/hero:scale-105"
        />
      ) : (
        <div className="flex h-full w-full items-center justify-center bg-gradient-to-br from-primary/25 to-primary/8 text-primary">
          <CalendarDays className="h-7 w-7" aria-hidden="true" />
        </div>
      )}
    </div>
  );
}

function QuickEntryCard(props: {
  title: string;
  openLabel?: string;
  subtitle: string;
  extra?: string;
  icon: LucideIcon;
  cover?: string | null;
  onOpen: () => void;
  status?: string;
  playing?: boolean;
  actions?: React.ReactNode;
}): React.JSX.Element {
  const coverUrl = qtresImageSrc(props.cover);
  const [failed, setFailed] = useState<string | null>(null);
  const hasCover = coverUrl !== null && failed !== coverUrl;
  const Icon = props.icon;
  return (
    <article
      aria-label={props.title}
      className="group/quick relative flex min-h-[68px] items-center overflow-hidden rounded-2xl border border-border/55 bg-foreground/[0.02] transition-all duration-base hover:border-border/80 hover:bg-foreground/[0.045] dark:bg-foreground/[0.035] dark:hover:bg-foreground/[0.06]"
    >
      <button
        type="button"
        aria-label={props.openLabel ?? props.title}
        onClick={props.onOpen}
        className="flex min-w-0 flex-1 items-center gap-3 px-3 py-2.5 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        <div className="relative h-11 w-11 shrink-0 overflow-hidden rounded-xl bg-muted/50 ring-1 ring-inset ring-foreground/[0.07]">
          {hasCover ? (
            <img
              src={coverUrl}
              alt=""
              loading="lazy"
              className="h-full w-full object-cover transition-transform duration-slow motion-safe:group-hover/quick:scale-105"
              onError={() => setFailed(coverUrl)}
            />
          ) : (
            <div className="flex h-full w-full items-center justify-center bg-gradient-to-br from-primary/16 via-primary/8 to-transparent text-primary">
              <Icon className="h-[18px] w-[18px]" aria-hidden="true" />
            </div>
          )}
        </div>
        <div className="min-w-0 flex-1">
          <h2 className="truncate text-sm font-semibold leading-tight text-foreground">{props.title}</h2>
          <div className="mt-1 flex min-w-0 items-center gap-1.5">
            {props.status ? (
              <span
                role="status"
                className="inline-flex shrink-0 items-center gap-1 rounded-full bg-primary/12 px-1.5 py-0.5 text-3xs font-medium leading-none text-primary"
              >
                {props.playing ? <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-current" /> : null}
                {props.status}
              </span>
            ) : null}
            <p className="min-w-0 truncate text-xs leading-tight text-muted-foreground">{props.subtitle}</p>
          </div>
          {props.extra ? <p className="mt-0.5 truncate text-3xs leading-tight text-muted-foreground/80">{props.extra}</p> : null}
        </div>
      </button>
      {props.actions ? <div className="flex shrink-0 items-center gap-1 pr-2.5">{props.actions}</div> : null}
    </article>
  );
}

function OnlineStripItem(props: {
  label: string;
  detail?: string;
  icon: LucideIcon;
  onClick: () => void;
}): React.JSX.Element {
  const Icon = props.icon;
  return (
    <button
      type="button"
      aria-label={props.label}
      onClick={props.onClick}
      className="group/strip flex min-w-0 flex-1 items-center justify-between gap-2 px-3.5 py-2 text-left transition-colors duration-fast hover:bg-foreground/[0.045] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring dark:hover:bg-foreground/[0.06]"
    >
      <span className="flex min-w-0 items-center gap-2">
        <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md bg-primary/10 text-primary">
          <Icon className="h-3.5 w-3.5" aria-hidden="true" />
        </span>
        <span className="shrink-0 whitespace-nowrap text-xs font-medium text-foreground">{props.label}</span>
        {props.detail ? (
          <span className="hidden min-w-0 truncate text-xs text-muted-foreground @min-[48rem]:inline-block">
            {props.detail}
          </span>
        ) : null}
      </span>
      <ChevronRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground/70 transition-transform duration-fast group-hover/strip:translate-x-0.5 group-hover/strip:text-foreground" aria-hidden="true" />
    </button>
  );
}

export function DiscoveryGlassHero(props: {
  favoriteCover: string | null;
  songs: Track[];
  playlists: Playlist[];
  charts: Chart[];
  showLatest: boolean;
  showPlaylists: boolean;
  showCharts: boolean;
}): React.JSX.Element {
  const translate = useT();
  const navigate = useNavigate();

  // FM state
  const ownsQueue = useRadioStore(radioOwnsQueue);
  const fmLoading = useRadioStore((s) => s.loading);
  const fmRestoring = useRadioStore((s) => s.restoring);
  const fmAdvancing = useRadioStore((s) => s.advancing);
  const fmError = useRadioStore((s) => s.error);
  const fmTrack = usePlayerStore((s) => (ownsQueue ? s.queue[s.queueIndex ?? -1] : undefined));
  const fmPlaybackStatus = usePlayerStore((s) =>
    fmTrack && s.state?.track?.id === fmTrack.id && s.state.track.platform === fmTrack.platform ? s.state.status : null,
  );
  const fmPreparing = fmRestoring || (!ownsQueue && fmLoading);
  const fmPlaying = ownsQueue && fmPlaybackStatus === "playing";
  const fmBuffering = ownsQueue && (!fmPlaybackStatus || fmPlaybackStatus === "loading" || fmPlaybackStatus === "buffering");
  const fmFailed = fmPlaybackStatus === "error";
  const fmStatus = fmPreparing
    ? translate("discovery.preparing")
    : fmPlaying
      ? translate("listening.fm.playing")
      : fmBuffering
        ? translate("listening.fm.buffering")
        : fmFailed
          ? translate("discovery.playbackFailed")
          : ownsQueue
            ? translate("broadcast.paused")
            : undefined;

  // Broadcast state
  const bcStatus = useBroadcastStore((s) => s.status.state);
  const bcStationName = useBroadcastStore((s) => s.status.stationName);
  const bcStation = useBroadcastStore((s) => s.currentStation);
  const bcError = useBroadcastStore((s) => s.playbackError);
  const bcHasSession = bcStatus !== "idle";
  const bcPlaying = bcStatus === "playing";
  const bcBuffering = bcStatus === "buffering";
  const bcFailed = bcStatus === "error";
  const bcCanRetry = !!bcStation && bcStation.lines.length > 0;
  const bcActionLabel = bcFailed && !bcCanRetry
    ? translate("listening.browse")
    : bcFailed
      ? translate("listening.live.reconnect")
      : bcPlaying
        ? translate("discovery.broadcast.pause")
        : bcBuffering
          ? translate("listening.live.connecting")
          : translate("listening.live.resume");

  const heroCover = props.playlists[0]?.picUrl ?? props.songs[0]?.picUrl ?? props.favoriteCover;

  return (
    <div className="space-y-2.5">
      <div className="grid grid-cols-1 gap-2.5 @min-[48rem]:grid-cols-12">
        {/* 左：Apple Music 编辑风每日推荐 Hero（柔光氛围底 + 完整方形封面 + 精致排版） */}
        <article
          aria-label={translate("nav.dailyRecommend")}
          className="group/hero relative overflow-hidden rounded-2xl border border-border/55 bg-foreground/[0.025] shadow-[0_4px_20px_-10px_rgba(0,0,0,0.08)] transition-colors duration-base hover:border-border/80 dark:bg-foreground/[0.04] dark:shadow-[0_8px_24px_-10px_rgba(0,0,0,0.35)] @min-[48rem]:col-span-5"
        >
          <button
            type="button"
            aria-label={translate("nav.dailyRecommend")}
            onClick={() => void navigate({ to: "/daily-recommend" })}
            className="relative flex h-full min-h-[146px] w-full items-center justify-between gap-4 p-4 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          >
            <HeroAmbientBackdrop cover={heroCover} />
            <div className="flex min-w-0 flex-1 flex-col justify-between self-stretch py-0.5">
              <div className="inline-flex w-fit items-center gap-1.5 rounded-full border border-border/50 bg-background/55 px-2.5 py-0.5 text-2xs font-medium text-foreground/90 backdrop-blur-md">
                <CalendarDays className="h-3.5 w-3.5 text-primary" aria-hidden="true" />
                <span>{translate("nav.dailyRecommend")}</span>
                <ChevronRight className="h-3 w-3 text-muted-foreground transition-transform duration-fast group-hover/hero:translate-x-0.5 group-hover/hero:text-primary" aria-hidden="true" />
              </div>
              <div className="mt-3 min-w-0">
                <p className="truncate text-base font-semibold tracking-tight text-foreground">{translate("discovery.daily.description")}</p>
                <p className="mt-1 line-clamp-2 text-xs leading-relaxed text-muted-foreground">{translate("discovery.daily.subtitle")}</p>
              </div>
            </div>
            <HeroThumbnail cover={heroCover} />
          </button>
        </article>

        {/* 右：2×2 轻量化快捷入口 */}
        <div className="grid grid-cols-1 gap-2.5 @min-[30rem]:grid-cols-2 @min-[48rem]:col-span-7">
          <QuickEntryCard
            title={translate("discovery.favorites.title")}
            subtitle={translate("discovery.favorites.description")}
            icon={Heart}
            cover={props.favoriteCover}
            onOpen={() => void navigate({ to: "/my/playlists" })}
          />
          <QuickEntryCard
            title={translate("nav.radio")}
            openLabel={translate(ownsQueue ? "listening.fm.open" : "nav.radio")}
            subtitle={fmTrack?.title ?? translate(fmError ? "discovery.fm.unavailable" : "discovery.fm.description")}
            icon={Radio}
            cover={fmTrack?.picUrl}
            status={fmStatus}
            playing={fmPlaying}
            onOpen={() => void navigate({ to: ownsQueue ? "/radio/playing" : "/radio" })}
            actions={
              <>
                {fmPreparing ? (
                  <DiscoveryAction
                    key="cancel"
                    label={translate(fmRestoring ? "listening.fm.cancelRestore" : "common.cancel")}
                    icon={X}
                    surface="glass"
                    secondary
                    onClick={() => {
                      useRadioStore.getState().stop(false);
                    }}
                  />
                ) : (
                  <DiscoveryAction
                    key="toggle"
                    label={translate(
                      fmPlaying
                        ? "discovery.fm.pause"
                        : ownsQueue
                          ? fmFailed
                            ? "discovery.fm.retry"
                            : "discovery.fm.resume"
                          : "discovery.fm.start",
                    )}
                    icon={fmFailed ? RefreshCw : fmPlaying ? Pause : Play}
                    loading={fmBuffering}
                    disabled={fmBuffering}
                    surface="glass"
                    onClick={async () => {
                      if (radioOwnsQueue(useRadioStore.getState())) await usePlayerStore.getState().toggle();
                      else await useRadioStore.getState().start();
                    }}
                  />
                )}
                {ownsQueue && fmTrack && !fmPreparing ? (
                  <DiscoveryAction
                    label={translate("discovery.fm.next")}
                    icon={SkipForward}
                    surface="glass"
                    secondary
                    loading={fmAdvancing}
                    disabled={fmAdvancing}
                    onClick={() => useRadioStore.getState().next()}
                  />
                ) : null}
              </>
            }
          />
          <QuickEntryCard
            title={translate("nav.broadcast")}
            openLabel={translate(bcHasSession ? "listening.live.open" : "listening.browse")}
            subtitle={bcHasSession ? bcStationName || bcStation?.name || translate("nav.broadcast") : translate("discovery.broadcast.description")}
            extra={bcHasSession ? (bcFailed || bcError ? translate("discovery.viewDetails") : bcStation?.currentProgram || bcStation?.region) : undefined}
            icon={Antenna}
            cover={bcHasSession ? bcStation?.cover : undefined}
            status={
              bcHasSession
                ? translate(
                    bcFailed
                      ? "listening.live.failed"
                      : bcPlaying
                        ? "listening.live.playing"
                        : bcBuffering
                          ? "listening.live.connecting"
                          : "broadcast.paused",
                  )
                : undefined
            }
            playing={bcPlaying}
            onOpen={() => void navigate({ to: bcHasSession ? "/broadcast/playing" : "/broadcast" })}
            actions={
              bcHasSession ? (
                <>
                  <DiscoveryAction
                    label={bcActionLabel}
                    icon={bcFailed && !bcCanRetry ? ArrowUpRight : bcFailed ? RefreshCw : bcPlaying ? Pause : Play}
                    surface="glass"
                    loading={bcBuffering}
                    disabled={bcBuffering}
                    onClick={async () => {
                      const broadcast = useBroadcastStore.getState();
                      if (broadcast.status.state === "idle" || (broadcast.status.state === "error" && !broadcast.currentStation?.lines.length)) {
                        void navigate({ to: "/broadcast" });
                      } else if (broadcast.status.state === "error") {
                        await broadcast.retry();
                      } else if (broadcast.status.state === "playing") {
                        await broadcast.pause();
                      } else {
                        await broadcast.resume();
                      }
                    }}
                  />
                  <DiscoveryAction
                    label={translate("listening.live.stop")}
                    icon={Square}
                    surface="glass"
                    secondary
                    onClick={() => useBroadcastStore.getState().stop()}
                  />
                </>
              ) : undefined
            }
          />
          <QuickEntryCard
            title={translate("nav.library")}
            subtitle={translate("discovery.library.description")}
            icon={FileMusic}
            onOpen={() => void navigate({ to: "/library" })}
          />
        </div>
      </div>

      {/* 其余在线入口：收敛为一条通透玻璃导览栏，层级清晰、不占额外高度 */}
      {(props.showLatest || props.showPlaylists || props.showCharts) && (
        <div className="grid grid-cols-1 divide-y divide-border/45 overflow-hidden rounded-xl border border-border/55 bg-foreground/[0.02] dark:bg-foreground/[0.035] @min-[30rem]:grid-cols-3 @min-[30rem]:divide-x @min-[30rem]:divide-y-0">
          {props.showLatest ? (
            <OnlineStripItem
              label={translate("nav.dailyNew")}
              detail={props.songs[0]?.title}
              icon={Sparkles}
              onClick={() => void navigate({ to: "/daily" })}
            />
          ) : null}
          {props.showPlaylists ? (
            <OnlineStripItem
              label={translate("nav.playlists")}
              detail={props.playlists[0]?.name}
              icon={Disc3}
              onClick={() => void navigate({ to: "/playlists" })}
            />
          ) : null}
          {props.showCharts ? (
            <OnlineStripItem
              label={translate("nav.charts")}
              detail={props.charts[0]?.name}
              icon={Flame}
              onClick={() => void navigate({ to: "/charts" })}
            />
          ) : null}
        </div>
      )}
    </div>
  );
}
