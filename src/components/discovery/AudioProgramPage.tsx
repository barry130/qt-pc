import { useCallback, useMemo, useState } from "react";
import { Play } from "lucide-react";
import type { SourceId, Track } from "@/types";
import * as sourceApi from "@/source-scripts";
import { usePlayerStore } from "@/stores/player";
import { BackButton } from "@/components/layout/BackButton";
import { TrackList } from "./TrackList";
import { ErrorRetry, ListLoadProgress, TrackRowsSkeleton } from "./Skeletons";
import { qtresCoverUrl } from "@/lib/lrc";
import { usePagedList, type PageResult } from "@/hooks/usePagedList";

import { DetailHero, EmptyState, HeroCover, HeroEyebrow, HeroTitle, IconButton, Input } from "@/components/ui";
/** 有声节目详情：章节是普通 Track，可沿用播放器、下载、收藏和批量操作。 */
export function AudioProgramPage(props: { platform: SourceId; id: string }): React.JSX.Element {
  const { platform, id } = props;
  const playQueue = usePlayerStore((s) => s.playQueue);
  const [meta, setMeta] = useState({ name: "有声节目", artist: "", picUrl: "", description: "" });
  const pageSize = 30;
  const fetchPage = useCallback(async (page: number): Promise<PageResult<Track>> => {
    const detail = await sourceApi.getAudioProgramDetail(platform, id, page, pageSize);
    if (page === 1) {
      setMeta({
        name: detail.program.name || "有声节目",
        artist: detail.program.artist,
        picUrl: detail.program.picUrl,
        description: detail.program.description ?? "",
      });
    }
    return { list: detail.tracks, hasMore: detail.hasMore };
  }, [id, platform]);
  const { items: tracks, loading, error, finished, reload } = usePagedList<Track>({
    fetchPage,
    keyOf: (track) => `${track.platform}:${track.id}`,
    resetKey: `${platform}:${id}`,
    pageSize,
    // 一次拉全量（用户 m05614：不要滚动续页）
    mode: "all",
    cacheKey: `audioprogram:${platform}:${id}`,
    // 有声书章节多的能到几百集（30/页 → 几十页），上限只防上游 total 撒谎时打转
    maxPages: 60,
  });
  const [query, setQuery] = useState("");
  const visibleTracks = useMemo(() => {
    const q = query.trim().toLowerCase();
    return q ? tracks.filter((t) => `${t.title} ${t.singer} ${t.album}`.toLowerCase().includes(q)) : tracks;
  }, [query, tracks]);
  const cover = qtresCoverUrl(meta.picUrl);

  return (
    <div className="flex h-full min-w-0 flex-col">
      <DetailHero coverUrl={cover}>
        {/* 返回键与封面头同一行（用户 2026-11-14）。行保持默认 stretch：
            信息列 self-end 贴底（以下面为基准往上展示），返回键 self-start 贴顶。 */}
        <div className="relative flex gap-4 px-6 pb-3.5 pt-3.5">
          <BackButton className="self-start" />
          <HeroCover src={cover} fallback={meta.name} />
          <div className="min-w-0 flex-1 self-end pb-1">
            <HeroEyebrow>有声节目</HeroEyebrow>
            <HeroTitle>{meta.name}</HeroTitle>
            {meta.artist ? <p className="mt-1 truncate text-xs text-muted-foreground">{meta.artist}</p> : null}
            {meta.description ? <p className="mt-2 line-clamp-2 text-xs text-muted-foreground">{meta.description}</p> : null}
            <div className="mt-3 flex items-center gap-2">
              <IconButton variant="primary" size="lg" disabled={loading || visibleTracks.length === 0} onClick={() => void playQueue(visibleTracks, 0)} label={query.trim() ? "播放搜索到的章节" : "播放全部章节"}><Play className="h-4 w-4 fill-current" /></IconButton>
              {/* 搜索在已加载的章节里过滤；全量拉完之前要说清「正在取完其余」，
                  不能让人以为整本只剩这么多集。 */}
              <span className="text-xs text-muted-foreground">
                {loading
                  ? "加载中…"
                  : query.trim()
                    ? `已加载 ${tracks.length} 集，匹配 ${visibleTracks.length} 集`
                    : `${tracks.length} 集${finished ? "" : "，正在取完其余…"}`}
              </span>
            </div>
          </div>
          <div className="flex shrink-0 items-end pb-1">
            {tracks.length > 0 ? <Input type="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="章节内搜索" aria-label="章节内搜索" className="w-40" /> : null}
          </div>
        </div>
      </DetailHero>
      <div className="min-h-0 flex-1 overflow-y-auto">
        {error ? <ErrorRetry message={`加载失败：${error}`} onRetry={reload} /> : null}
        {!error && loading ? <TrackRowsSkeleton rows={8} /> : null}
        {!error && !loading && visibleTracks.length === 0 ? <EmptyState title={tracks.length === 0 ? "暂无章节" : "没有匹配的章节"} /> : null}
        {!error && !loading && visibleTracks.length > 0 ? <TrackList tracks={visibleTracks} showIndex showCollect showDownload /> : null}
        <ListLoadProgress finished={finished} count={tracks.length} noun="章节" unit="集" />
      </div>
    </div>
  );
}
