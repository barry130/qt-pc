import { create } from "zustand";
import { trackSelectionKey } from "@/lib/track-selection";
import { profileUid, useAuthStore } from "@/stores/auth";
import { capturePlayActionGeneration, isPlayActionCurrent, usePlayerStore, type PlayActionResult } from "@/stores/player";
import { toastError } from "@/stores/toast";
import { errMsg } from "@/lib/utils";
import type { Track } from "@/types";

interface Bookmark { list: string; song: string; position: number }
const storageKey = (owner: string) => `quietmusic.list-progress.v1.${owner}`;
export const listOwner = (auth: ReturnType<typeof useAuthStore.getState>) => auth.session ? profileUid(auth.profile) : "guest";
export const useListProgress = create<{ latest: (Bookmark & { owner: string }) | null }>(() => ({ latest: null }));

function read(owner: string): Bookmark[] {
  try {
    const rows: Bookmark[] = JSON.parse(localStorage.getItem(storageKey(owner)) ?? "[]");
    return rows.filter((entry) => entry && typeof entry.list === "string" && typeof entry.song === "string" && Number.isSafeInteger(entry.position) && entry.position >= 0);
  } catch { return []; }
}

export function savedProgress(owner: string, list: string) {
  return owner ? read(owner).find((entry) => entry.list === list) : undefined;
}

let tracking: { list: string; owner: string; song: () => string | undefined; stop: () => void } | undefined;

export function followList(list: string, tracks: Track[], target: Track, action?: Promise<PlayActionResult | void>) {
  const owner = listOwner(useAuthStore.getState());
  const ticket = capturePlayActionGeneration();
  const reportError = (error: unknown) => {
    if (isPlayActionCurrent(ticket) && listOwner(useAuthStore.getState()) === owner) toastError(errMsg(error));
  };
  if (!owner) {
    void action?.catch(reportError);
    return;
  }
  const first = trackSelectionKey(target);
  if (!action && tracking?.owner === owner && tracking.list === list && tracking.song() === first) return;
  tracking?.stop();
  const members = new Set(tracks.map(trackSelectionKey));
  let current: Bookmark | undefined;
  let lastWrite = 0;
  let dirty = false;
  const flush = () => {
    if (!current || !dirty) return;
    const entries = read(owner).filter((entry) => entry.list !== list);
    try {
      localStorage.setItem(storageKey(owner), JSON.stringify([current, ...entries.slice(0, 99)]));
      dirty = false;
      lastWrite = Date.now();
      useListProgress.setState({ latest: { ...current, owner } });
    } catch { return; }
  };
  const update = () => {
    if (!current && !isPlayActionCurrent(ticket)) { stop(); return; }
    const next = usePlayerStore.getState();
    const state = next.state;
    if (!state?.track || state.status === "stopped" || state.status === "error") {
      if (current || state?.status === "error") stop();
      return;
    }
    if (state.status !== "playing" && state.status !== "paused") return;
    const song = trackSelectionKey(state.track);
    if (!current && song !== first) return;
    if (!members.has(song)) { stop(); return; }
    if (current && current.song !== song) flush();
    const changed = current?.song !== song;
    const atEnd = next.durationMs > 0 && next.positionMs >= next.durationMs;
    const position = atEnd ? 0 : Math.max(0, Math.round(next.positionMs));
    if (changed || current?.position !== position) {
      current = { list, song, position };
      dirty = true;
    }
    if (changed || state.status === "paused" || Date.now() - lastWrite >= 5000) flush();
  };
  const unsubscribePlayer = usePlayerStore.subscribe((next, previous) => {
    if (next.state !== previous.state || next.positionMs !== previous.positionMs) update();
  });
  const unsubscribeAuth = useAuthStore.subscribe((auth) => { if (listOwner(auth) !== owner) stop(); });
  function stop() {
    if (tracking?.stop !== stop) return;
    unsubscribePlayer();
    unsubscribeAuth();
    window.removeEventListener("pagehide", flush);
    tracking = undefined;
    flush();
  }
  window.addEventListener("pagehide", flush);
  tracking = { list, owner, song: () => current?.song, stop };
  if (!action) update();
  else void action.then((receipt) => {
    if (tracking?.stop !== stop) return;
    if (receipt && !receipt.applied) stop();
    else update();
  }, (error) => {
    if (tracking?.stop !== stop) return;
    stop();
    reportError(error);
  });
}
