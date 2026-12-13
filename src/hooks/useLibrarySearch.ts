import { useEffect, useMemo, useState } from "react";
import { filterTracks, trackSelectionKey } from "@/lib/track-selection";
import { listFavorites } from "@/services/ipc";
import { useDownloadsStore } from "@/stores/downloads";
import { useFavoritesStore } from "@/stores/favorites";
import { useAuthStore } from "@/stores/auth";
import type { DownloadTask, Track } from "@/types";

export type SearchScope = "local" | "downloads" | "favorites" | "all";
const aliases = new WeakMap<Track, string>();
const noDownloads: DownloadTask[] = [];
const noFavorites: Track[] = [];

export function personalTracks(scope: SearchScope, local: Track[], downloads: DownloadTask[], favorites: Track[]): Track[] {
  if (scope === "local") return local;
  if (scope === "favorites") return favorites;
  const results = new Map<string, Track>();
  const downloaded = new Set<string>();
  if (scope === "all") for (const track of local) results.set(trackSelectionKey(track), track);
  for (const task of downloads) {
    if (task.status !== "done" || !task.filePath) continue;
    downloaded.add(trackSelectionKey(task.track));
    const track = { ...task.track, id: task.filePath, platform: "local", startMs: null, endMs: null };
    const key = trackSelectionKey(track);
    if (!results.has(key)) results.set(key, track);
  }
  if (scope === "all") for (const track of favorites) {
    const key = trackSelectionKey(track);
    if (!downloaded.has(key) && !results.has(key)) results.set(key, track);
  }
  return [...results.values()];
}

export function useLibrarySearch(local: Track[], query: string, scope: SearchScope, active: boolean) {
  const includeFavorites = active && (scope === "all" || scope === "favorites");
  const includeDownloads = active && (scope === "all" || scope === "downloads");
  const session = useAuthStore((store) => includeFavorites ? store.session : null);
  const version = useFavoritesStore((store) => includeFavorites ? store.version : 0);
  const [retry, setRetry] = useState(0);
  const request = useMemo(() => ({ session, version, retry, includeFavorites }), [session, version, retry, includeFavorites]);
  const [result, setResult] = useState<{ request: typeof request; tracks: Track[]; failed: boolean }>();
  const [indexed, setIndexed] = useState<WeakSet<Track[]>>(() => new WeakSet());
  const downloads = useDownloadsStore((store) => includeDownloads ? store.completed : noDownloads);
  const downloadFailed = useDownloadsStore((store) => includeDownloads && store.loadFailed);
  const loadingDownloads = useDownloadsStore((store) => includeDownloads && !store.loaded);
  useEffect(() => {
    if (loadingDownloads) void useDownloadsStore.getState().refresh();
  }, [loadingDownloads]);
  useEffect(() => {
    if (!request.includeFavorites) {
      setResult(undefined);
      return;
    }
    let cancelled = false;
    void listFavorites().then((tracks) => {
      if (!cancelled) setResult({ request, tracks: tracks ?? [], failed: false });
    }).catch(() => {
      if (!cancelled) setResult({ request, tracks: noFavorites, failed: true });
    });
    return () => { cancelled = true; };
  }, [request]);
  const current = result?.request === request ? result : undefined;
  const favorites = current?.tracks ?? noFavorites;
  const pending = loadingDownloads || (includeFavorites && !current);
  const error = [current?.failed && "收藏", downloadFailed && "下载"].filter(Boolean).join("、");
  const reload = () => {
    if (current?.failed) setRetry((value) => value + 1);
    if (downloadFailed) void useDownloadsStore.getState().refresh();
  };
  const candidates = useMemo(() => personalTracks(scope, local, downloads, favorites), [scope, local, downloads, favorites]);
  const ready = indexed.has(candidates);
  const matches = useMemo(() => filterTracks(candidates, query, ready ? aliases : undefined), [candidates, query, ready]);
  const indexing = active && !pending && !ready && matches.length < candidates.length && /[a-z]/i.test(query);
  useEffect(() => {
    if (!indexing) return;
    let cancelled = false;
    let timer = window.setTimeout(() => {
      void import("pinyin-pro").then(({ pinyin }) => {
        let cursor = 0;
        const batch = () => {
          if (cancelled) return;
          const start = performance.now();
          while (cursor < candidates.length && performance.now() - start < 6) {
            const track = candidates[cursor++];
            if (aliases.has(track)) continue;
            const text = [track.title, track.singer, track.album].filter(Boolean).join(" ");
            const parts = /\p{Script=Han}/u.test(text) ? pinyin(text, { toneType: "none", type: "array" }) : [];
            aliases.set(track, `${parts.join("")} ${parts.map((part) => part[0]).join("")}`.toLowerCase());
          }
          if (cursor < candidates.length) timer = window.setTimeout(batch, 0);
          else setIndexed(new WeakSet([candidates]));
        };
        batch();
      }).catch(() => { if (!cancelled) setIndexed(new WeakSet([candidates])); });
    }, 140);
    return () => { cancelled = true; window.clearTimeout(timer); };
  }, [indexing, candidates]);
  return { matches, pending, indexing, error, reload };
}
