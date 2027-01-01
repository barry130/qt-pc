import { useT } from "@/lib/i18n";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { Play, Search, SearchX, Trash2, X } from "lucide-react";
import { useNavigate, useSearch } from "@tanstack/react-router";
import type { Album, Artist, Playlist, Track } from "@/types";
import {
  useSearchPageMax,
  useSourceRegistryStore,
  useSourceSupports,
} from "@/stores/sourceRegistry";
import * as sourceApi from "@/source-scripts";
import { useSourceUpdateStore } from "@/stores/source-update";
import { useSearchAnchor, useSearchResults } from "@/hooks/useSearchResults";
import { AddAllToQueueButton } from "./player/AddAllToQueueButton";
import type { PageResult } from "@/lib/paged-all";
import type { SearchHit } from "@/lib/search-results";
import { parseSearchType, type SearchType } from "@/lib/search-params";
import { packageContinuation, usePackageContinuation } from "@/stores/packageContinuation";
import { usePlayerStore } from "@/stores/player";
import { useMusicSourceStore } from "@/stores/musicSource";
import {
  addSearchHistory,
  clearSearchHistory,
  getSearchHistory,
  removeSearchHistoryItem,
} from "@/lib/search-history";
import { readAggregateSources } from "@/lib/aggregate-sources";
import { rankSongResults, searchSongKey, songSearchKeyword } from "@/lib/song-key";
import { filterTracks } from "@/lib/track-selection";
import { formatPlayCount } from "@/lib/format";
import { CoverCard, CoverGrid } from "./discovery/CoverCard";
import { ListLoadProgress, TrackRowsSkeleton } from "./discovery/Skeletons";
import { BackButton } from "@/components/layout/BackButton";
import { IconButton } from "@/components/common/IconButton";
import { TrackList } from "@/components/discovery/TrackList";
import { isComposingEnter } from "@/lib/keyboard";

import { Button, EmptyState, Input, Segmented } from "@/components/ui";
/**
 * 搜索页（路由 /search?q=，DESIGN §5.2：关键字走 URL query，前进 / 后退可复现）。
 *
 * 四类结果对应脚本层四个动作（DESIGN §6.5）：
 * - 歌曲   searchMusic（聚合模式走 data 包 searchMerged：包内打全部音源并合并成一条
 *          去重、按相关性排序的列表；不按源分段，见 lib/song-key.ts 与 DESIGN §1.2）
 * - 歌单   searchPlaylists → 跳歌单详情
 * - 歌手   searchArtists   → 跳歌手详情
 * - 专辑   searchAlbums    → 跳专辑详情
 *
 * 输入区还有三件配套事：
 * - 落地页（无 q）展示搜索历史及当前搜索模式的热词，进入时自动聚焦输入框。
 * - 输入中：按历史 + 热搜词前缀/包含联想（音源插件没有 suggest 接口，取自本地数据）
 * - 聚合开关只作用于「歌曲」页签（歌单/歌手/专辑保持当前源）
 *
 * 取全量（2026-10-30，用户 m05614）：四类结果与聚合模式都走 `useSearchResults` 的
 * all 模式 —— 进页就把后续页并发取完，没有哨兵，也没有「继续下拉加载更多 /
 * 已经到底了」。搜索类接口没有 total/hasMore 返回位，收尾只能靠「满页 = 可能
 * 还有下一页」推断（见 fetchPage），所以每页条数必须等于音源插件自述的 searchPageMax。
 *
 * 页签（`?type=`）进 URL（2026-10）：搜索页不在 KeepAliveOutlet 的常驻名单里，
 * 从歌单 / 歌手 / 专辑详情页返回时本组件是重新挂载的 —— 页签留在 useState 里
 * 就会被打回默认的「歌曲」，用户从「歌单」点进去的歌单，返回看到的是歌曲列表。
 * 详见 lib/search-params.ts。
 */
type Tab = SearchType;

const TABS: { key: Tab; label: string }[] = [
  { key: "song", label: "歌曲" },
  { key: "playlist", label: "歌单" },
  { key: "artist", label: "歌手" },
  { key: "album", label: "专辑" },
];

/** 翻页去重键：四个模型都有 platform + id，kind 前缀防跨页签串味 */
function hitKey(hit: SearchHit): string {
  switch (hit.kind) {
    case "song":
      return `song:${hit.track.platform}:${hit.track.id}`;
    case "playlist":
      return `playlist:${hit.playlist.platform}:${hit.playlist.id}`;
    case "artist":
      return `artist:${hit.artist.platform}:${hit.artist.id}`;
    case "album":
      return `album:${hit.album.platform}:${hit.album.id}`;
  }
}

/** 引擎侧结构不符时 sourceCall 会抛；这里再兜一层非数组，避免整页白屏 */
function asArray<T>(value: T[] | null | undefined): T[] {
  return Array.isArray(value) ? value : [];
}

export function SearchPage(): React.JSX.Element {
  const source = useMusicSourceStore((store) => store.activeSourceId);
  return source === "local" ? <LocalSearchRedirect /> : <OnlineSearchPage />;
}

function LocalSearchRedirect(): null {
  const navigate = useNavigate();
  const { q: query } = useSearch({ strict: false }) as { q?: string };
  useEffect(() => {
    void navigate({ to: "/library", search: { q: query ?? "" }, replace: true });
  }, [navigate, query]);
  return null;
}

function OnlineSearchPage(): React.JSX.Element {
  const tr = useT();
  const urlParams = useSearch({ strict: false }) as { q?: string; type?: string };
  const navigate = useNavigate();
  const activeSourceId = useMusicSourceStore((s) => s.activeSourceId);
  const aggregateMode = useMusicSourceStore((s) => s.aggregateMode);
  const setAggregateMode = useMusicSourceStore((s) => s.setAggregateMode);

  // 功能面门控（v4 契约）：音源插件声明当前源有没有歌单载体/歌手页/专辑，
  // 不支持的结果页签直接不渲染（这三类按当前源搜索，搜了也永远是空列表）；
  // 保留歌曲页签作为切换聚合搜索的入口。单源搜索仍需检查当前插件能力。
  const supportsSearch = useSourceSupports(activeSourceId, "search");
  const supportsHotWords = useSourceSupports(activeSourceId, "hotWords");
  const supportsPlaylists = useSourceSupports(activeSourceId, "playlists");
  const supportsArtist = useSourceSupports(activeSourceId, "artist");
  const supportsAlbum = useSourceSupports(activeSourceId, "album");
  const tabs = useMemo(
    () =>
      TABS.filter((t) => {
        if (t.key === "playlist") return supportsPlaylists;
        if (t.key === "artist") return supportsArtist;
        if (t.key === "album") return supportsAlbum;
        return true;
      }),
    [supportsPlaylists, supportsArtist, supportsAlbum],
  );

  const [keyword, setKeyword] = useState(urlParams.q ?? "");
  const [history, setHistory] = useState<string[]>([]);
  const [hotWords, setHotWords] = useState<string[]>([]);
  const [aggregateSources, setAggregateSources] = useState<string[] | null>();
  const [suggestOpen, setSuggestOpen] = useState(false);
  const [suggestedWord, setSuggestedWord] = useState<string | null>(null);
  const suggestionsId = useId();
  const inputRef = useRef<HTMLInputElement | null>(null);
  const playQueue = usePlayerStore((s) => s.playQueue);

  // URL 上的 q / type 是本次搜索的唯一真源（前进 / 后退 / 从详情页返回可复现，
  // DESIGN §5.2）。**页签不能用 useState**：本页不常驻，返回时会重新挂载，
  // 本地 state 会被初始化成默认值 —— 从「歌单」进详情再返回就变回歌曲列表。
  const q = urlParams.q?.trim() ?? "";
  const tab = parseSearchType(urlParams.type);
  const songQuery = songSearchKeyword(q);
  useEffect(() => {
    setKeyword(q);
    setSuggestOpen(false);
    setSuggestedWord(null);
  }, [q]);

  /**
   * 每页条数必须**等于音源插件自述的 searchPageMax**：搜索类接口没有 total/hasMore
   * 返回位，「满页 = 可能还有下一页」是唯一的收尾依据。传超限值会在第 1 页就被
   * 判成到底 —— 酷狗恒给 30、QQ 要 100 直接返回 0 条（见 AlbumPage 同名注释）。
   *
   * 聚合模式只能传一个 size，取**用户选中且启用的源的最小值**：只要一个
   * 源的上限低于它，那个源就会恒定返回不满页，所以整轮的「还有下一页」按「任一
   * 源满页」判（见 fetchPage），而不是看合并后的总条数。
   */
  const pageSize = useSearchPageMax(activeSourceId);
  const registrySources = useSourceRegistryStore((s) => s.sources);
  const registryGeneration = useSourceRegistryStore((s) => s.generation);
  const routes = useSourceUpdateStore((s) => s.local?.routes);
  const searchable = useMemo(() => registrySources.filter((source) =>
    source.id !== "local" && source.features?.search !== false && !routes?.[source.id]?.hideAggregate
  ), [registrySources, routes]);
  const aggregatePool = (allowed: string[] | null) =>
    allowed === null ? searchable : searchable.filter((source) => allowed.includes(source.id));

  /**
   * 重置键：换词 / 换页签 / 切聚合开关 / 换音源 / 换每页条数（注册表异步到位）
   * 都回第一页重拉。**activeSourceId 也进键**：聚合模式下它其实不影响取数，但
   * 换源即重搜的语义要和单源一致，不能只在单源路径生效。
   */
  const singleDisabled = tab === "song" && !aggregateMode && !supportsSearch;
  const modeKey = aggregateMode ? "agg:" + searchable.map((source) => source.id).join(",") : singleDisabled ? "disabled" : "one";
  const resetKey = `${q}|${tab}|${modeKey}|${activeSourceId}|${pageSize}|${registryGeneration}`;

  const fetchPage = async (page: number): Promise<PageResult<SearchHit>> => {
    if (!q || singleDisabled || !tabs.some(item => item.key === tab)) return { list: [], hasMore: false };
    let hits: SearchHit[];
    let full: boolean;
    if (tab === "song" && aggregateMode) {
      // 空列表表示在音源平台管理中明确全关。插件协议把空数组当作全选，必须先短路。
      const allowed = await readAggregateSources();
      const pool = aggregatePool(allowed);
      if (allowed?.length === 0 || (registrySources.length && !pool.length)) return { list: [], hasMore: false };
      const limits = pool
        .map((s) => s.searchPageMax)
        .filter((n): n is number => typeof n === "number" && n > 0);
      const size = limits.length > 0 ? Math.min(...limits) : pageSize;
      const page1 = await sourceApi.searchMergedPage(songQuery, page, size, {
        sources: allowed ?? undefined,
        preferSource: activeSourceId,
      });
      hits = asArray(page1.tracks).map((track) => ({ kind: "song" as const, track }));
      // 「还有下一页」由音源插件按**合并前的各源原始条数**判定（`full`）：合并去重
      // 后的条数必然少于各源之和，拿它比 pageSize 会在第 1 页就误判到底。
      full = page1.full;
    } else if (tab === "song") {
      const list = asArray(await sourceApi.searchMusic(songQuery, activeSourceId, page, pageSize));
      hits = list.map((track) => ({ kind: "song" as const, track }));
      full = list.length >= pageSize;
    } else if (tab === "playlist") {
      const list = asArray(await sourceApi.searchPlaylists(activeSourceId, q, page, pageSize));
      hits = list.map((playlist) => ({ kind: "playlist" as const, playlist }));
      full = list.length >= pageSize;
    } else if (tab === "artist") {
      const list = asArray(await sourceApi.searchArtists(activeSourceId, q, page, pageSize));
      hits = list.map((artist) => ({ kind: "artist" as const, artist }));
      full = list.length >= pageSize;
    } else {
      const list = asArray(await sourceApi.searchAlbums(activeSourceId, q, page, pageSize));
      hits = list.map((album) => ({ kind: "album" as const, album }));
      full = list.length >= pageSize;
    }
    return { list: hits, hasMore: full };
  };

  const { items, results, loading, error, finished, reload, retry, viewport, setFilter } = useSearchResults({
    fetchPage,
    keyOf: (hit) => aggregateMode && hit.kind === "song" ? searchSongKey(hit.track) : hitKey(hit),
    resetKey,
    pageSize,
  });

  // 有 q 才算「搜过」：落地页（历史 + 热搜）只在没有关键词时展示
  const searched = q.length > 0;
  const searching = searched && loading;

  // 当前页签被功能面挤掉（切音源/换包后）时回退「歌曲」，否则内容区会停在
  // 一个已不渲染的页签上。页签在 URL 里 ⇒ 回退也必须改写 URL（replace，
  // 不留历史），不能只改本地 state
  useEffect(() => {
    if (tabs.some((t) => t.key === tab)) return;
    void navigate({ to: "/search", search: { q, type: "song" }, replace: true });
  }, [tabs, tab, q, navigate]);

  // 搜索历史只在挂载时读一次（增删在本地改完同步落盘）
  useEffect(() => {
    void getSearchHistory().then(setHistory).catch(() => {});
  }, []);

  /**
   * 落地页（没有关键词）是**搜索的入口**而不是一张空列表：进来就把光标放进
   * 输入框，用户从标题栏点「搜索」之后可以直接打字。
   *
   * 只在落地页抢焦点：带着 `?q=` 进来（前进 / 后退 / 从详情页返回）时焦点
   * 不该跳走 —— 那时用户要看的是结果，而不是准备输入下一句。
   */
  useEffect(() => {
    if (!searched) inputRef.current?.focus();
  }, [searched]);

  // 单源热词独立于聚合白名单。换源后忽略上一轮迟到的结果。
  useEffect(() => {
    let cancelled = false;
    void readAggregateSources()
      .then((sources) => {
        if (cancelled) return [];
        setAggregateSources(sources);
        setHotWords([]);
        if (!aggregateMode) return supportsHotWords ? sourceApi.getHotWords(activeSourceId) : [];
        return sources?.length === 0 ? [] : sourceApi.getAllHotWords(sources ?? undefined);
      })
      .then((words) => {
        if (!cancelled) setHotWords(Array.isArray(words) ? words : []);
      })
      .catch(() => {
        if (!cancelled) setHotWords([]);
      });
    return () => {
      cancelled = true;
    };
  }, [activeSourceId, aggregateMode, registryGeneration, supportsHotWords]);

  const submit = useCallback(
    (kw: string): void => {
      const trimmed = kw.trim();
      if (!trimmed) return;
      setKeyword(trimmed);
      setSuggestOpen(false);
      setSuggestedWord(null);
      // 历史只记「主动发起的搜索」：前进/后退复现 URL 不算，避免污染历史
      void addSearchHistory(trimmed).then(() => getSearchHistory()).then(setHistory).catch(() => {});
      // 正常只负责导航：q 变了 resetKey 就变，useSearchResults 自己回第一页重拉，
      // 这里再取一次数只会对同一次提交打两遍引擎请求。
      // 例外：提交的词与当前 URL 相同时 navigate 不产生新的 q、resetKey 不动，
      // 主动 reload 一次，保证「重复回车 = 重新搜索」的手感。
      if (trimmed === q) {
        reload();
      } else {
        // type 必须显式带上：不传的话 validateSearch 会把它落回默认的「歌曲」，
        // 用户正停在「歌单」页签搜同一个词就被踢回歌曲列表
        void navigate({ to: "/search", search: { q: trimmed, type: tab } });
      }
    },
    [navigate, q, reload, tab],
  );

  // 联想：历史 + 热搜词里按包含关系筛（无 suggest 接口，本地数据够用且零成本）
  const suggestions = useMemo(() => {
    const kw = keyword.trim().toLowerCase();
    if (!kw) return [];
    const seen = new Set<string>();
    const out: string[] = [];
    for (const word of [...history, ...hotWords]) {
      const w = word.trim();
      if (!w || seen.has(w)) continue;
      seen.add(w);
      if (w.toLowerCase().includes(kw) && w.toLowerCase() !== kw) out.push(w);
      if (out.length >= 8) break;
    }
    return out;
  }, [keyword, history, hotWords]);
  const suggestionsVisible = suggestOpen && suggestions.length > 0;
  const suggestionIndex = suggestionsVisible && suggestedWord !== null
    ? suggestions.indexOf(suggestedWord)
    : -1;

  /**
   * 切页签 = 改 URL（replace，不新增历史条目）。用 replace 的理由：页签是
   * 同一个搜索视图的切换，不该让「返回」变成在页签之间来回跳 —— 从详情页
   * 返回时 history 里最新那条就是当前页签，返回的是上一页而不是上一个页签。
   */
  const switchTab = (t: Tab): void => {
    if (t === tab) return;
    void navigate({ to: "/search", search: { q, type: t }, replace: true });
  };

  const removeHistory = (kw: string): void => {
    setHistory((h) => h.filter((k) => k !== kw));
    void removeSearchHistoryItem(kw).catch(() => {});
  };

  const clearHistory = (): void => {
    setHistory([]);
    void clearSearchHistory().catch(() => {});
  };

  /**
   * 歌手 / 专辑都跳各自的详情页（路由 /artist、/album），不再直接取歌播放：
   * 详情页能先看清单再决定播不播，也和歌单的交互保持一致。
   * 2026-10-06：歌手页已支持按真实 id 取作品，这里把 id 放 `?id=`、名字放 `?name=`，
   * `$id` 位置仍放（encode 过的）名字 —— 详情页没有 `?name=` 时会把它当名字用，
   * 老书签和只有名字的跳转（TrackList）照样能进，见 ArtistPage 注释。
   */
  const openArtist = useCallback(
    (a: Artist): void => {
      void navigate({
        to: "/artist/$platform/$id",
        params: { platform: a.platform, id: encodeURIComponent(a.name) },
        search: { id: a.id, name: a.name },
      });
    },
    [navigate],
  );

  const openAlbum = useCallback(
    (a: Album): void => {
      void navigate({
        to: "/album/$platform/$id",
        params: { platform: a.platform, id: encodeURIComponent(a.name) },
      });
    },
    [navigate],
  );

  /** 歌单卡片的稳定回调（封面卡 memo 的前提，见 CoverCard 注释） */
  const pickPlaylist = useCallback(
    (p: Playlist): void => {
      void navigate({
        to: "/playlist/$platform/$id",
        params: { platform: p.platform, id: p.id },
      });
    },
    [navigate],
  );

  const empty = items.length === 0;
  const install = <Button size="sm" variant="outline" onClick={() => {
    usePackageContinuation.setState({ pending: packageContinuation({ q, type: tab }) });
    void navigate({ to: "/settings/$section", params: { section: "source-package" } });
  }}>检查音源插件，保留搜索</Button>;

  // 四个页签共用一份分页列表（resetKey 里带页签 ⇒ 列表里只有一种 kind），
  // 渲染前按 kind 摊平成各自的模型；只有当前页签那一路非空。
  const { songs, matched, playlists, artists, albums } = useMemo(() => {
    const songs: Track[] = [];
    const playlists: Playlist[] = [];
    const artists: Artist[] = [];
    const albums: Album[] = [];
    for (const hit of items) {
      switch (hit.kind) {
        case "song": songs.push(hit.track); break;
        case "playlist": playlists.push(hit.playlist); break;
        case "artist": artists.push(hit.artist); break;
        case "album": albums.push(hit.album); break;
      }
    }
    return { ...rankSongResults(songs, songQuery), playlists, artists, albums };
  }, [items, songQuery]);
  const filtered = results.filter.trim() !== "";
  const matches = useMemo(() => filterTracks(songs, results.filter), [songs, results.filter]);
  useSearchAnchor(viewport, results, matches);

  const aggregateDisabled = tab === "song" && aggregateMode && aggregateSources !== undefined &&
    (aggregateSources?.length === 0 || (registrySources.length > 0 && !aggregatePool(aggregateSources).length));
  const offerAggregate = tab === "song" && searched && !aggregateMode && finished && !error &&
    !matched && !filtered && keyword.trim() === q && aggregateSources !== undefined &&
    aggregatePool(aggregateSources).some((source) => source.id !== activeSourceId);
  const tryAggregate = offerAggregate && (
    <Button variant="outline" size="sm" icon={<Search className="h-3.5 w-3.5" />} onClick={() => setAggregateMode(true)}>
      {tr("tools.search.tryAggregate")}
    </Button>
  );

  return (
    <div className="@container/search flex h-full min-w-0 flex-col">
      <div className="relative flex shrink-0 items-center gap-3 border-b border-border/50 px-6 pb-3 pt-3.5">
        <BackButton />
        <div className="relative min-w-0 flex-1">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
          <input
            ref={inputRef}
            role="combobox"
            aria-label={tr("tools.search.inputLabel")}
            aria-autocomplete="list"
            aria-expanded={suggestionsVisible}
            aria-controls={suggestionsVisible ? suggestionsId : undefined}
            aria-activedescendant={suggestionIndex >= 0 ? `${suggestionsId}-${suggestionIndex}` : undefined}
            value={keyword}
            onChange={(e) => {
              setKeyword(e.target.value);
              setSuggestOpen(true);
              setSuggestedWord(null);
            }}
            onFocus={() => setSuggestOpen(true)}
            onBlur={() => {
              setSuggestOpen(false);
              setSuggestedWord(null);
            }}
            onKeyDown={(e) => {
              // 方向键和回车在输入法选词期间均交给输入法。
              if (isComposingEnter(e)) return;
              if ((e.key === "ArrowDown" || e.key === "ArrowUp") && suggestions.length > 0) {
                e.preventDefault();
                setSuggestOpen(true);
                const next = suggestionIndex < 0
                  ? e.key === "ArrowDown" ? 0 : suggestions.length - 1
                  : (suggestionIndex + (e.key === "ArrowDown" ? 1 : -1) + suggestions.length) % suggestions.length;
                setSuggestedWord(suggestions[next]);
              } else if (e.key === "Enter") {
                e.preventDefault();
                submit(suggestionIndex >= 0 ? suggestions[suggestionIndex] : keyword);
              } else if (e.key === "Escape") {
                setSuggestOpen(false);
                setSuggestedWord(null);
              }
            }}
            placeholder="搜索歌曲 / 歌单 / 歌手 / 专辑"
            className="h-10 w-full rounded-xl border border-input bg-secondary/40 pl-10 pr-9 text-sm outline-none transition-colors duration-fast placeholder:text-muted-foreground focus-visible:bg-background focus-visible:ring-2 focus-visible:ring-ring"
          />
          {keyword && (
            <button
              type="button"
              aria-label="清空输入"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => {
                setKeyword("");
                setSuggestOpen(false);
                setSuggestedWord(null);
                inputRef.current?.focus();
              }}
              className="absolute right-2 top-1/2 flex h-5 w-5 -translate-y-1/2 items-center justify-center rounded-full text-muted-foreground/70 transition-colors hover:bg-secondary hover:text-foreground"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          )}
          {suggestionsVisible && (
            <div id={suggestionsId} role="listbox" aria-label={tr("tools.search.suggestions")} className="qt-dropdown-scroll absolute inset-x-0 top-full z-20 mt-2 rounded-xl border border-border bg-popover py-1 text-popover-foreground shadow-raised">
              {suggestions.map((w, index) => (
                <button
                  key={w}
                  id={`${suggestionsId}-${index}`}
                  type="button"
                  role="option"
                  tabIndex={-1}
                  aria-selected={index === suggestionIndex}
                  // 保持输入焦点；真正的 click 同时支持鼠标、触摸与辅助技术。
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => submit(w)}
                  className={`flex w-full items-center gap-2 px-3 py-1.5 text-left text-sm transition-colors hover:bg-secondary ${index === suggestionIndex ? "bg-secondary" : ""}`}
                >
                  <Search className="h-3 w-3 shrink-0 text-muted-foreground" />
                  <span className="truncate">{w}</span>
                </button>
              ))}
            </div>
          )}
        </div>
        <Button
          variant="primary"
          size="lg"
          onClick={() => submit(keyword)}
          disabled={searching || !keyword.trim()}
        >
          {searching ? "搜索中…" : "搜索"}
        </Button>
        {tab === "song" && songs.length > 0 && (
          <Input type="search" className="h-10 w-32 max-w-[30%] text-xs" value={results.filter}
            aria-label={tr("tools.search.filter")} placeholder={tr("tools.search.filter")}
            onChange={(event) => setFilter(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape" && !event.nativeEvent.isComposing) {
                event.preventDefault();
                setFilter("");
              }
            }} />
        )}
      </div>

      {/* 页签栏只在**搜过之后**出现：落地页（历史 / 热搜）上没有结果可
          切，摆一排灰按钮只会让人以为「搜索已经开始但没结果」。 */}
      {searched && (
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border/50 px-6 py-2">
        <Segmented
          label="搜索类型"
          value={tab}
          options={tabs.map((item) => ({ value: item.key, label: item.label }))}
          onChange={switchTab}
        />
        {tab === "song" && (
          <Button
            variant="choice"
            selected={aggregateMode}
            onClick={() => setAggregateMode(!aggregateMode)}
            title="同时搜索全部音源，自动去重后合并成一条列表"
            className="ml-auto"
          >
            聚合搜索
          </Button>
        )}
        {tab === "song" && <Button size="sm" variant="ghost" onClick={() => void navigate({ to: "/library", search: { q: keyword.trim(), personal: true } })}>查本地、下载与收藏</Button>}
        {tab === "song" && songs.length > 0 && (
          // 搜索进页即拉全量（all 模式），补页期间 songs 还在涨，所以文案与
          // title 都写清条数，避免用户以为只放了屏幕里那几首。
          <Button
            variant="ghost"
            icon={<Play className="h-3.5 w-3.5 fill-current" />}
            disabled={!matches.length}
            onClick={() => void playQueue(matches, 0)}
            title={filtered ? tr("queueAction.playFiltered", { count: matches.length }) : `用已加载的 ${songs.length} 首替换队列，从第一首开始播放`}
          >
            {filtered ? tr("tools.search.playMatches", { count: matches.length }) : "播放全部"}
          </Button>
        )}
        {tab === "song" && songs.length > 0 && <AddAllToQueueButton tracks={matches} filtered />}
      </div>
      )}

      <div ref={viewport} data-track-viewport className="min-h-0 flex-1 overflow-y-auto">
        {error !== null && empty && (
          <div className="flex flex-col items-center gap-3 p-6 text-center text-sm text-destructive">
            <p role="alert">搜索失败：{error}</p>
            <Button variant="ghost" onClick={retry}>{tr("tools.search.retry")}</Button>
            {install}
          </div>
        )}
        {error === null && searched && empty && !searching && (
          // 空状态给出口（UX 审查：No Results 不能是死胡同）
          <div className="flex flex-col items-center gap-2 py-14 text-center">
            <SearchX className="h-8 w-8 text-muted-foreground/50" aria-hidden />
            {singleDisabled ? (
              <p className="text-sm text-muted-foreground">{tr("tools.search.singleDisabled")}</p>
            ) : aggregateDisabled ? (
              <>
                <p className="text-sm text-muted-foreground">{tr("tools.search.aggregateDisabled")}</p>
                {supportsSearch && <Button variant="outline" size="sm" onClick={() => setAggregateMode(false)}>
                  {tr("tools.search.useCurrent")}
                </Button>}
              </>
            ) : (
              <>
                <p className="text-sm text-muted-foreground">没有找到相关内容</p>
                <p className="text-xs text-muted-foreground/70">
                  换个关键词试试，或用标题栏切换音源再搜
                </p>
              </>
            )}
            {tryAggregate}
            {(!aggregateDisabled || !supportsSearch) && install}
          </div>
        )}
        {offerAggregate && !empty && (
          <div className="flex flex-wrap items-center gap-3 px-6 pt-3 text-xs text-muted-foreground">
            {tr("tools.search.alternate")}
            {tryAggregate}
          </div>
        )}
        {!error && searching && empty && <div className="px-2 pb-6 pt-2"><TrackRowsSkeleton rows={6} /></div>}

        {/* 落地页 = 搜索首页：历史 / 热门搜索（只在还没搜过时展示） */}
        {!searched && !searching && (
          <SearchLanding
            history={history}
            hotWords={hotWords}
            aggregate={aggregateMode}
            onPick={submit}
            onRemoveHistory={removeHistory}
            onClearHistory={clearHistory}
          />
        )}

        {/* 歌曲页签：单源与聚合都是一条列表，每行歌名右侧标出平台简称
            （聚合去重后「它来自哪个源」仍然是有用信息） */}
        {tab === "song" && songs.length > 0 && (
          matches.length > 0
            ? <div className="px-2 pb-6 pt-2"><TrackList tracks={matches} showCollect showDownload viewport={viewport} /></div>
            : <EmptyState title={tr("queue.noMatch")} />
        )}

        {tab === "playlist" && playlists.length > 0 && (
          <div className="px-6 pb-6 pt-2">
            <CoverGrid items={playlists} viewport={viewport}>
              {(playlist) => (
                <CoverCard
                  key={playlist.id}
                  name={playlist.name}
                  picUrl={playlist.picUrl}
                  subtitle={playlist.playCount ? `${formatPlayCount(playlist.playCount)}次播放` : ""}
                  item={playlist}
                  onPick={pickPlaylist}
                />
              )}
            </CoverGrid>
          </div>
        )}

        {tab === "artist" && artists.length > 0 && (
          <div className="px-6 pb-6 pt-2">
            <CoverGrid items={artists} viewport={viewport}>
              {(artist) => (
                <CoverCard
                  key={artist.id}
                  name={artist.name}
                  picUrl={artist.picUrl}
                  item={artist}
                  onPick={openArtist}
                />
              )}
            </CoverGrid>
          </div>
        )}

        {tab === "album" && albums.length > 0 && (
          <div className="px-6 pb-6 pt-2">
            <CoverGrid items={albums} viewport={viewport}>
              {(album) => (
                <CoverCard
                  key={album.id}
                  name={album.name}
                  picUrl={album.picUrl}
                  subtitle={album.artist ?? ""}
                  item={album}
                  onPick={openAlbum}
                />
              )}
            </CoverGrid>
          </div>
        )}

        {/* 全量拉取（all 模式）：没有哨兵、也没有「已经到底了」。
            后台补页失败时 error 有值但列表还在，给一个「重试」出口，
            否则只剩顶部红字、没有任何自救路径。 */}
        {searched && error !== null && !empty && (
          <div className="py-3 text-center text-xs text-muted-foreground">
            <button
              type="button"
              onClick={retry}
              className="text-destructive underline-offset-2 hover:underline"
            >
              {tr("tools.search.retryRemaining")}
            </button>
          </div>
        )}
        {searched && !empty && (
          <ListLoadProgress finished={finished} count={items.length} noun="结果" unit="条" />
        )}
      </div>
    </div>
  );
}

/**
 * 落地页 = 搜索的首页：**搜索历史 / 热门搜索**。
 *
 * 只在没有关键词时渲染。热搜跟随单源或聚合搜索模式。
 * 这里不放「热门歌单」—— 用户明确说过要的是热门**搜索**；歌单推荐在「歌单广场」
 * 里已经有整页，塞进搜索首页只会把用户真正要的入口挤下去。
 */
function SearchLanding(props: {
  history: string[];
  hotWords: string[];
  aggregate: boolean;
  onPick: (kw: string) => void;
  onRemoveHistory: (kw: string) => void;
  onClearHistory: () => void;
}): React.JSX.Element {
  const nothing = props.history.length === 0 && props.hotWords.length === 0;

  return (
    <div className="w-full px-6 py-4">
      {nothing && (
        <EmptyState title="输入歌名、歌手或专辑名开始搜索；搜过和听过的歌会自动出现在这里。" />
      )}

      {props.history.length > 0 && (
        <LandingSection
          title="搜索历史"
          action={
            <IconButton label="清空搜索历史" danger onClick={props.onClearHistory}>
              <Trash2 />
            </IconButton>
          }
        >
          <div className="flex flex-wrap gap-2">
            {props.history.map((kw) => (
              <span
                key={kw}
                className="group flex h-8 items-center gap-2 rounded-lg border border-border/60 bg-secondary/40 pl-3 pr-2 text-xs transition-colors duration-fast hover:bg-secondary"
              >
                <button
                  type="button"
                  onClick={() => props.onPick(kw)}
                  className="max-w-40 truncate rounded-sm text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  title={kw}
                >
                  {kw}
                </button>
                <button
                  type="button"
                  aria-label={`删除历史 ${kw}`}
                  onClick={() => props.onRemoveHistory(kw)}
                  className="rounded-full p-0.5 text-muted-foreground transition-colors duration-fast hover:bg-background hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <X className="h-3 w-3" />
                </button>
              </span>
            ))}
          </div>
        </LandingSection>
      )}

      {props.hotWords.length > 0 && (
        <LandingSection
          title="热门搜索"
          hint={props.aggregate ? "多源聚合" : "按当前音源"}
          className={props.history.length > 0 ? "mt-8" : undefined}
        >
          <ol className="grid grid-cols-1 gap-x-8 @min-[32rem]/search:grid-cols-2">
            {props.hotWords.slice(0, 14).map((word, i) => (
              <li key={word}>
                <button
                  type="button"
                  onClick={() => props.onPick(word)}
                  className="flex w-full items-center gap-3 rounded-lg px-3 py-3 text-left text-sm transition-colors duration-fast hover:bg-secondary/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                >
                  <span
                    className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-xs tabular-nums ${
                      i < 3 ? "bg-secondary font-semibold text-foreground" : "text-muted-foreground"
                    }`}
                  >
                    {i + 1}
                  </span>
                  <span className="truncate">{word}</span>
                </button>
              </li>
            ))}
          </ol>
        </LandingSection>
      )}
    </div>
  );
}

/** 落地页的一个区块：标题 +（可选）右侧动作 / 说明 */
function LandingSection(props: {
  title: string;
  hint?: string;
  action?: React.ReactNode;
  className?: string;
  children: React.ReactNode;
}): React.JSX.Element {
  return (
    <section className={props.className}>
      <div className="flex items-center justify-between">
        <h3 className="flex items-center gap-2 text-base font-semibold text-foreground">
          {props.title}
          {props.hint ? (
            <span className="text-xs font-normal text-muted-foreground">{props.hint}</span>
          ) : null}
        </h3>
        {props.action}
      </div>
      <div className="mt-4">{props.children}</div>
    </section>
  );
}
