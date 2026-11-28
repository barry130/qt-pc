import { useEffect } from "react";
import { emitTo, listen } from "@tauri-apps/api/event";
import { useBroadcastStore } from "@/stores/broadcast";
import { useLiveCaptionStore } from "@/stores/liveSubtitles";
import { BROADCAST_CAPTION_REQUEST, BROADCAST_CAPTION_UPDATE, type BroadcastCaptionSnapshot } from "@/lib/broadcast-caption-sync";
import { t } from "@/lib/i18n";

let revision = 0;
export function startBroadcastCaptions(): () => void {
  let disposed = false;
  const publish = (): void => {
    if (disposed) return;
    const { status } = useBroadcastStore.getState();
    const captions = useLiveCaptionStore.getState();
    const snapshot: BroadcastCaptionSnapshot = {
      revision: ++revision, stationId: status.stationId, stationName: status.stationName, state: status.state,
      text: status.state === "paused" ? t("broadcast.paused")
        : status.state === "buffering" ? t("broadcast.buffering")
        : status.state === "error" ? t("broadcast.errorTitle")
        : captions.error || (captions.broadcastEnabled ? captions.latestText || t("broadcast.captionWaiting") : t("broadcast.captionOff")),
    };
    void emitTo("lyrics", BROADCAST_CAPTION_UPDATE, snapshot).catch(() => {});
  };
  const sync = (): void => {
    const { status } = useBroadcastStore.getState();
    void useLiveCaptionStore.getState().syncBroadcast(status.stationId, status.state);
    publish();
  };
  const offBroadcast = useBroadcastStore.subscribe((next, previous) => {
    if (next.status.stationId !== previous.status.stationId || next.status.state !== previous.status.state) sync();
  });
  const offCaptions = useLiveCaptionStore.subscribe((next, previous) => {
    if (next.latestText !== previous.latestText || next.broadcastEnabled !== previous.broadcastEnabled || next.error !== previous.error) publish();
  });
  sync();
  let offRequest: (() => void) | undefined;
  void listen(BROADCAST_CAPTION_REQUEST, publish).then(off => {
    if (disposed) off(); else offRequest = off;
  }).catch(() => {});
  return () => { disposed = true; offBroadcast(); offCaptions(); offRequest?.(); };
}

export function useBroadcastCaptions(): void {
  useEffect(startBroadcastCaptions, []);
}
