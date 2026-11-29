import { t as translate, useT } from "@/lib/i18n";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Mic, Pause, Play, RefreshCw, Rss, Trash2 } from "lucide-react";
import { formatTime, qtresImageSrc } from "@/lib/lrc";
import type { PodcastEpisode, PodcastShow, Track } from "@/types";
import * as ipc from "@/services/ipc";
import { usePlayerStore } from "@/stores/player";
import { Button, EmptyState, Input, PageHeader, Select } from "@/components/ui";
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
    <div className="flex h-full min-w-0 flex-col gap-4 overflow-y-auto px-6 pb-6">
      <PageHeader
        className="px-0 pb-2"
        title="播客"
        description="订阅 RSS 后可播放、断点续播。播放后点击底部封面，进入字幕阅读，可获取字幕、生成字幕和翻译中文。"
      />
      {currentTrack?.platform === PODCAST_PLATFORM && <div className="flex items-center gap-3">
        <span className="truncate text-sm text-muted-foreground">{tr("tools.podcast.nowListening", { title: currentTrack.title })}</span>
        <ListeningBookmarks audioUrl={currentTrack.id} />
      </div>}

      <div className="flex items-center gap-2">
        <Input
          value={url}
          onChange={(e) => setUrl(e.target.value)}
          placeholder="粘贴 RSS / Atom 订阅地址（https://…）"
          aria-label="播客订阅地址"
          onKeyDown={(e) => {
            if (e.key === "Enter") void subscribe();
          }}
        />
        <Button onClick={() => void subscribe()} disabled={busy || !url.trim()}>
          <Rss className="mr-1 h-4 w-4" />
          订阅
        </Button>
      </div>

      {error ? (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      ) : null}
      {notice ? (
        <p role="status" className="text-xs text-muted-foreground">
          {notice}
        </p>
      ) : null}

      {shows.length === 0 ? (
        <EmptyState
          title="还没有订阅任何播客"
          description="在上面粘贴一个 RSS 地址就能开始听。"
        />
      ) : (
        <div className="flex min-h-0 flex-1 gap-4">
          <ul
            data-testid="podcast-shows"
            className="w-64 shrink-0 space-y-1 overflow-y-auto pr-1"
          >
            {shows.map((show) => {
              const active = show.id === selectedId;
              const cover = qtresImageSrc(show.image);
              return (
                <li key={show.id}>
                  <div
                    className={`flex items-center gap-2 rounded-md px-2 py-2 ${
                      active ? "bg-accent" : "hover:bg-accent/50"
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => setSelectedId(show.id)}
                      className="flex min-w-0 flex-1 items-center gap-2 text-left"
                      aria-current={active ? "true" : undefined}
                    >
                      {cover ? (
                        <img
                          src={cover}
                          alt=""
                          loading="lazy"
                          className="h-9 w-9 shrink-0 rounded object-cover"
                        />
                      ) : (
                        <span
                          className="flex h-9 w-9 shrink-0 items-center justify-center rounded bg-muted text-muted-foreground"
                          aria-hidden="true"
                        >
                          <Mic className="h-4 w-4" />
                        </span>
                      )}
                      <span className="min-w-0">
                        <span className="block truncate text-sm">{show.title}</span>
                        <span className="block truncate text-xs text-muted-foreground">
                          {show.author || "未知作者"} · {show.episodeCount} 集
                        </span>
                      </span>
                    </button>
                    <Button
                      variant="ghost"
                      size="sm"
                      aria-label={`刷新「${show.title}」`}
                      disabled={busy}
                      onClick={() => void refresh(show)}
                    >
                      <RefreshCw className="h-3.5 w-3.5" />
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      aria-label={`取消订阅「${show.title}」`}
                      disabled={busy}
                      onClick={() => void remove(show)}
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </Button>
                  </div>
                </li>
              );
            })}
          </ul>

          <div className="min-w-0 flex-1 overflow-y-auto">
            {selected ? (
              <div className="mb-3 flex flex-col gap-1">
                <h2 className="text-base font-medium">{selected.title}</h2>
                {selected.description ? (
                  <p className="line-clamp-2 text-xs text-muted-foreground">
                    {selected.description}
                  </p>
                ) : null}
              </div>
            ) : null}

            {selected && <div className="mb-3 flex flex-wrap items-center gap-2">
              <Input aria-label={tr("tools.podcast.searchLabel")} placeholder={tr("tools.podcast.searchPlaceholder")} type="search" value={query} className="min-w-40 flex-1" onChange={(e) => setQuery(e.target.value)} />
              <Select aria-label={tr("tools.podcast.filterLabel")} value={filter} wrapperClassName="w-28" onChange={(e) => setFilter(e.target.value as EpisodeFilter)}>
                <option value="all">{tr("tools.podcast.filterAll")}</option><option value="unfinished">{tr("tools.podcast.filterUnfinished")}</option>
                <option value="progress">{tr("tools.podcast.filterProgress")}</option><option value="played">{tr("tools.podcast.filterPlayed")}</option>
              </Select>
              <Button size="sm" variant="outline" onClick={() => setOldestFirst(!oldestFirst)}>{oldestFirst ? tr("tools.podcast.oldestFirst") : tr("tools.podcast.newestFirst")}</Button>
              <span className="text-xs text-muted-foreground">{tr("tools.podcast.count", { visible: visibleEpisodes.length, total: episodes.length })}</span>
            </div>}
            {episodesLoading ? <p className="text-xs text-muted-foreground">{tr("tools.podcast.loading")}</p> : episodes.length === 0 ? (
              <p className="text-xs text-muted-foreground">这个订阅里还没有单集。</p>
            ) : visibleEpisodes.length === 0 ? (
              <p className="text-xs text-muted-foreground">{tr("tools.podcast.noMatch")}</p>
            ) : (
              <ul data-testid="podcast-episodes" className="space-y-1">
                {visibleEpisodes.map((episode) => {
                  const isCurrent = playingEpisode?.id === episode.id;
                  return (
                    <li
                      key={episode.id}
                      className={`flex items-center gap-3 rounded-md px-2 py-2 ${
                        isCurrent ? "bg-accent" : "hover:bg-accent/50"
                      }`}
                    >
                      <Button
                        variant="ghost"
                        size="sm"
                        aria-label={isCurrent && status === "playing" ? tr("tools.podcast.pauseEpisode", { title: episode.title }) : tr("tools.podcast.playEpisode", { title: episode.title })}
                        onClick={() => void play(episode)}
                      >
                        {isCurrent && status === "playing" ? <Pause className="h-4 w-4" /> : <Play className="h-4 w-4" />}
                      </Button>
                      <div className="min-w-0 flex-1">
                        <p className="truncate text-sm">{episode.title}</p>
                        <p className="truncate text-xs text-muted-foreground">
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
