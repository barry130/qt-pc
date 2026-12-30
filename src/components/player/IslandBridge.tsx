import { useEffect, useEffectEvent } from "react";
import { emitTo, listen } from "@tauri-apps/api/event";
import { useIslandEnabled } from "@/hooks/useIslandEnabled";
import { useIslandLyric } from "@/hooks/useIslandLyric";
import { useNowPlayingCover } from "@/hooks/useNowPlayingLocalMedia";
import { useLocaleStore } from "@/lib/i18n";
import { supportsIsland } from "@/lib/island-support";
import { log } from "@/lib/logger";
import { qtresImageSrc } from "@/lib/lrc";
import { ISLAND_WINDOW_LABEL } from "@/lib/window-labels";
import type { IslandControl, IslandLyric, IslandSnapshot } from "@/services/island";
import { useAppearanceStore } from "@/stores/appearance";
import { useBroadcastStore } from "@/stores/broadcast";
import { usePlayerStore } from "@/stores/player";

export function IslandBridge() {
  return supportsIsland() ? <WindowsIslandBridge /> : null;
}

function WindowsIslandBridge() {
  const { enabled } = useIslandEnabled();
  return enabled ? <IslandPublisher /> : null;
}

async function control(action: IslandControl) {
  const broadcast = useBroadcastStore.getState();
  const player = usePlayerStore.getState();
  if (broadcast.status.state !== "idle") {
    if (action !== "toggle") return;
    switch (broadcast.status.state) {
      case "playing": return broadcast.pause();
      case "paused": return broadcast.resume();
      case "error": return broadcast.retry();
    }
    return;
  }
  switch (action) {
    case "toggle":
      if (player.state?.status === "playing" && player.state.cast?.capabilities.pause === false) return;
      return player.toggle();
    case "previous": return player.prevTrack();
    // nextTrack 自身负责私人 FM 的补歌与播放意图校验。
    case "next": return player.nextTrack();
  }
}

// 只在换句或小窗请求快照时计算可用滚动时间，收起时不订阅进度。
function timedLyric(lyric: ReturnType<typeof useIslandLyric>): IslandLyric | null {
  if (!lyric) return null;
  const { endMs, ...line } = lyric;
  const { positionMs, durationMs, state } = usePlayerStore.getState();
  const remaining = (endMs ?? durationMs) - positionMs;
  if (remaining <= 0) return line;
  return { ...line, remainingMs: remaining / (state?.speed || 1) };
}

function IslandPublisher() {
  const locale = useLocaleStore(s => s.locale);
  const reduceMotion = useAppearanceStore(s => s.preference.reduceMotion);
  const playback = usePlayerStore(s => s.state);
  const artwork = useNowPlayingCover(112);
  const station = useBroadcastStore(s => s.currentStation);
  const radio = useBroadcastStore(s => s.status);
  const live = radio.state !== "idle";
  const track = playback?.track;
  const title = live ? radio.stationName : track?.title;
  const artist = live ? radio.lineName : track?.singer;
  const cover = live ? qtresImageSrc(station?.cover, 112) : artwork;
  const status = radio.state === "idle" ? playback?.status ?? "stopped" : radio.state;
  const canToggle = live
    ? status !== "buffering" && (status !== "error" || !!station)
    : !!track && status !== "loading" && status !== "buffering"
      && (status !== "playing" || playback?.cast?.capabilities.pause !== false);
  const canSkip = !live && !!playback?.queueLen;

  const song = !live && track?.platform !== "podcast" && (status === "playing" || status === "paused")
    ? track ?? null : null;
  const lyric = useIslandLyric(song);

  // 只转发显示字段。播放地址、完整队列与账号信息留在主窗口。
  const publish = useEffectEvent(() => {
    const { positionMs, durationMs } = usePlayerStore.getState();
    const snapshot: IslandSnapshot = {
      lyric: timedLyric(lyric), title: title ?? "", artist: artist ?? "", cover, status, live, canToggle, canSkip,
      positionMs: live ? 0 : positionMs, durationMs: live ? 0 : durationMs, locale, reduceMotion,
    };
    void emitTo(ISLAND_WINDOW_LABEL, "island-playback", snapshot)
      .catch(error => log.warn("island playback", error));
  });

  useEffect(() => {
    // Cover images can be large data URLs. Line changes must not resend them.
    void emitTo(ISLAND_WINDOW_LABEL, "island-lyric", timedLyric(lyric))
      .catch(error => log.warn("island lyric", error));
  }, [lyric, playback?.speed]);

  useEffect(() => {
    publish();
  }, [title, artist, cover, status, live, canToggle, canSkip, locale, reduceMotion, track?.id, track?.platform]);

  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;
    // 主窗先启动时由小窗 ready 触发，反过来则在挂好监听后主动补发。
    void listen<IslandControl>("island-control", ({ payload }) => {
      if (disposed) return;
      if (payload === "ready") publish();
      else void control(payload).catch(error => log.warn("island control", error));
    }).then(off => {
      if (disposed) return off();
      unlisten = off;
      publish();
    }).catch(error => log.warn("island listener", error));
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);
  return null;
}
