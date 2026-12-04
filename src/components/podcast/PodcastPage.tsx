import { t as translate, useT } from "@/lib/i18n";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Mic, Pause, Play, RefreshCw, Rss, Trash2 } from "lucide-react";
import { formatTime, qtresImageSrc } from "@/lib/lrc";
import type { PodcastEpisode, PodcastShow, Track } from "@/types";
import * as ipc from "@/services/ipc";
import { usePlayerStore } from "@/stores/player";
import { Button, EmptyState, IconButton, Input, PageHeader, Select } from "@/components/ui";
import { matchesListeningQuery, matchesEpisodeFilter, type EpisodeFilter } from "@/lib/listening-tools";
import { ListeningBookmarks } from "./ListeningBookmarks";
import { subscribePodcastProgress } from "@/hooks/usePodcastProgress";

/**
 * 播客 / 有声书（路由 /podcast，B9，对照分析文档 §4.13）。
 *
 * ## 为什么播客不走「下载到本地再当本地曲目播」
 * 那会把每一次订阅都塞进用户曲库：整理、去重、库体检、播放统计全被播客污染，
 * 而且下载到一半失败还得自己收拾残局。这里让单集的音频直链直接进播放引擎
 * （`platform = "podcast"`，见 Rust `provider::types::PODCAST_SOURCE`），
 * 引擎用 range_reader 边播边缓存、可 seek —— 播客需要的正是这两点。
 *
 * ## 续播靠「起播后 seek」而不是伪造开始位置
 * 本地曲库的 CUE 分轨用的是 `startMs`/`endMs`（会连带改变时长口径），
 * 播客没有这个需求：把 `positionMs` 存在库里，收到本次起播回执后对其原生目标 seek，
 * 进度条与时长仍然是这一集的真实值，写错也不会失真。
 *
 * ## 进度存哪里
 * 全局 usePodcastProgress 每 5 秒把「当前集 + 位置」写回库（`savePodcastProgress`），切集 /
 * 暂停时也会保存；保存位置达到 95% 时记 `played`。存得勤不是为了数据好看，而是
 * 播客动辄一小时，崩溃或关窗丢一次就等于让用户重听半集。
 */

/** 平台标识：Rust `PODCAST_SOURCE`，两端必须一致（见 provider/types.rs） */
const PODCAST_PLATFORM = "podcast";
function formatDay(ms: number): string {
  if (!ms) return "未知日期";
  const date = new Date(ms);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(
    date.getDate(),
  ).padStart(2, "0")}`;
}

/** 单集 → 播放器曲目：`id` 就是音频直链，引擎据此走播客分支 */
function toTrack(episode: PodcastEpisode, show: PodcastShow): Track {
  return {
    id: episode.audioUrl,
    platform: PODCAST_PLATFORM,
    title: episode.title,
    singer: show.author || show.title,
    album: show.title,
    picUrl: show.image,
    // 引擎要秒；RSS 里没写时长时给 0（引擎会按解码结果补）
    duration: Math.max(0, Math.round(episode.durationMs / 1000)),
  };
}

export function PodcastPage(): React.JSX.Element {
  const tr = useT();
  const [shows, setShows] = useState<PodcastShow[]>([]);
  const [episodes, setEpisodes] = useState<PodcastEpisode[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [url, setUrl] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<EpisodeFilter>("all");
  const [oldestFirst, setOldestFirst] = useState(false);
  const [episodesLoading, setEpisodesLoading] = useState(false);
  const [markingId, setMarkingId] = useState<string | null>(null);
  const marking = useRef(false);
  const loadRevision = useRef(0);
  const visibleEpisodes = useMemo(() => episodes.filter((episode) =>
    matchesListeningQuery(query, [episode.title, episode.description]) &&
    matchesEpisodeFilter(episode.played, episode.positionMs, filter))
    .sort((a, b) => oldestFirst ? a.publishedAt - b.publishedAt : b.publishedAt - a.publishedAt),
  [episodes, query, filter, oldestFirst]);

  const currentTrack = usePlayerStore((s) => s.state?.track ?? null);
  const status = usePlayerStore((s) => s.state?.status ?? "stopped");

  /** 当前选中的订阅对象（渲染用） */
  const selected = useMemo(
    () => shows.find((show) => show.id === selectedId) ?? null,
    [shows, selectedId],
  );
  /**
   * 音频直链 → 单集：渲染当前单集标记，接收全局保存后的更新。
   * 切换订阅保留已浏览单集的索引；`episodes` 只负责当前列表渲染。
   */
  const episodeByUrl = useRef(new Map<string, PodcastEpisode>());
  const loadShows = useCallback(async (keep?: string) => {
    const list = await ipc.listPodcastShows();
    setShows(list);
    const next = keep ?? list[0]?.id ?? null;
    setSelectedId(next);
    return next;
  }, []);

  const loadEpisodes = useCallback(async (showId: string | null) => {
    const revision = ++loadRevision.current;
    if (!showId) {
      setEpisodes([]);
      setEpisodesLoading(false);
      return;
    }
    setEpisodesLoading(true);
    setEpisodes([]);
    try {
      const list = await ipc.listPodcastEpisodes(showId);
      if (revision !== loadRevision.current) return;
      for (const item of list) episodeByUrl.current.set(item.audioUrl, item);
      setEpisodes(list);
    } catch (e) { if (revision === loadRevision.current) setError(String(e)); }
    finally { if (revision === loadRevision.current) setEpisodesLoading(false); }
  }, []);

  useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        const list = await ipc.listPodcastShows();
        if (!alive) return;
        setShows(list);
        setSelectedId(list[0]?.id ?? null);
      } catch (e) {
        if (alive) setError(String(e));
      }
    })();
    return () => {
      alive = false;
    };
  }, []);

  useEffect(() => {
    void loadEpisodes(selectedId);
    return () => { loadRevision.current += 1; };
  }, [selectedId, loadEpisodes]);

  useEffect(() => subscribePodcastProgress((updated) => {
    episodeByUrl.current.set(updated.audioUrl, updated);
    setEpisodes((list) => list.map((item) => item.id === updated.id ? updated : item));
  }), []);

  async function subscribe() {
    const address = url.trim();
    if (!address || busy) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const show = await ipc.addPodcastShow(address);
      setUrl("");
      setNotice(`已订阅「${show.title}」，共 ${show.episodeCount} 集`);
      await loadShows(show.id);
      await loadEpisodes(show.id);
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }

  async function refresh(show: PodcastShow) {
    setBusy(true);
    setError("");
    try {
      const fresh = await ipc.refreshPodcastShow(show.id);
      setNotice(`「${fresh.title}」已刷新，共 ${fresh.episodeCount} 集`);
      await loadShows(fresh.id);
      await loadEpisodes(fresh.id);
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }

  async function remove(show: PodcastShow) {
    setBusy(true);
    setError("");
    try {
      await ipc.removePodcastShow(show.id);
      setNotice(`已取消订阅「${show.title}」`);
      const next = await loadShows();
      await loadEpisodes(next);
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }

  async function play(episode: PodcastEpisode) {
    if (!selected) return;
    setError("");
    const player = usePlayerStore.getState();
    if (player.state?.track?.platform === PODCAST_PLATFORM && player.state.track.id === episode.audioUrl &&
        ["playing", "paused"].includes(player.state.status)) {
      try { await player.toggle(); } catch (e) { setError(String(e)); }
      return;
    }
    episodeByUrl.current.set(episode.audioUrl, episode);
    try {
      const track = toTrack(episode, selected);
      const resumeAt = episode.played ? 0 : episode.positionMs;
      const receipt = await player.playQueue([track], 0);
      if (receipt.applied && receipt.target && resumeAt > 0) {
        await usePlayerStore.getState().seekTo(resumeAt, receipt.ticket, receipt.target);
      }
    } catch (e) {
      setError(String(e));
    }
  }

  const playingEpisode = currentTrack ? episodeByUrl.current.get(currentTrack.id) ?? null : null;
  async function markEpisode(episode: PodcastEpisode): Promise<void> {
    if (marking.current || (currentTrack?.platform === PODCAST_PLATFORM && currentTrack.id === episode.audioUrl)) return;
    marking.current = true;
    setMarkingId(episode.id);
    setError("");
    const played = !episode.played;
    const position = played ? episode.positionMs : 0;
    try {
      if (await ipc.savePodcastProgress(episode.id, position, played) === false) throw new Error(translate("tools.podcast.episodeChanged"));
      const updated = { ...episode, played, positionMs: position };
      episodeByUrl.current.set(episode.audioUrl, updated);
      setEpisodes((list) => list.map((item) => item.id === episode.id ? updated : item));
    } catch (e) { setError(String(e)); }
    finally { marking.current = false; setMarkingId(null); }
  }

  return (
    <div className="@container/podcast flex h-full min-h-0 min-w-0 flex-col px-6 pb-6">
      <PageHeader
        className="px-0 pb-2.5 pt-3.5"
        title="播客"
        description="订阅喜欢的声音，接着上次的位置继续听。"
        actions={
          <div className="flex w-80 max-w-full items-center gap-2">
            <Input
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              placeholder="粘贴 RSS / Atom 订阅地址"
              aria-label="播客订阅地址"
              className="min-w-0"
              onKeyDown={(e) => {
                if (e.key === "Enter") void subscribe();
              }}
            />
            <Button variant="primary" icon={<Rss className="h-4 w-4" />} onClick={() => void subscribe()} disabled={busy || !url.trim()}>
              订阅
            </Button>
          </div>
        }
      />
      {currentTrack?.platform === PODCAST_PLATFORM && <div className="mb-4 flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 rounded-lg bg-secondary/60 px-3 py-2">
        <span className="min-w-0 flex-1 truncate text-xs text-foreground">{tr("tools.podcast.nowListening", { title: currentTrack.title })}</span>
        <ListeningBookmarks audioUrl={currentTrack.id} />
        <span className="text-2xs text-muted-foreground">点击底部封面，查看字幕与翻译</span>
      </div>}

      {error ? (
        <p role="alert" className="mb-3 shrink-0 text-xs text-destructive">
          {error}
        </p>
      ) : null}
      {notice ? (
        <p role="status" className="mb-3 shrink-0 text-xs text-muted-foreground">
          {notice}
        </p>
      ) : null}

      {shows.length === 0 ? (
        <EmptyState
          title="还没有订阅任何播客"
          description="在上面粘贴一个 RSS 地址就能开始听。"
        />
      ) : (
        <div className="grid min-h-0 flex-1 grid-rows-[auto_minmax(0,1fr)] gap-5 @min-[48rem]/podcast:grid-cols-[13.5rem_minmax(0,1fr)] @min-[48rem]/podcast:grid-rows-[minmax(0,1fr)]">
          <aside className="flex min-h-0 min-w-0 flex-col border-b border-border/60 pb-3 @min-[48rem]/podcast:border-b-0 @min-[48rem]/podcast:border-r @min-[48rem]/podcast:pb-0 @min-[48rem]/podcast:pr-4">
            <h2 className="mb-3 flex items-center justify-between text-xs font-medium text-muted-foreground">
              我的订阅 <span className="tabular-nums">{shows.length}</span>
            </h2>
            <ul
              data-testid="podcast-shows"
              className="flex min-h-0 gap-1 overflow-x-auto pb-1 @min-[48rem]/podcast:flex-col @min-[48rem]/podcast:overflow-y-auto @min-[48rem]/podcast:pb-0"
            >
              {shows.map((show) => {
                const active = show.id === selectedId;
                const cover = qtresImageSrc(show.image);
                return (
                  <li key={show.id} className="w-52 shrink-0 @min-[48rem]/podcast:w-auto">
                    <div
                      className={`rounded-lg transition-colors duration-fast ${
                        active ? "bg-secondary" : "hover:bg-secondary/60"
                      }`}
                    >
                      <button
                        type="button"
                        onClick={() => setSelectedId(show.id)}
                        className="flex w-full min-w-0 items-center gap-3 rounded-lg p-2 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
                        aria-current={active ? "true" : undefined}
                      >
                        {cover ? (
                          <img
                            src={cover}
                            alt=""
                            loading="lazy"
                            className="h-11 w-11 shrink-0 rounded-lg object-cover"
                          />
                        ) : (
                          <span
                            className="flex h-11 w-11 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground"
                            aria-hidden="true"
                          >
                            <Mic className="h-4 w-4" />
                          </span>
                        )}
                        <span className="min-w-0">
                          <span className="block truncate text-sm font-medium">{show.title}</span>
                          <span className="mt-1 block truncate text-2xs text-muted-foreground">
                            {show.author || "未知作者"} · {show.episodeCount} 集
                          </span>
                        </span>
                      </button>
                    </div>
                  </li>
                );
              })}
            </ul>
          </aside>

          <div className="min-h-0 min-w-0 overflow-y-auto">
            {selected ? (
              <div className="mb-5 border-b border-border/60 pb-5">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <h2 className="break-words text-xl font-semibold tracking-tight">{selected.title}</h2>
                    <p className="mt-1 text-xs text-muted-foreground">{selected.author || "未知作者"} · {selected.episodeCount} 集</p>
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    <IconButton size="lg" label={`刷新「${selected.title}」`} disabled={busy} onClick={() => void refresh(selected)}><RefreshCw /></IconButton>
                    <IconButton size="lg" danger label={`取消订阅「${selected.title}」`} disabled={busy} onClick={() => void remove(selected)}><Trash2 /></IconButton>
                  </div>
                </div>
                {selected.description ? (
                  <p className="mt-3 line-clamp-2 max-w-prose text-xs leading-relaxed text-muted-foreground">
                    {selected.description}
                  </p>
                ) : null}
              </div>
            ) : null}

            {selected && <div className="mb-3 flex flex-wrap items-center gap-2">
              <Input aria-label={tr("tools.podcast.searchLabel")} placeholder={tr("tools.podcast.searchPlaceholder")} type="search" value={query} className="min-w-40 flex-1 basis-40" onChange={(e) => setQuery(e.target.value)} />
              <Select aria-label={tr("tools.podcast.filterLabel")} value={filter} wrapperClassName="w-28" onChange={(e) => setFilter(e.target.value as EpisodeFilter)}>
                <option value="all">{tr("tools.podcast.filterAll")}</option><option value="unfinished">{tr("tools.podcast.filterUnfinished")}</option>
                <option value="progress">{tr("tools.podcast.filterProgress")}</option><option value="played">{tr("tools.podcast.filterPlayed")}</option>
              </Select>
              <Button size="sm" variant="outline" onClick={() => setOldestFirst(!oldestFirst)}>{oldestFirst ? tr("tools.podcast.oldestFirst") : tr("tools.podcast.newestFirst")}</Button>
              <span className="ml-auto text-2xs tabular-nums text-muted-foreground">{tr("tools.podcast.count", { visible: visibleEpisodes.length, total: episodes.length })}</span>
            </div>}
            {episodesLoading ? <p className="text-xs text-muted-foreground">{tr("tools.podcast.loading")}</p> : episodes.length === 0 ? (
              <p className="text-xs text-muted-foreground">这个订阅里还没有单集。</p>
            ) : visibleEpisodes.length === 0 ? (
              <p className="text-xs text-muted-foreground">{tr("tools.podcast.noMatch")}</p>
            ) : (
              <ul data-testid="podcast-episodes" className="space-y-0.5">
                {visibleEpisodes.map((episode) => {
                  const isCurrent = playingEpisode?.id === episode.id;
                  return (
                    <li
                      key={episode.id}
                      aria-current={isCurrent ? "true" : undefined}
                      className={`flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg border-b border-border/40 px-3 py-3 transition-colors duration-fast last:border-b-0 ${
                        isCurrent ? "bg-secondary" : "hover:bg-secondary/50"
                      }`}
                    >
                      <Button
                        variant="ghost"
                        size="sm"
                        className="h-8 w-8 rounded-full bg-secondary p-0 text-foreground"
                        aria-label={isCurrent && status === "playing" ? tr("tools.podcast.pauseEpisode", { title: episode.title }) : tr("tools.podcast.playEpisode", { title: episode.title })}
                        onClick={() => void play(episode)}
                      >
                        {isCurrent && status === "playing" ? <Pause className="h-4 w-4" /> : <Play className="h-4 w-4" />}
                      </Button>
                      <div className="min-w-0 flex-1 basis-40">
                        <p className="truncate text-sm font-medium" title={episode.title}>{episode.title}</p>
                        <p className="mt-1 truncate text-2xs text-muted-foreground">
                          {formatDay(episode.publishedAt)}
                          {episode.durationMs > 0
                            ? ` · ${formatTime(episode.durationMs)}`
                            : ""}
                          {episode.played
                            ? " · 已听完"
                            : episode.positionMs > 0
                              ? ` · 继续播放 ${formatTime(episode.positionMs)}`
                              : ""}
                        </p>
                      </div>
                      <Button size="xs" variant="ghost" disabled={isCurrent || markingId !== null}
                        title={isCurrent ? tr("tools.podcast.markLocked") : undefined}
                        aria-label={episode.played ? tr("tools.podcast.markUnplayedEpisode", { title: episode.title }) : tr("tools.podcast.markPlayedEpisode", { title: episode.title })}
                        onClick={() => void markEpisode(episode)}>{episode.played ? tr("tools.podcast.markUnplayed") : tr("tools.podcast.markPlayed")}</Button>
                      {isCurrent ? (
                        <span className="shrink-0 text-xs text-muted-foreground">
                          {status === "playing" ? "播放中" : "已暂停"}
                        </span>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
