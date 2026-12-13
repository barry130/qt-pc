import { useEffect, useRef, useState } from "react";
import { useKeepAliveActive } from "@/components/layout/keepAliveActive";
import { cachedPlaylistCover, setCachedPlaylistCover } from "@/lib/playlist-cover-cache";
import { getPlaylistCover, listMyPlaylists, LOCAL_PLATFORM } from "@/services/ipc";
import { useFavoritesStore } from "@/stores/favorites";
import type { MyPlaylistSummary } from "@/types";

const DEFAULT_COVERS = [
  "/static/icon/xxxhdpi.png",
  "/static/logo.png",
  "/static/qt-media/default-playlist-cover.png",
];

export function useFavoritePlaylistCover(enabled = true): string | null {
  const active = useKeepAliveActive();
  const version = useFavoritesStore(state => state.version);
  const selected = useRef<MyPlaylistSummary | null>(null);
  const [cover, setCover] = useState<string | null>(null);

  useEffect(() => {
    if (!active || !enabled) return;
    let cancelled = false;
    async function load(): Promise<void> {
      try {
        const playlists = await listMyPlaylists();
        if (cancelled) return;
        const candidates = playlists.filter(playlist => {
          const image = playlist.picUrl.trim();
          return image.length > 0 && !DEFAULT_COVERS.includes(image)
            && (playlist.platform === LOCAL_PLATFORM || /^(https?:\/\/|data:|blob:)/i.test(image));
        });
        const previous = selected.current;
        const next = candidates.find(playlist => previous !== null && playlist.pid === previous.pid && playlist.platform === previous.platform)
          ?? candidates[Math.floor(Math.random() * candidates.length)];
        selected.current = next ?? null;
        if (!next) {
          setCover(null);
          return;
        }
        const fallback = next.picUrl.trim();
        if (next.platform !== LOCAL_PLATFORM) {
          setCover(fallback);
          return;
        }
        let localCover = cachedPlaylistCover(next.pid);
        if (localCover === undefined) {
          localCover = await getPlaylistCover(next.pid).then(image => {
            if (!cancelled) setCachedPlaylistCover(next.pid, image);
            return image;
          }, () => null);
          if (cancelled) return;
        }
        setCover(localCover ?? fallback);
      } catch {
        if (!cancelled) {
          selected.current = null;
          setCover(null);
        }
      }
    }
    void load();
    return () => { cancelled = true; };
  }, [active, enabled, version]);

  return enabled ? cover : null;
}
