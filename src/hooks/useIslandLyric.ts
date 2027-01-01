import { useEffect, useEffectEvent, useMemo, useState } from "react";
import { useLyricOffset } from "@/hooks/useLyricOffset";
import { useNowPlayingCrossSource } from "@/hooks/useNowPlayingCrossSource";
import { getPlaybackLyric, onPlaybackLyricCached, playbackLyricKey } from "@/lib/localOnline";
import { findActiveIndex, mergeTranslation, parseLrc, parseWordByWordLrc } from "@/lib/lrc";
import { usePlayerStore } from "@/stores/player";
import type { Lyric, Track } from "@/types";

/** Only the main window owns lyrics and timing. The island receives at most three lines. */
export function useIslandLyric(track: Track | null) {
  const cross = useNowPlayingCrossSource();
  const key = track ? playbackLyricKey(track, cross) : "";
  const { offsetMs } = useLyricOffset(track);
  const [cached, setCached] = useState<{ key: string; lyric: Lyric } | null>(null);
  const fetchCurrent = useEffectEvent(() => track ? getPlaybackLyric(track, cross) : null);

  useEffect(() => {
    if (!key) return;
    let active = true;
    // A manually selected lyric can replace an in-flight lookup for the very same track.
    let replaced = false;
    const off = onPlaybackLyricCached((song, source, lyric) => {
      if (playbackLyricKey(song, source) !== key) return;
      replaced = true;
      setCached({ key, lyric });
    });
    void fetchCurrent()?.then(lyric => {
      if (active && !replaced) setCached({ key, lyric });
    }).catch(() => {});
    return () => {
      active = false;
      off();
    };
  }, [key]);

  const lyric = cached?.key === key ? cached.lyric : null;
  const lines = useMemo(() => {
    if (!lyric) return [];
    const words = parseWordByWordLrc(lyric.wordByWord ?? "");
    return mergeTranslation(words.length ? words : parseLrc(lyric.lrc), lyric.translation);
  }, [lyric]);

  // Zustand compares the index, so position ticks within one line do not render or send IPC.
  const index = usePlayerStore(s => findActiveIndex(lines, s.positionMs - offsetMs));
  return useMemo(() => {
    const current = lines[index];
    if (!current?.text.trim()) return null;
    const next = lines[index + 1];
    return {
      timeMs: current.timeMs,
      endMs: next && next.timeMs + offsetMs,
      previous: lines[index - 1]?.text ?? "",
      current: current.text,
      next: next?.text ?? "",
      translation: current.translation === current.text ? "" : current.translation ?? "",
    };
  }, [lines, index, offsetMs]);
}
