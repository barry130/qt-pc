import { useEffect, useMemo, useRef, useState } from "react";
import {
  Search,
} from "lucide-react";

import {
  applyPickedLyric,
  findLyricCandidates,
  peekLyricCandidates,
  type CrossSourceHit,
  type LyricCandidate,
} from "@/lib/localOnline";
import { useMusicSourceStore } from "@/stores/musicSource";
import { useSourceLabelFn, useSourceRegistryStore } from "@/stores/sourceRegistry";
import { SourceTag } from "@/components/common/SourceTag";
import { Popover } from "@/components/common/Popover";
import { cn, errMsg } from "@/lib/utils";
import type { Lyric, SourceId, Track } from "@/types";
import { isComposingEnter } from "@/lib/keyboard";
import { formatTime, mergeRomanization, mergeTranslation, parseLrc, parseWordByWordLrc, type LyricLine } from "@/lib/lrc";
import { Button } from "@/components/ui/button";
import { Input, Select } from "@/components/ui/form";
import { Spinner } from "@/components/ui/spinner";

/**
 * 播放页「搜索歌词」入口（2026-10-07，用户 m09160：方案同换源一样）。
 *
 * 形态照搬换源按钮（PlayerBar 的 SourceSwitchButton）：点开向上/向下弹一个
 * 自绘 popover，点外面 / Esc 收起，结果带进程内缓存 + 「重新搜索」，点选就地生效。
 * 之前的 LyricSearchDialog 是全屏模态且只在「暂无歌词」空态里才有入口 —— 源站
 * 把词挂在 live / 翻唱 / 专辑版上时，自动链路拿到的空词没法从播放页纠错，
 * 而词不对版（有词但错版本）时压根没有入口。现在入口常驻偏移旁边，两种都能修。
 *
 * 复用既有链路，不新增后端能力：搜索 = sourceApi.searchMusic、取词 =
 * sourceApi.getLyric（都串在 localOnline.searchLyricCandidates 里），
 * 落库 = cmd_save_lyric（applyPickedLyric），不碰 lyric_settings.lyric_path。
 */
export function LyricSearchButton(props: {
  track: Track | null;
  currentLines?: LyricLine[];
  /** 当前跨源兜底命中（换源在播时，选词结果要写进这条线路对应的缓存键） */
  cross: CrossSourceHit | null;
  /** 受控开关：播放页还有一个空态入口（「暂无歌词」里的大按钮）共用这一个弹层 */
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** 用户选定后回调：调用方直接用这份歌词渲染（不必再走一次取词） */
  onPicked: (lyric: Lyric) => void;
}): React.JSX.Element {
  const { track, cross, open, onOpenChange, onPicked } = props;

  return (
    <Popover
      open={open}
      onOpenChange={onOpenChange}
      trigger={(t) => (
        <Button
          variant="ghost"
          data-testid="lyric-search-toggle"
          aria-label="搜索歌词"
          aria-expanded={t.open}
          title="搜索歌词（自动取词拿错版本/没有词时手动挑一份）"
          disabled={track === null}
          onClick={t.toggle}
          className={cn(
            "px-2 text-foreground/80",
            t.open && "bg-accent text-foreground",
          )}
        >
          <Search className="h-3.5 w-3.5" />
          搜索歌词
        </Button>
      )}
    >
      {() =>
        track !== null ? (
          <div
            data-testid="lyric-search-panel"
            className="absolute right-0 z-20 mt-1 w-[380px] max-w-[80vw] rounded-xl border border-border bg-popover/95 backdrop-blur-xl p-3 text-popover-foreground shadow-raised"
          >
            <LyricSearchPanel
              key={`${track.platform}:${track.id}`}
              currentLines={props.currentLines}
              track={track}
              cross={cross}
              onPicked={(lyric) => {
                onOpenChange(false);
                onPicked(lyric);
              }}
            />
          </div>
        ) : null
      }
    </Popover>
  );
}

/** 弹层内容：关键字 + 音源 + 候选列表（挂载即搜，命中缓存不进 loading） */
function LyricSearchPanel(props: {
  track: Track;
  currentLines?: LyricLine[];
  cross: CrossSourceHit | null;
  onPicked: (lyric: Lyric) => void;
}): React.JSX.Element {
  const { track, cross, onPicked } = props;
  const registrySources = useSourceRegistryStore((s) => s.sources);
  const ensureRegistry = useSourceRegistryStore((s) => s.ensure);
  const activeSourceId = useMusicSourceStore((s) => s.activeSourceId);
  const sourceLabel = useSourceLabelFn();

  /** 在线源 id 清单：本地源不在候选里（"local" 没有搜索面） */
  const sourceIds = useMemo(
    () => registrySources.map((s) => s.id).filter((id) => id !== "local"),
    [registrySources],
  );

  // 默认音源：曲目自己的源；本地曲目没有平台 id，退回当前激活源。曲目的源可能
  // 已下线（旧缓存曲目），那就退回清单里的第一个，避免一上来就搜一个不存在的源。
  const defaultSource = useMemo<SourceId>(() => {
    const want = track.platform === "local" ? activeSourceId : track.platform;
    if (sourceIds.includes(want)) return want;
    return sourceIds[0] ?? want;
  }, [track.platform, activeSourceId, sourceIds]);

  const defaultKeyword = useMemo(
    () => `${track.title} ${track.singer}`.trim(),
    [track.title, track.singer],
  );

  // effect 只认稳定 key：track 对象每次播放心跳都会换成字段全等的新对象，
  // 按对象引用依赖会无限重搜（换源面板踩过同一个坑）。
  const trackKey = `${track.platform}:${track.id}`;

  const [keyword, setKeyword] = useState(defaultKeyword);
  const [source, setSource] = useState<SourceId>(defaultSource);
  const [items, setItems] = useState<LyricCandidate[]>([]);
  const [loading, setLoading] = useState(true);
  const [picking, setPicking] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** 搜索触发计数：点「搜索」/「重新搜索」时 +1（effect 依赖里参与触发） */
  const [attempt, setAttempt] = useState(0);
  const forceRefresh = useRef(false);
  const [compare, setCompare] = useState<LyricCandidate | null>(null);
  const [reference, setReference] = useState<LyricCandidate | null>(null);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  // 搜索入参读最新值（换歌/改关键字后直接用新的），但**不进 effect 依赖**
  const latest = useRef({ track, cross });
  latest.current = { track, cross };
  const keywordRef = useRef(keyword);
  keywordRef.current = keyword;

  useEffect(() => {
    void ensureRegistry();
  }, [ensureRegistry]);

  useEffect(() => {
    let disposed = false;
    setError(null);
    const force = forceRefresh.current;
    forceRefresh.current = false;
    const cached = force ? null : peekLyricCandidates(source, keywordRef.current);
    if (cached !== null) {
      setItems(cached);
      setLoading(false);
      return;
    }
    setLoading(true);
    findLyricCandidates(source, keywordRef.current, undefined, force)
      .then((res) => {
        if (disposed) return;
        setItems(res);
      })
      .catch((err: unknown) => {
        if (disposed) return;
        setItems([]);
        setError(errMsg(err));
      })
      .finally(() => {
        if (!disposed) setLoading(false);
      });
    return () => {
      disposed = true;
    };
    // keyword 故意不进依赖：边打字边搜会把源站打成筛子，只在点搜索/换源时重搜
  }, [trackKey, source, attempt]);

  const submit = (): void => {
    if (loading) return;
    setAttempt((n) => n + 1);
  };

  /** 忽略缓存重搜（「重新搜索」）：force 会覆盖缓存条目 */
  const refresh = (): void => {
    forceRefresh.current = true;
    submit();
  };

  const pick = async (candidate: LyricCandidate): Promise<void> => {
    const key = `${candidate.source}:${candidate.track.id}`;
    if (picking !== null) return;
    setPicking(key);
    setError(null);
    try {
      // 刷播放页缓存 + 落库都在这里（见 localOnline.applyPickedLyric 的注释：
      // 不刷缓存的话用户选完再进播放页命中的还是「暂无歌词」那条旧 Promise）
      await applyPickedLyric(latest.current.track, latest.current.cross, candidate);
      if (mounted.current) onPicked(candidate.lyric);
    } catch (err) {
      setError(errMsg(err));
    } finally {
      setPicking(null);
    }
  };

  if (compare) return (
    <div className="flex max-h-[58vh] flex-col gap-2">
      <div className="flex items-center justify-between gap-2">
        <Button size="xs" variant="ghost" onClick={() => setCompare(null)}>返回候选</Button>
        <Button size="xs" variant="primary" disabled={picking !== null} onClick={() => void pick(compare)}>应用右侧歌词</Button>
      </div>
      <div className="grid grid-cols-2 gap-3 text-xs font-medium">
        <div className="break-words">{reference ? `${reference.track.title} · ${reference.track.singer}` : "当前歌词"}</div>
        <div className="break-words">{compare.track.title} · {compare.track.singer}</div>
      </div>
      {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
      <div className="grid min-h-0 grid-cols-2 divide-x divide-border overflow-y-auto border-t border-border">
        <ComparisonColumn candidate={reference} lines={props.currentLines} />
        <ComparisonColumn candidate={compare} />
      </div>
    </div>
  );

  return (
    <div>
      <div className="mb-2 flex items-center gap-1.5 text-2xs text-muted-foreground">
        <Search className="h-3 w-3 shrink-0" />
        <span className="min-w-0 flex-1 truncate">给「{track.title}」找歌词</span>
        {/* 结果有缓存（10 分钟内重开弹层直接复用），这里给一条强制重搜的路 */}
        <Button
          variant="ghost"
          size="xs"
          disabled={loading}
          onClick={refresh}
          title="忽略缓存重新搜索"
        >
          重新搜索
        </Button>
      </div>

      <div className="flex items-center gap-1.5">
        <Input
          type="text"
          value={keyword}
          onChange={(event) => setKeyword(event.currentTarget.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !isComposingEnter(event)) submit();
          }}
          placeholder="歌名 歌手"
          aria-label="歌词搜索关键字"
          data-testid="lyric-search-keyword"
          className="flex-1"
        />
        <Select
          value={source}
          onChange={(event) => setSource(event.currentTarget.value as SourceId)}
          aria-label="歌词搜索音源"
          wrapperClassName="w-32 shrink-0"
        >
          {sourceIds.map((id) => (
            <option key={id} value={id}>
              {sourceLabel(id)}
            </option>
          ))}
        </Select>
        <Button
          variant="outline"
          onClick={submit}
          disabled={loading || keyword.trim().length === 0}
          loading={loading}
          icon={<Search />}
        >
          搜索
        </Button>
      </div>

      {/* 本地曲目的 id 是文件路径，不能拿它去搜；提示一句用户才知道搜的是「歌名 + 歌手」 */}
      <p className="mt-1.5 text-2xs leading-snug text-muted-foreground">
        按「歌名 + 歌手」在其他版本里找词，选中后只用于当前这首
        {track.platform === "local" ? "本地曲目" : "歌"}，不会改动原文件。
      </p>

      {error !== null && (
        <div className="mt-2 rounded-md bg-destructive/10 px-2 py-1.5 text-2xs text-destructive">
          搜索失败：{error}
        </div>
      )}

      {reference && <Button size="xs" variant="ghost" onClick={() => setReference(null)}>取消对比基准 · {reference.track.title}</Button>}
      <div className="mt-2 max-h-72 overflow-y-auto">
        {loading ? (
          <div className="py-4 text-center text-xs text-muted-foreground">正在搜索歌词…</div>
        ) : items.length === 0 ? (
          <div className="py-4 text-center text-xs text-muted-foreground">
            没有找到带歌词的结果，试试去掉括号里的版本说明，或换个音源
          </div>
        ) : (
          <div className="divide-y divide-border/60">
            {items.map((item) => {
              const key = `${item.source}:${item.track.id}`;
              return (
                <div key={key}>
                <button
                  type="button"
                  onClick={() => void pick(item)}
                  disabled={picking !== null}
                  className={cn(
                    "flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left transition-colors",
                    picking !== null ? "opacity-50" : "hover:bg-secondary/60",
                  )}
                >
                  <span className="flex min-w-0 flex-1 flex-col">
                    <span className="flex min-w-0 items-center gap-1.5">
                      <span className="truncate text-xs text-foreground/90">{item.track.title}</span>
                      <SourceTag platform={item.track.platform} size="xs" />
                    </span>
                    <span className="truncate text-2xs text-muted-foreground">
                      {item.track.singer}
                      {item.track.album.length > 0 ? ` · ${item.track.album}` : ""}
                    </span>
                  </span>
                  {/* 逐字 / 罗马音有没有，直接标出来：这是用户挑版本的实际依据之一 */}
                  {((item.lyric.wordByWord ?? "").length > 0 ||
                    (item.lyric.romanization ?? "").length > 0) && (
                    <span className="shrink-0 rounded bg-primary/10 px-1.5 py-0.5 text-3xs text-primary">
                      {(item.lyric.wordByWord ?? "").length > 0 ? "逐字" : ""}
                      {(item.lyric.wordByWord ?? "").length > 0 &&
                      (item.lyric.romanization ?? "").length > 0
                        ? "·"
                        : ""}
                      {(item.lyric.romanization ?? "").length > 0 ? "罗马音" : ""}
                    </span>
                  )}
                  {picking === key && (
                    <Spinner size="sm" className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                  )}
                </button>
                <div className="flex items-center justify-end gap-2">
                  <Button size="xs" variant="ghost" aria-pressed={reference === item} onClick={() => setReference(reference === item ? null : item)}>{reference === item ? "已设为基准" : "设为基准"}</Button>
                  <Button size="xs" variant="outline" disabled={reference === item || (!reference && !props.currentLines?.length)} onClick={() => setCompare(item)}>{reference ? "与基准对比" : "与当前对比"}</Button>
                </div>
                <details className="px-2 pb-2 text-2xs text-muted-foreground">
                  <summary className="cursor-pointer hover:text-foreground">预览歌词{item.lyric.translation ? " · 含翻译" : ""}{item.track.duration > 0 ? ` · ${Math.round(item.track.duration)} 秒` : ""}</summary>
                  <p className="mt-1 whitespace-pre-line">{item.lyric.lrc.replace(/\[[^\]]*\]/g, "").split(/\r?\n/).filter((line) => line.trim()).slice(0, 6).join("\n") || "仅有逐字歌词"}</p>
                </details>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}

function ComparisonColumn({ candidate, lines }: { candidate: LyricCandidate | null; lines?: LyricLine[] }) {
  const rows = useMemo(() => {
    if (!candidate) return lines ?? [];
    const lyric = candidate.lyric;
    const words = parseWordByWordLrc(lyric.wordByWord ?? "");
    const base = words.length ? words : parseLrc(lyric.lrc);
    return mergeRomanization(mergeTranslation(base, lyric.translation ?? ""), lyric.romanization ?? "");
  }, [candidate, lines]);
  return <div className="min-w-0 break-words px-2 text-xs">
    {rows.length ? rows.map((line, index) => <div key={`${line.timeMs}-${index}`} className="py-1.5">
      <span className="block text-2xs tabular-nums text-muted-foreground">{formatTime(line.timeMs)}.{String(line.timeMs % 1000).padStart(3, "0")}</span>
      {line.text}
      {line.translation && <p className="text-2xs text-muted-foreground">{line.translation}</p>}
      {line.romanization && <p className="text-2xs text-muted-foreground">{line.romanization}</p>}
    </div>) : <p className="whitespace-pre-line py-2">{candidate?.lyric.lrc || "暂无歌词"}</p>}
  </div>;
}
