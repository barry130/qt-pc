import { useEffect } from "react";
import { create } from "zustand";
import { profileUid, useAuthStore } from "@/stores/auth";
import { useFavoritesStore } from "@/stores/favorites";
import { trackSelectionKey } from "@/lib/track-selection";
import { getPlaylistTracks } from "@/services/ipc";
import type { Track } from "@/types";

type Pins = { quick: string; pinned: string[] };
const empty: Pins = { quick: "", pinned: [] };
const storageKey = (account: string) => `music-playlist-pins:${account}`;
const pins = new Map<string, Pins>();
const usePins = create<{ revision: number; membership: { key: string; songs: Set<string> } | null }>(() => ({ revision: 0, membership: null }));
let requested = "";

function readPins(account: string): Pins {
  if (!account) return empty;
  if (!pins.has(account)) {
    try {
      const saved = JSON.parse(localStorage.getItem(storageKey(account)) ?? "{}") as Partial<Pins>;
      pins.set(account, {
        quick: typeof saved.quick === "string" ? saved.quick : "",
        pinned: Array.isArray(saved.pinned) ? saved.pinned.filter((pid) => typeof pid === "string") : [],
      });
    } catch { pins.set(account, empty); }
  }
  return pins.get(account) ?? empty;
}

export function usePlaylistPins() {
  const account = useAuthStore((store) => store.session ? profileUid(store.profile) : "guest");
  usePins((store) => store.revision);
  const current = readPins(account);
  const save = (next: Pins) => {
    if (!account) return;
    pins.set(account, next);
    requested = "";
    usePins.setState((store) => ({ revision: store.revision + 1, membership: null }));
    try { localStorage.setItem(storageKey(account), JSON.stringify(next)); } catch { return; }
  };
  return { ...current, account, save };
}

export function useQuickPlaylist(track: Track | null, liked: boolean) {
  const { quick, account } = usePlaylistPins();
  const version = useFavoritesStore((store) => quick && liked ? store.version : 0);
  const key = JSON.stringify([account, quick, version]);
  const member = usePins((store) => track && store.membership?.key === key ? store.membership.songs.has(trackSelectionKey(track)) : undefined);
  useEffect(() => {
    if (!quick || requested === key || !liked) return;
    requested = key;
    void getPlaylistTracks(quick).then((tracks) => {
      if (requested === key) usePins.setState({ membership: { key, songs: new Set(tracks.map(trackSelectionKey)) } });
    }).catch(() => { if (requested === key) requested = ""; });
  }, [key, quick, liked]);
  const label = member ? "已在快捷歌单，点击移除" : liked && member === false ? "已在其他歌单，点击加入快捷歌单" : "快捷收藏";
  return { quick, member, label: quick ? `${label} · Shift + 点击管理歌单` : undefined };
}
