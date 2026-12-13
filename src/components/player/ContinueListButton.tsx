import { useMemo } from "react";
import { Button } from "@/components/ui";
import { capturePauseGeneration, isPlayActionCurrent, usePlayerStore } from "@/stores/player";
import { useAuthStore } from "@/stores/auth";
import { followList, listOwner, savedProgress, useListProgress } from "@/lib/list-progress";
import { formatTime } from "@/lib/lrc";
import { trackSelectionKey } from "@/lib/track-selection";
import { toastError } from "@/stores/toast";
import { errMsg } from "@/lib/utils";
import type { Track } from "@/types";

export function ContinueListButton({ tracks, list }: { tracks: Track[]; list: string }) {
  const owner = useAuthStore(listOwner);
  const latest = useListProgress((store) => store.latest?.owner === owner && store.latest.list === list ? store.latest : null);
  const saved = useMemo(() => latest ?? savedProgress(owner, list), [owner, list, latest]);
  const paused = usePlayerStore((store) => store.state?.status === "paused" ? store.state.track : null);
  const active = usePlayerStore((store) => store.state?.track ? trackSelectionKey(store.state.track) : null);
  const resumeSong = saved?.song !== active ? saved?.song : undefined;
  const index = useMemo(() => resumeSong ? tracks.findIndex((track) => trackSelectionKey(track) === resumeSong) : -1, [tracks, resumeSong]);
  if (saved && index >= 0) {
    const track = tracks[index];
    const position = track.duration > 0 && saved.position >= track.duration * 1000 ? 0 : saved.position;
    const resume = async () => {
      const pause = capturePauseGeneration();
      const valid = () => listOwner(useAuthStore.getState()) === owner && capturePauseGeneration() === pause;
      if (!valid()) return;
      const store = usePlayerStore.getState();
      const receipt = await store.playQueue(tracks, index, undefined, valid);
      if (!receipt.applied || !valid() || !isPlayActionCurrent(receipt.ticket)) return;
      followList(list, tracks, track);
      if (position > 0 && receipt.target && trackSelectionKey(receipt.target) === saved.song) {
        await store.seekTo(position, receipt.ticket, receipt.target);
      }
    };
    return <Button size="sm" variant="outline" title={`替换队列，从《${track.title}》${formatTime(position)} 继续`} onClick={() => void resume().catch((error) => toastError(errMsg(error)))}>继续听 · {formatTime(position)}</Button>;
  }
  if (!paused || !tracks.some((track) => trackSelectionKey(track) === active)) return null;
  return <Button size="sm" variant="outline" title={`从暂停位置继续《${paused.title}》，保留当前队列`} onClick={() => {
    const store = usePlayerStore.getState();
    if (store.state?.status === "paused" && store.state.track && trackSelectionKey(store.state.track) === trackSelectionKey(paused)) {
      followList(list, [paused], paused);
      void store.toggle().catch((error) => toastError(errMsg(error)));
    }
  }}>继续听</Button>;
}
