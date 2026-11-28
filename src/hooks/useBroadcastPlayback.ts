import { useEffect } from "react";
import { useTauriEvent } from "@/hooks/useTauriEvent";
import { useBroadcastStore } from "@/stores/broadcast";
import { usePlayerStore } from "@/stores/player";
import type { BroadcastStatus } from "@/services/ipc";

/** Live playback continues when the directory is unmounted or hidden. */
export function useBroadcastPlayback(): void {
  useTauriEvent<BroadcastStatus>("broadcast://status", event => useBroadcastStore.getState().onStatus(event.payload));
  useEffect(() => {
    void useBroadcastStore.getState().hydratePlayback();
    return usePlayerStore.subscribe((state, previous) => {
      if (state.state?.status === "playing" && previous.state?.status !== "playing"
        && useBroadcastStore.getState().status.state !== "idle") useBroadcastStore.getState().stop();
    });
  }, []);
}
