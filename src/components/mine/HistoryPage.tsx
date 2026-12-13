import { useT } from "@/lib/i18n";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useSourceLabelFn } from "@/stores/sourceRegistry";
import { usePlayerStore } from "@/stores/player";
import { History, Play, RotateCcw, Trash2, X } from "lucide-react";
import { errMsg } from "@/lib/utils";
import { retainTrackSelection, trackSelectionKey } from "@/lib/track-selection";
import type { HistoryItem, Track } from "@/types";
import * as ipc from "@/services/ipc";
import { TrackList } from "../discovery/TrackList";
import { IconButton } from "../common/IconButton";
import { useKeepAliveActive } from "@/components/layout/keepAliveActive";

import { Button, EmptyState, Input, PageHeader, RowsSkeleton, Select } from "@/components/ui";
import { matchesListeningQuery } from "@/lib/listening-tools";
import { AddAllToQueueButton } from "../player/AddAllToQueueButton";

const HISTORY_PAGE = 200;
/**
 * 最近播放（路由 /history，DESIGN §5.3）。
 *
 * 历史由 Rust 侧在播放开始时自动写入（同一首歌去重、保留最近一次），
 * 前端负责读取、单条移除、多选删除与清空。
 *
 * 另有一类「看不见的记录」：指向已丢失文件的条目在 Rust 侧被 `missing = 1` 过滤掉了
 * （文件被删/移走后不该还能点播），但它们仍留在库里。页面上单独给条数 +
 * 一键清理，否则用户清空后仍会看到「历史里还有东西」却无从下手。
 */
export function HistoryPage(): React.JSX.Element {
  const tr = useT();
  const [items, setItems] = useState<HistoryItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [more, setMore] = useState(false);
  const [appending, setAppending] = useState(false);
  const offset = useRef(0);
  const [error, setError] = useState<string | null>(null);
  /** 多选删除：与 TrackList 的选择态同口径（key 用 `platform:id`）。 */
  const [selected, setSelected] = useState<Set<string>>(new Set());
  /** 指向已丢失文件的历史条数（列表里看不到这部分） */
  const [missing, setMissing] = useState(0);
  const [query, setQuery] = useState("");
  const [source, setSource] = useState("");
  const [day, setDay] = useState("");
  const [period, setPeriod] = useState("");
  const sourceName = useSourceLabelFn();
  const viewport = useRef<HTMLDivElement>(null);
  const generation = useRef(0);
  const cancelLoad = useCallback(() => { generation.current++; }, []);

  const load = useCallback(async (): Promise<void> => {
    const request = ++generation.current;
    setLoading(true);
    setAppending(false);
    setMore(false);
    setError(null);
    try {
      const [list, gone] = await Promise.all([
        ipc.listHistory(HISTORY_PAGE + 1),
        ipc.countMissingHistory().catch(() => 0),
      ]);
      if (request !== generation.current) return;
      const page = Array.isArray(list) ? list : [];
      setItems(page.slice(0, HISTORY_PAGE));
      setMore(page.length > HISTORY_PAGE);
      offset.current = HISTORY_PAGE;
      setMissing(typeof gone === "number" ? gone : 0);
    } catch (err) {
      if (request === generation.current) setError(errMsg(err));
    } finally {
      if (request === generation.current) setLoading(false);
    }
  }, []);

  const loadMore = async () => {
    if (appending || loading || !more) return;
    const request = ++generation.current;
    setAppending(true);
    setError(null);
    try {
      const page = await ipc.listHistory(HISTORY_PAGE + 1, offset.current);
      if (request !== generation.current) return;
      const seen = new Set(items.map(({ track }) => trackSelectionKey(track)));
      const extra = page.slice(0, HISTORY_PAGE).filter(({ track }) => !seen.has(trackSelectionKey(track)));
      setItems([...items, ...extra]);
      offset.current += HISTORY_PAGE;
      setMore(page.length > HISTORY_PAGE && extra.length > 0);
    } catch (err) {
      if (request === generation.current) setError(errMsg(err));
    } finally {
      if (request === generation.current) setAppending(false);
    }
  };

  // 本页常驻缓存（挂载后不再卸载）：历史由播放自动写入，只在首次挂载拉一次的话
// 刚听过的歌不会出现。改为每次切回本页时重拉。
  const active = useKeepAliveActive();

  useEffect(() => {
    if (!active) return;
    void load();
    return cancelLoad;
  }, [active, load, cancelLoad]);

  const toggleSelect = useCallback((trackId: string): void => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(trackId)) next.delete(trackId);
      else next.add(trackId);
      return next;
    });
  }, []);

  /** 单条移除：× 按钮与多选态一起清，避免删完还留着一个选不中的 id */
  const removeOne = async (track: Track): Promise<void> => {
    setError(null);
    try {
      await ipc.removeHistory(track);
      setSelected((prev) => {
        const key = trackSelectionKey(track);
        if (!prev.has(key)) return prev;
        const next = new Set(prev);
        next.delete(key);
        return next;
      });
      await load();
    } catch (err) {
      setError(errMsg(err));
    }
  };

  const removeSelected = async (): Promise<void> => {
    const picked = tracks.filter((track) => selected.has(trackSelectionKey(track)));
    if (picked.length === 0) return;
    setError(null);
    try {
      await ipc.removeHistoryMany(picked);
      setSelected(new Set());
      await load();
    } catch (err) {
      setError(errMsg(err));
    }
  };

  const clear = async (): Promise<void> => {
    setError(null);
    try {
      await ipc.clearHistory();
      setSelected(new Set());
      await load();
    } catch (err) {
      setError(errMsg(err));
    }
  };

  const purgeMissing = async (): Promise<void> => {
    setError(null);
    try {
      await ipc.purgeMissingHistory();
      await load();
    } catch (err) {
      setError(errMsg(err));
    }
  };

  const sources = useMemo(() => [...new Set(items.map(({ track }) => track.platform))], [items]);
  const groups = useMemo(() => {
    const byDate = new Map<string, Track[]>();
    for (const { track, playedAt } of items) {
      if (source && source !== track.platform) continue;
      if (!matchesListeningQuery(query, [track.title, track.singer, track.album])) continue;
      const timestamp = new Date(playedAt);
      if (period && Math.floor(timestamp.getHours() / 6) !== Number(period)) continue;
      const date = timestamp.toLocaleDateString();
      const group = byDate.get(date) ?? [];
      group.push(track);
      byDate.set(date, group);
    }
    return byDate;
  }, [items, source, query, period]);
  const tracks = useMemo(() => day ? groups.get(day) ?? [] : [...groups.values()].flat(), [groups, day]);
  const filtered = !!(query.trim() || day || source || period);
  const hasFilterFacets = Boolean(source || day || period);
  const picked = useMemo(() => selected.size ? tracks.filter((track) => selected.has(trackSelectionKey(track))) : tracks, [selected, tracks]);
  const activeFilterClass =
    "border-primary/45 bg-primary/[0.05] text-primary codex:border-foreground/35 codex:bg-secondary codex:text-foreground";
  const resetFilters = (): void => {
    setSource("");
    setDay("");
    setPeriod("");
  };
  useEffect(() => {
    if (viewport.current) viewport.current.scrollTop = 0;
  }, [day, source, query, period]);
  useEffect(() => {
    setSelected((prev) => retainTrackSelection(tracks, prev));
  }, [tracks]);

  return (
    <div className="flex h-full min-w-0 flex-col">
      <PageHeader
        title="最近播放"
        className="border-b border-border/70"
        description={<>
            {filtered ? tr("tools.history.found", { found: tracks.length, total: items.length }) : tr("tools.history.total", { count: tracks.length })}
            {missing > 0 && (
              <>
                <span className="mx-2 text-border">|</span>
                <span>另有 {missing} 条记录指向的文件已不在</span>
                <button
                  type="button"
                  className="ml-2 underline hover:text-foreground"
                  onClick={() => void purgeMissing()}
                >
                  清理
                </button>
              </>
            )}
        </>}
        actions={<>
          <Input type="search" aria-label={tr("tools.history.searchLabel")} placeholder={tr("tools.history.searchPlaceholder")} value={query}
            className="w-64 max-w-full"
            onChange={(e) => { setQuery(e.target.value); setSelected(new Set()); }} />
          {selected.size > 0 && (
            <>
              <span className="text-xs text-muted-foreground">
                已选 {selected.size} 首
              </span>
              <IconButton
                label={`删除选中的 ${selected.size} 首播放记录`}
                variant="outline"
                size="lg"
                hover="secondary"
                danger
                onClick={() => void removeSelected()}
              >
                <X />
              </IconButton>
            </>
          )}
          {!filtered && tracks.length > 0 && (
            <IconButton
              label="清空播放记录"
              variant="outline"
              size="lg"
              hover="secondary"
              danger
              onClick={() => void clear()}
            >
              <Trash2 />
            </IconButton>
          )}
        </>}
      >
        {(items.length > 0 || filtered) && (
          <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
            <div className="flex min-w-0 flex-wrap items-center gap-1.5">
              <Select
                controlSize="sm"
                wrapperClassName="w-[6.75rem]"
                className={source ? activeFilterClass : undefined}
                aria-label="播放来源"
                value={source}
                onChange={(event) => setSource(event.target.value)}
              >
                <option value="">全部来源</option>
                {sources.map((platform) => <option key={platform} value={platform}>{platform === "local" ? "本地" : sourceName(platform)}</option>)}
                {source && !sources.includes(source) && <option value={source}>{source}</option>}
              </Select>
              <Select
                controlSize="sm"
                wrapperClassName="w-[9.25rem]"
                className={day ? activeFilterClass : undefined}
                aria-label="播放日期"
                value={day}
                onChange={(event) => setDay(event.target.value)}
              >
                <option value="">全部日期</option>
                {[...groups].map(([date, group]) => <option key={date} value={date}>{date} · {group.length} 首</option>)}
                {day && !groups.has(day) && <option value={day}>{day} · 0 首</option>}
              </Select>
              <Select
                controlSize="sm"
                wrapperClassName="w-[7.25rem]"
                className={period ? activeFilterClass : undefined}
                aria-label="播放时段"
                value={period}
                onChange={(event) => setPeriod(event.target.value)}
              >
                <option value="">全部时段</option>
                <option value="0">凌晨 0–6 点</option><option value="1">上午 6–12 点</option>
                <option value="2">下午 12–18 点</option><option value="3">晚上 18–24 点</option>
              </Select>
              {hasFilterFacets && (
                <Button
                  size="sm"
                  variant="ghost"
                  icon={<RotateCcw className="h-3.5 w-3.5" />}
                  className="px-2"
                  aria-label="重置筛选条件"
                  onClick={resetFilters}
                >
                  重置
                </Button>
              )}
            </div>
            <div className="flex shrink-0 flex-wrap items-center gap-1.5">
              <IconButton
                label={`替换队列并播放 ${picked.length} 首`}
                variant="primary"
                size="lg"
                disabled={loading || !picked.length}
                onClick={() => {
                  void usePlayerStore.getState().playQueue(picked, 0).catch((err) => setError(errMsg(err)));
                }}
              >
                <Play className="fill-current" />
              </IconButton>
              <AddAllToQueueButton
                tracks={picked}
                disabled={loading}
                filtered={filtered || selected.size > 0}
                className="h-8 w-8 rounded-lg"
              />
              {more && (
                <>
                  <span className="mx-0.5 h-4 w-px bg-border/80" aria-hidden="true" />
                  <Button
                    size="sm"
                    variant="outline"
                    loading={appending}
                    icon={<History className="h-3.5 w-3.5" />}
                    onClick={() => void loadMore()}
                  >
                    {appending ? "加载中…" : "加载更早记录"}
                  </Button>
                </>
              )}
            </div>
          </div>
        )}
      </PageHeader>
      <div ref={viewport} data-track-viewport className="min-h-0 flex-1 overflow-y-auto px-2 pb-6 pt-2">
        {error && (
          <div className="p-6 text-center text-sm text-destructive">
            操作失败：{error} <Button size="sm" onClick={() => void load()}>重新加载</Button>
          </div>
        )}
        {loading ? (
          <RowsSkeleton rows={10} />
        ) : !error && tracks.length === 0 ? (
          <EmptyState title={filtered ? tr("tools.history.noMatch") : tr("tools.history.empty")} />
        ) : (
          <TrackList
            viewport={viewport}
            tracks={tracks}
            showCollect
            showDownload
            onRemove={(t) => void removeOne(t)}
            removeLabel="从播放记录移除"
            selection={{ ids: selected, onToggle: toggleSelect, onChange: setSelected }}
          />
        )}
      </div>
    </div>
  );
}
