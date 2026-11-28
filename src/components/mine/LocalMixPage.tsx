import { useEffect, useMemo, useState } from "react";
import { useNavigate } from "@tanstack/react-router";
import {
  ArrowLeft,
  Play,
  RefreshCw,
} from "lucide-react";
import type { LocalMixSummary, Track } from "@/types";
import * as ipc from "@/services/ipc";
import { errMsg } from "@/lib/utils";
import { usePlayerStore } from "@/stores/player";
import { TrackList } from "@/components/discovery/TrackList";
import { TrackSortSelect } from "@/components/TrackSortSelect";
import { DEFAULT_TRACK_SORT, parseTrackSort, sortTracks } from "@/lib/track-sort";
import { Spinner } from "@/components/ui";

/** 合辑详情实时重算，不把动态规则合辑保存成静态歌单。 */
export function LocalMixPage({ mixKey }: { mixKey: string }): React.JSX.Element {
  const navigate = useNavigate();
  const playQueue = usePlayerStore((s) => s.playQueue);
  const [mix, setMix] = useState<LocalMixSummary | null>(null);
  const [tracks, setTracks] = useState<Track[]>([]);
  /** 排序（默认顺序）：只改显示顺序，不改数据本身；下拉选项与 uniappx 一致 */
  const [sortValue, setSortValue] = useState(DEFAULT_TRACK_SORT);
  /** 排序作用在「可见列表」上，所以播放全部 / 批量管理 / TrackList 拿的都是这个顺序 */
  const { key: sortKey, desc: sortDesc } = parseTrackSort(sortValue);
  const sortedTracks = useMemo(() => sortTracks(tracks, sortKey, sortDesc), [tracks, sortKey, sortDesc]);
  const [loading, setLoading] = useState(true);
  const [playing, setPlaying] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    setTracks([]);
    setMix(null);
    void Promise.all([ipc.listLocalMixes(), ipc.getLocalMixTracks(mixKey)]).then(([list, rows]) => {
      if (cancelled) return;
      setMix(list.find((entry) => entry.key === mixKey) ?? null);
      setTracks(rows);
    }).catch((err: unknown) => {
      if (!cancelled) setError(errMsg(err));
    }).finally(() => {
      if (!cancelled) setLoading(false);
    });
    return () => { cancelled = true; };
  }, [mixKey, refreshKey]);

  const playAll = async (): Promise<void> => {
    if (playing || tracks.length === 0) return;
    setPlaying(true);
    setError(null);
    try {
      await playQueue(sortedTracks, 0);
    } catch (err) {
      setError(errMsg(err));
    } finally {
      setPlaying(false);
    }
  };

  return (
    <div className="flex h-full min-w-0 flex-col">
      <header className="flex shrink-0 flex-wrap items-center gap-3 border-b border-border/70 px-6 pb-4 pt-5">
        <button
          type="button" aria-label="返回发现音乐" title="返回发现音乐"
          onClick={() => void navigate({ to: "/" })}
          className="rounded-full p-2 text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          <ArrowLeft className="h-5 w-5" />
        </button>
        <div className="min-w-0 flex-1">
          <h1 className="text-xl font-semibold leading-tight tracking-tight">{mix?.title ?? "本地合辑"}</h1>
          <p className="mt-1.5 text-xs leading-relaxed text-muted-foreground">
            {mix?.subtitle ?? "根据本机收听记录和收藏整理"}
            {!loading && tracks.length > 0 ? ` · 精选 ${tracks.length} 首` : ""}
          </p>
        </div>
        <button
          type="button" aria-label="重新整理合辑" disabled={loading}
          onClick={() => setRefreshKey((key) => key + 1)}
          className="rounded-full p-2 text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-50"
        >
          <RefreshCw className="h-4 w-4" />
        </button>
        <button
          type="button" disabled={loading || playing || tracks.length === 0}
          onClick={() => void playAll()}
          className="flex items-center gap-2 rounded-full bg-primary px-4 py-2 text-sm font-medium text-primary-foreground disabled:opacity-50"
        >
          {playing ? <Spinner size="md" className="h-4 w-4" /> : <Play className="h-4 w-4" />}
          播放全部
        </button>
      </header>
      {error && <p role="alert" className="px-6 pt-4 text-sm text-destructive">{error}</p>}
      <div className="flex shrink-0 items-center justify-end px-6 py-2">
        <TrackSortSelect value={sortValue} onChange={setSortValue} />
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-6">
        {loading ? (
          <p className="py-12 text-center text-sm text-muted-foreground">正在整理合辑…</p>
        ) : tracks.length > 0 ? (
          <TrackList tracks={sortedTracks} showIndex showCollect showDownload />
        ) : !error ? (
          <p className="py-12 text-center text-sm text-muted-foreground">暂时没有足够的曲目，听听歌后再来看看。</p>
        ) : null}
      </div>
    </div>
  );
}
