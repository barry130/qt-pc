import { useEffect } from "react";
import { usePlayerStore } from "@/stores/player";
import * as ipc from "@/services/ipc";
import type { PodcastEpisode, Track } from "@/types";

const listeners = new Set<(episode: PodcastEpisode) => void>();
export function subscribePodcastProgress(listener: (episode: PodcastEpisode) => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** Owned by AppShell: browsing elsewhere or opening the player never stops saving. */
export function startPodcastProgress(): () => void {
  type Session = {
    track: Track; episode: Promise<PodcastEpisode | null>; position: number; duration: number;
    ready: boolean; heard: boolean; savedPosition: number; savedPlayed: boolean;
  };
  let session: Session | null = null;
  // Serialize across repeat plays too: a slow write for A must not overtake the next A session.
  let writes = Promise.resolve();
  async function lookup(track: Track): Promise<PodcastEpisode | null> {
    const shows = await ipc.listPodcastShows();
    const ordered = [...shows.filter((s) => s.title === track.album), ...shows.filter((s) => s.title !== track.album)];
    for (const show of ordered) {
      const hit = (await ipc.listPodcastEpisodes(show.id)).find((ep) => ep.audioUrl === track.id);
      if (hit) return hit;
    }
    return null;
  }
  function flush(current: Session | null): void {
    if (!current?.ready || !current.heard || !Number.isFinite(current.position)) return;
    const position = Math.max(0, Math.round(current.position));
    const duration = current.duration;
    const task = writes.then(async () => {
      const ep = await current.episode;
      if (!ep) return;
      const total = duration || ep.durationMs;
      const played = current.savedPlayed || ep.played || (total > 0 && position >= total * 0.95);
      if (position === current.savedPosition && played === current.savedPlayed) return;
      if (!await ipc.savePodcastProgress(ep.id, position, played)) return;
      current.savedPosition = position;
      current.savedPlayed = played;
      for (const listener of listeners) listener({ ...ep, positionMs: position, played });
    });
    // Failed writes remain eligible for the next tick; never publish a false saved position.
    writes = task.catch(() => {});
  }
  function sample(): void {
    const player = usePlayerStore.getState();
    const state = player.state;
    const track = state?.track?.platform === "podcast" ? state.track : null;
    if (track?.id !== session?.track.id) {
      flush(session);
      session = track ? { track, episode: lookup(track).catch(() => null),
        position: 0, duration: 0, ready: false, heard: false, savedPosition: -1, savedPlayed: false } : null;
    }
    if (!session || !state) return;
    if (state.status === "playing" || state.status === "paused") session.ready = true;
    // Stop/error snapshots can reset the clock; retain the last actual playing sample.
    if (session.ready && (state.status === "playing" || state.status === "paused" || player.positionMs > 0)) {
      session.position = player.positionMs;
      session.duration = player.durationMs;
      if (player.positionMs > 0) session.heard = true;
    }
  }
  const off = usePlayerStore.subscribe((next, previous) => {
    sample();
    if (next.state?.status !== previous.state?.status && next.state?.status !== "playing") flush(session);
  });
  sample();
  const timer = window.setInterval(() => { sample(); flush(session); }, 5000);
  const onHide = (): void => { sample(); flush(session); };
  window.addEventListener("pagehide", onHide);
  return () => {
    sample(); flush(session); off(); window.clearInterval(timer);
    window.removeEventListener("pagehide", onHide);
  };
}

export function usePodcastProgress(): void {
  useEffect(startPodcastProgress, []);
}
