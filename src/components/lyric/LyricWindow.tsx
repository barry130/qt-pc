import { useCallback, useEffect, useRef, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { LogicalSize } from "@tauri-apps/api/dpi";
import {
  Lock,
  LockOpen,
  Minus,
  Pause,
  Play,
  Plus,
  Settings,
  SkipBack,
  SkipForward,
  X,
} from "lucide-react";
import type { DesktopLyricState, Lyric, Track } from "@/types";
import { MarqueeLine } from "./MarqueeLine";
import { LyricOffsetControl } from "./LyricOffsetControl";
import { useLyricOffset } from "@/hooks/useLyricOffset";
import {
  getDesktopLyricState,
  broadcastPause,
  broadcastResume,
  getPlaybackState,
  getQueue,
  hideDesktopLyric,
  next,
  onLyricManuallyPicked,
  openLyricSettings,
  pause,
  previous,
  resume,
  onLyricWindowChanged,
  onPlaybackStateChanged,
  onPositionChanged,
  onQueueChanged,
  setDesktopLyricBounds,
  setDesktopLyricLocked,
  setDesktopLyricStyle,
} from "@/services/ipc";
import { emit, listen } from "@tauri-apps/api/event";
import {
  karaokeFillRatio,
  mergeRomanization,
  mergeTranslation,
  parseLrc,
  parseWordByWordLrc,
  type LyricLine,
} from "@/lib/lrc";
import { crossSourceHitFromLine, dropCachedLyric, getPlaybackLyric, playbackLyricKey } from "@/lib/localOnline";
import { PLAYBACK_LYRIC_UPDATE, requestPlaybackLyric, type PlaybackLyricSnapshot } from "@/lib/playback-lyric-sync";
import { requestPlayUrlLine } from "@/lib/play-url-broadcast";
import { log } from "@/lib/logger";
import { useSourceRegistryStore } from "@/stores/sourceRegistry";
import type { PlayUrlLine } from "@/source-engine/client";
import { desktopActiveIndex, desktopSubtitleLines, PODCAST_SUBTITLE_UPDATE, requestPodcastSubtitles, type DesktopSubtitleLine, type PodcastSubtitleSnapshot } from "@/lib/podcast-subtitle-sync";
import { BROADCAST_CAPTION_REQUEST, BROADCAST_CAPTION_UPDATE, type BroadcastCaptionSnapshot } from "@/lib/broadcast-caption-sync";

/**
 * 桌面歌词窗口视图（DESIGN §10.2 R4）：
 * - Rust 引擎是唯一状态源：本窗口直接订阅 position-changed（250ms），
 *   以本地单调时钟为基准自行插值，不依赖主窗口转发；
 * - 整篇歌词在曲目变化时一次性拉取，逐帧只做二分查找当前行；
 * - 鼠标悬停（或右键固定）时在歌词正上方展示一行图标工具条
 *   （播放控制 / 字号 / 锁定 / 设置 / 关闭），平时不显示任何按钮，
 *   样式与网易云音乐桌面歌词一致；行数 / 配色 / 对齐 / 宽度 / 置顶 / 复位
 *   等低频设置收进「歌词设置」，工具条保持精简；
 * - 拖动 / 滚轮字号 / 双击换行数，落盘由 Rust 命令完成。
 */

interface InterpBase {
  positionMs: number;
  /** performance.now() 基准 */
  receivedAt: number;
}

const DEFAULT_STATE: DesktopLyricState = {
  visible: true,
  locked: false,
  x: 120,
  y: 940,
  width: 520,
  height: 180,
  alwaysOnTop: true,
  fontFamily: "",
  fontSize: 24,
  fontWeight: 700,
  letterSpacing: 0,
  lineGap: 1.35,
  gradient: ["#5b8cff", "#b18cff"],
  inactiveColor: "rgba(255,255,255,0.65)",
  opacity: 0.9,
  stroke: false,
  strokeWidth: 1,
  shadow: true,
  backgroundMode: "none",
  backgroundColor: "#000000",
  backgroundOpacity: 0,
  borderRadius: 12,
  align: "center",
  lineMode: "two-lines",
};

const LINE_MODES: DesktopLyricState["lineMode"][] = [
  "single",
  "two-lines",
  "three-lines",
];

const FONT_STACK = '"Microsoft YaHei", "PingFang SC", "Noto Sans SC", sans-serif';

function songLyricLines(lyric: Lyric): LyricLine[] {
  const wbw = lyric.wordByWord ?? "";
  const base = wbw.length > 0 ? parseWordByWordLrc(wbw) : parseLrc(lyric.lrc);
  return mergeRomanization(mergeTranslation(base, lyric.translation), lyric.romanization ?? "");
}

export function LyricWindow(): React.JSX.Element {
  const [ui, setUi] = useState<DesktopLyricState>(DEFAULT_STATE);
  const [lines, setLines] = useState<LyricLine[]>([]);
  const [hasTrack, setHasTrack] = useState(false);
  const [paused, setPaused] = useState(false);
  const [activeIdx, setActiveIdx] = useState(-1);
  // 逐字行的整行卡拉 OK 填充比例（0~1）：非逐字行恒 1（整行渐变高亮，老行为）
  const [fillRatio, setFillRatio] = useState(1);
  // 当前曲目的 React 状态：只为驱动歌词偏移的重读（useLyricOffset 依赖它）。
  // 其余逻辑仍走 currentTrackRef（回调里读最新值，不受渲染时序影响）。
  const [currentTrack, setCurrentTrack] = useState<Track | null>(null);
  const [podcastMessage, setPodcastMessage] = useState("正在等待播客字幕…");
  const [songMessage, setSongMessage] = useState("正在加载歌词…");
  const [broadcastActive, setBroadcastActive] = useState(false);
  const [broadcastCaption, setBroadcastCaption] = useState("正在等待广播字幕…");
  const [broadcastStationName, setBroadcastStationName] = useState("");
  const [broadcastState, setBroadcastState] = useState("idle");
  const displayPaused = broadcastActive ? broadcastState !== "playing" : paused;
  const podcastRevision = useRef(-1);
  // 工具条：悬停即现；右键可固定（再次右键收起）
  const [hovered, setHovered] = useState(false);
  const [pinned, setPinned] = useState(false);

  const baseRef = useRef<InterpBase>({ positionMs: 0, receivedAt: 0 });
  const playingRef = useRef(false);
  const linesRef = useRef<DesktopSubtitleLine[]>([]);
  const activeIdxRef = useRef(-1);
  // rAF 里比较填充比例用 ref，避免每帧读 state
  const fillRatioRef = useRef(1);
  // rAF 里读偏移用 ref：偏移在另一个组件里改，闭包捕获的旧值会让歌词一直不同步
  const offsetRef = useRef(0);
  const rafRef = useRef(0);
  const lyricAreaRef = useRef<HTMLDivElement | null>(null);

  // 桌面歌词窗口与主窗口是两个独立 WebView（各持一份 store），所以偏移也要自己
  // 去库里读一遍，不能复用主窗口的内存值。
  const lyricOffset = useLyricOffset(currentTrack);
  offsetRef.current = currentTrack?.platform === "podcast" ? 0 : lyricOffset.offsetMs;

  // 工具条：悬停即现；右键可固定（再次右键收起）；锁定时整体隐藏（防误触，
  // 解锁走托盘勾选 / 设置页 / Ctrl+Alt+K）
  const toolbarVisible = (hovered || pinned) && !ui.locked;

  // 桌面歌词是透明窗口：html/body 只要带着背景色，窗口就会显示成一块纯白板。
  // 这里在本视图挂载期间清掉，卸载时还原（主窗口同进程共用 document）。
  useEffect(() => {
    const html = document.documentElement;
    const body = document.body;
    const prevHtml = html.style.background;
    const prevBody = body.style.background;
    html.style.background = "transparent";
    body.style.background = "transparent";
    return () => {
      html.style.background = prevHtml;
      body.style.background = prevBody;
    };
  }, []);

  const trackKey = (t: Track | null | undefined): string =>
    t ? `${t.platform}:${t.id}` : "";
  const loadedTrackKey = useRef("");
  /** 各曲目最近一次取链的命中线路（取链桥广播原始 line 对象；本窗口没有宿主侧线路记忆） */
  const crossLineByTrack = useRef(new Map<string, PlayUrlLine | null>());
  const currentTrackRef = useRef<Track | null>(null);
  const lyricSeq = useRef(0);
  const sharedLyricRef = useRef<PlaybackLyricSnapshot | null>(null);
  const lyricRetry = useRef({ key: "", attempts: 0, failed: false, retryAt: 0 });
  const lyricRetryTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clearLyricRetryTimer = useCallback((): void => {
    if (lyricRetryTimer.current !== null) clearTimeout(lyricRetryTimer.current);
    lyricRetryTimer.current = null;
  }, []);

  /**
   * 整篇歌词的唯一写入口（换歌 / 换词 / 取词失败）。
   *
   * `lines` 与 `activeIdx` 是两个独立 state，而后者只在 rAF 里被重算：整篇歌词一换
   * （尤其是换成更短的一份、或直接变空），上一首留下的 `activeIdx` 就越界，这一刻
   * `lines[activeIdx]` 是 `undefined`，要等下一帧才归位。所以在这里就按新歌词把当前行
   * 定准，中间不留「越界的那一帧」。
   *
   * 为什么非管不可（2026-10-12 用户实测）：越界时窗口整块变成「这块内容出错了
   * （桌面歌词）」——`app.lastError` 里抓到的是
   * `[桌面歌词] Cannot read properties of undefined (reading 'words')`。
   */
  const applyLines = useCallback((next: DesktopSubtitleLine[]): void => {
    const base = baseRef.current;
    const position = base.positionMs + (playingRef.current ? performance.now() - base.receivedAt : 0);
    const idx = desktopActiveIndex(next, position - offsetRef.current);
    linesRef.current = next;
    activeIdxRef.current = idx;
    fillRatioRef.current = 1;
    setLines(next);
    setActiveIdx(idx);
    setFillRatio(1);
  }, []);

  // 曲目变化 → 一次性拉整篇歌词（含换源兜底：按目标源取词）
  const loadLyricFor = useCallback(async function load(track: Track | null): Promise<void> {
    clearLyricRetryTimer();
    currentTrackRef.current = track;
    setCurrentTrack(track);
    const seq = ++lyricSeq.current;
    // registry ensure 尚未完成时也先标记已开始，避免连续心跳重复排队重试。
    lyricRetry.current.failed = false;
    const key = trackKey(track);
    if (!track || key.length === 0) {
      setHasTrack(false);
      applyLines([]);
      return;
    }
    setHasTrack(true);
    setSongMessage("正在加载歌词…");
    if (track.platform === "podcast") {
      podcastRevision.current = -1;
      setPodcastMessage("正在等待播客字幕…");
      offsetRef.current = 0;
      applyLines([]);
      requestPodcastSubtitles();
      return;
    }
    // 桌面歌词是独立 WebView：注册表可能还没就绪（音源包加载慢，或入口那次
    // ensure() 失败过）。此时 crossSourceHitFromLine 里的 registryHasSource()
    // 会把合法的跨源命中当成「目标源已下线」丢掉 → 只能按原平台取词、时间轴
    // 偏掉（C08）。ensure 幂等，就绪后立即 resolve；失败也只退回原平台取词。
    await useSourceRegistryStore.getState().ensure().catch(() => {});
    if (seq !== lyricSeq.current) return;
    const cross = crossSourceHitFromLine(crossLineByTrack.current.get(key) ?? null, track.platform);
    const lyricKey = playbackLyricKey(track, cross);
    if (lyricRetry.current.key !== lyricKey) lyricRetry.current = { key: lyricKey, attempts: 0, failed: false, retryAt: 0 };
    const retry = lyricRetry.current;
    retry.failed = false;
    retry.attempts += 1;
    const shared = sharedLyricRef.current;
    requestPlaybackLyric();
    if (shared?.lyricKey === lyricKey) {
      const next = songLyricLines(shared.lyric);
      setSongMessage(next.length ? "… 间奏 …" : "暂无歌词");
      applyLines(next);
      return;
    }
    try {
      const lyric = await getPlaybackLyric(track, cross);
      // 过期取词不应用（换源后旧源的慢响应不得回填，最后应用的必须是对应源的）
      if (seq !== lyricSeq.current) return;
      // 有逐字就按逐字行渲染（自带时间轴），没有就解析普通 LRC——与播放页同口径。
      // 逐字在这里用于主行的整行卡拉 OK 填充（rAF 里按词时间轴推进渐变分界，
      // 不逐词拆 span：桌面歌词字小、带描边/阴影/跑马灯，按词渲染得不偿失）。
      const next = songLyricLines(lyric);
      setSongMessage(next.length ? "… 间奏 …" : "暂无歌词");
      applyLines(next);
    } catch (error: unknown) {
      if (seq !== lyricSeq.current) return;
      log.warn("[桌面歌词] 取词失败，进入重试", error);
      retry.failed = true;
      retry.retryAt = Date.now() + 5_000;
      setSongMessage("歌词加载失败，等待恢复…");
      applyLines([]);
      // 暂停后没有进度心跳也要恢复；切歌/换词/卸载会清掉此任务。
      if (retry.attempts < 3) {
        lyricRetryTimer.current = setTimeout(() => {
          lyricRetryTimer.current = null;
          if (seq !== lyricSeq.current || !retry.failed) return;
          void load(track);
        }, 5_000);
      }
    }
  }, [applyLines, clearLyricRetryTimer]);

  // The subtitle task and this window live in separate WebViews. A snapshot is
  // sent after every saved segment/translation and requested again on opening.
  useEffect(() => {
    let disposed = false;
    let off: (() => void) | undefined;
    void listen<PodcastSubtitleSnapshot>(PODCAST_SUBTITLE_UPDATE, ({ payload }) => {
      const track = currentTrackRef.current;
      if (disposed || track?.platform !== "podcast" || track.id !== payload.episodeId) return;
      const document = payload.document;
      if ((document?.revision ?? -1) < podcastRevision.current) return;
      podcastRevision.current = document?.revision ?? -1;
      setPodcastMessage(document?.cues.length && !document.timed ? "本集文字稿无时间轴，请在播放页阅读" : "正在等待当前播客字幕…");
      applyLines(desktopSubtitleLines(document));
    }).then((unlisten) => {
      if (disposed) { unlisten(); return; }
      off = unlisten;
      requestPodcastSubtitles();
    }).catch(() => {});
    return () => { disposed = true; off?.(); };
  }, [applyLines]);

  // 广播使用独立音路，但实时字幕事件与音乐字幕共用同一 Tauri 事件总线。
  // 广播播放时优先展示最新识别文本，停止后清空广播状态并恢复歌曲歌词。
  useEffect(() => {
    let disposed = false;
    let revision = -1;
    let unsubscribe: (() => void) | undefined;
    void listen<BroadcastCaptionSnapshot>(BROADCAST_CAPTION_UPDATE, ({ payload }) => {
      if (disposed || payload.revision <= revision) return;
      revision = payload.revision;
      setBroadcastActive(payload.state !== "idle");
      setBroadcastState(payload.state);
      setBroadcastCaption(payload.text);
      setBroadcastStationName(payload.stationName ?? "");
    }).then(off => {
      if (disposed) { off(); return; }
      unsubscribe = off;
      void emit(BROADCAST_CAPTION_REQUEST).catch(() => {});
    }).catch(() => {});
    return () => { disposed = true; unsubscribe?.(); };
  }, []);

  // 先监听、后读快照；实时事件优先于迟到的初始化响应。
  useEffect(() => {
    let disposed = false;
    let stateEventApplied = false;
    let positionEventApplied = false;
    let uiEventApplied = false;
    let authoritativeTrack = false;
    const unlisteners: Array<() => void> = [];
    const subscribe = async (pending: Promise<() => void>): Promise<void> => {
      const off = await pending;
      if (disposed) off(); else unlisteners.push(off);
    };
    const retryCurrentTrack = (track: Track | null): void => {
      if (trackKey(track) !== loadedTrackKey.current) return;
      const retry = lyricRetry.current;
      if (retry.failed && retry.attempts < 3 && Date.now() >= retry.retryAt) void loadLyricFor(track);
    };
    const selectTrack = (track: Track | null): void => {
      const key = trackKey(track);
      if (key === loadedTrackKey.current) {
        retryCurrentTrack(track);
        return;
      }
      loadedTrackKey.current = key;
      // 不把上一首的内容留到新请求结束。
      applyLines([]);
      void loadLyricFor(track);
    };
    const applySnapshot = (payload: Awaited<ReturnType<typeof getPlaybackState>>, updatePosition = true): void => {
      playingRef.current = payload.status === "playing";
      setPaused(payload.status !== "playing");
      if (updatePosition) baseRef.current = { positionMs: payload.positionMs, receivedAt: performance.now() };
      if (payload.track !== undefined) {
        authoritativeTrack = true;
        selectTrack(payload.track);
      }
    };
    void (async () => {
      await Promise.all([
        subscribe(onQueueChanged((payload) => {
          // 队列可先于/晚于在播曲目变化；拿到播放快照后不再用它猜正文。
          if (disposed || authoritativeTrack) return;
          selectTrack(payload.index !== null ? (payload.tracks[payload.index] ?? null) : null);
        })),
        subscribe(onPositionChanged((payload) => {
          if (disposed) return;
          positionEventApplied = true;
          baseRef.current = { positionMs: payload.positionMs, receivedAt: performance.now() };
          // 周期心跳是 position-changed；播放状态只在切歌/暂停等变化时发布。
          retryCurrentTrack(currentTrackRef.current);
        })),
        subscribe(onPlaybackStateChanged((payload) => {
          if (disposed) return;
          stateEventApplied = true;
          applySnapshot(payload);
        })),
        subscribe(onLyricWindowChanged((payload) => {
          if (disposed) return;
          uiEventApplied = true;
          setUi(payload);
        })),
        subscribe(listen<{ platform: string; id: string; line: PlayUrlLine | null }>("play-url-line", ({ payload }) => {
          if (disposed) return;
          const key = `${payload.platform}:${payload.id}`;
          crossLineByTrack.current.set(key, payload.line);
          if (key === loadedTrackKey.current && currentTrackRef.current?.platform !== "podcast") {
            void loadLyricFor(currentTrackRef.current);
          }
        })),
        subscribe(listen<PlaybackLyricSnapshot>(PLAYBACK_LYRIC_UPDATE, ({ payload }) => {
          const track = currentTrackRef.current;
          if (disposed || !track || track.platform === "podcast" || payload.trackId !== trackKey(track)) return;
          const cross = crossSourceHitFromLine(crossLineByTrack.current.get(trackKey(track)) ?? null, track.platform);
          if (payload.lyricKey !== playbackLyricKey(track, cross)) return;
          // 主窗口正文是最终版本：废弃桌面 WebView 里同键的旧在途任务，
          // 防止旧自动词稍后完成时重新落库覆盖主窗口刚选的版本。
          dropCachedLyric(track, cross);
          sharedLyricRef.current = payload;
          lyricSeq.current += 1;
          clearLyricRetryTimer();
          lyricRetry.current.failed = false;
          const next = songLyricLines(payload.lyric);
          setSongMessage(next.length ? "… 间奏 …" : "暂无歌词");
          applyLines(next);
        })),
        subscribe(onLyricManuallyPicked((payload) => {
          const track = currentTrackRef.current;
          if (disposed || track === null || payload.trackId !== trackKey(track)) return;
          sharedLyricRef.current = null;
          dropCachedLyric(track, crossSourceHitFromLine(crossLineByTrack.current.get(trackKey(track)) ?? null, track.platform));
          void loadLyricFor(track);
        })),
      ]);
      if (disposed) return;
      requestPlayUrlLine();
      await Promise.all([
        getDesktopLyricState().then((state) => { if (!disposed && !uiEventApplied) setUi(state); }).catch(() => {}),
        (async () => {
          try {
            const state = await getPlaybackState();
            if (disposed || stateEventApplied) return;
            applySnapshot(state, !positionEventApplied);
            // 旧宿主/测试快照可能省略 track，只有这一种情况才退回队列。
            if (state.track === undefined) {
              const queue = await getQueue();
              if (!disposed && !stateEventApplied && !authoritativeTrack) {
                selectTrack(queue.index !== null ? (queue.tracks[queue.index] ?? null) : null);
              }
            }
          } catch { /* 实时事件继续兜底 */ }
        })(),
      ]);
    })().catch((error: unknown) => {
      if (!disposed) console.error("桌面歌词事件订阅注册失败", error);
    });
    return () => {
      disposed = true;
      lyricSeq.current += 1;
      loadedTrackKey.current = "";
      clearLyricRetryTimer();
      for (const off of unlisteners) off();
    };
  }, [applyLines, clearLyricRetryTimer, loadLyricFor]);

  // —— rAF 插值：仅可见时运行（R4） ——
  useEffect(() => {
    /**
     * 资源优化（2026-10-30）：歌词时间轴的分辨率是 100ms 级，60fps 重算
     * 纯属空转；暂停且没有 seek 时更没有新信息。两道闸：
     * 30fps 上限 + 「暂停且锚点没换」直接跳过（baseRef 每次 tick / seek
     * 都会换成新对象，比对象身份就够，不用额外 dirty 标记）。
     */
    let lastAt = 0;
    let lastBase: unknown = null;
    const tick = (at: number): void => {
      rafRef.current = requestAnimationFrame(tick);
      if (at - lastAt < 33) return;
      lastAt = at;
      if (!playingRef.current && baseRef.current === lastBase) return;
      lastBase = baseRef.current;
      const ls = linesRef.current;
      if (ls.length > 0) {
        const { positionMs, receivedAt } = baseRef.current;
        const now =
          positionMs + (playingRef.current ? performance.now() - receivedAt : 0);
        const pos = now - offsetRef.current;
        const idx = desktopActiveIndex(ls, pos);
        if (idx !== activeIdxRef.current) {
          activeIdxRef.current = idx;
          setActiveIdx(idx);
        }
        // 逐字行：主行按已唱比例整行填充。0.4% 量子化——比一个字还窄，
        // 观感连续，又能少触发几次 React 渲染。
        const line = idx >= 0 ? ls[idx] : null;
        const nextFill =
          line !== null && line.words !== undefined && line.words.length > 0
            ? Math.round(karaokeFillRatio(line, pos - line.timeMs) * 250) / 250
            : 1;
        if (nextFill !== fillRatioRef.current) {
          fillRatioRef.current = nextFill;
          setFillRatio(nextFill);
        }
      }
    };
    rafRef.current = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafRef.current);
  }, []);

  // —— 内容自适应：窗口高度跟随歌词实际内容（大字号 / 三行时自动加高，
  // 内容变少时自动缩回），蒙版模式下收紧上下留白；工具条仍保留独立占位，
  // 上限跟随 Rust 侧 set_bounds 的 600 夹紧。变化超过阈值才动手，避免抖动。
  useEffect(() => {
    const el = lyricAreaRef.current;
    const inner = el?.firstElementChild as HTMLElement | null;
    if (!el || !inner) return;
    const fit = (): void => {
      // 工具条始终位于蒙版之外，保留独立的 44px 透明区域。
      // 歌词区域高度直接跟随实际排版高度，因此字号、行间距、行数变化后都会自动伸缩。
      const toolbarSpace = 44;
      const lyricVerticalPadding = ui.backgroundMode === "mask" ? 8 : 16;
      const needed = Math.ceil(toolbarSpace + inner.offsetHeight + lyricVerticalPadding);
      void (async () => {
        try {
          const win = getCurrentWindow();
          const cur = (await win.innerSize()).toLogical(await win.scaleFactor());
          if (Math.abs(cur.height - needed) <= 4) return;
          await win.setSize(new LogicalSize(cur.width, Math.min(600, needed)));
          // 立即落盘，别等下次拖动
          const pos = await win.outerPosition();
          const size = await win.outerSize();
          await setDesktopLyricBounds(pos.x, pos.y, size.width, size.height);
        } catch {
          /* 忽略：下一轮 ResizeObserver / 交互会再试 */
        }
      })();
    };
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(inner);
    return () => ro.disconnect();
  }, [ui, activeIdx, lines, hasTrack, paused, toolbarVisible]);

  // —— 拖动结束 / 移动后写回位置（防抖） ——
  // Windows 在程序性 resize 时也可能发出 moved。等待窗口稳定后再读取最终 bounds，
  // 并串行写回，避免多个异步 moved 回调乱序把瞬时坐标覆盖成持久状态。
  useEffect(() => {
    const win = getCurrentWindow();
    let timer: ReturnType<typeof setTimeout> | null = null;
    let generation = 0;
    let writeQueue = Promise.resolve();
    const promise = win.onMoved(() => {
      const currentGeneration = ++generation;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        writeQueue = writeQueue.then(async () => {
          if (currentGeneration !== generation) return;
          try {
            const pos = await win.outerPosition();
            const size = await win.outerSize();
            if (currentGeneration !== generation) return;
            await setDesktopLyricBounds(pos.x, pos.y, size.width, size.height);
          } catch {
            /* 越界等失败忽略，Rust 侧已有日志 */
          }
        });
      }, 400);
    });
    return () => {
      generation += 1;
      if (timer) clearTimeout(timer);
      // onMoved 注册失败（窗口正在销毁等）不该变成未处理拒绝：位置回写是尽力而为
      void promise.then((off) => off()).catch(() => {});
    };
  }, []);

  const patchStyle = useCallback(
    async (patch: Parameters<typeof setDesktopLyricStyle>[0]): Promise<void> => {
      try {
        const s = await setDesktopLyricStyle(patch);
        setUi(s);
      } catch {
        /* 忽略 */
      }
    },
    [],
  );

  const onWheel = useCallback(
    (e: React.WheelEvent) => {
      const delta = e.deltaY < 0 ? 2 : -2;
      void patchStyle({ fontSize: ui.fontSize + delta });
    },
    [patchStyle, ui.fontSize],
  );

  // 左键按下：双击切行数，否则开始拖动（锁定时禁止拖动）；工具条内部已 stopPropagation
  const onPointerDown = useCallback(
    (e: React.PointerEvent) => {
      if (e.button !== 0) return;
      e.stopPropagation();
      if (e.detail >= 2) {
        const i = LINE_MODES.indexOf(ui.lineMode);
        void patchStyle({ lineMode: LINE_MODES[(i + 1) % LINE_MODES.length] });
      } else if (!ui.locked) {
        // 拖动失败（少数平台/时机）只影响本次拖动，别弹全局浮层
        void getCurrentWindow()
          .startDragging()
          .catch(() => {});
      }
    },
    [patchStyle, ui.lineMode, ui.locked],
  );

  // 右键：固定 / 收起工具条（等价于网易云在歌词上的右键唤出）
  const onContextMenu = useCallback((e: React.MouseEvent) => {
    e.preventDefault();
    setPinned((p) => !p);
  }, []);

  const togglePlay = useCallback((): void => {
    if (broadcastActive) {
      if (broadcastState === "playing") void broadcastPause().catch(() => {});
      else if (broadcastState === "paused") void broadcastResume().catch(() => {});
      return;
    }
    void (paused ? resume() : pause()).catch(() => {});
  }, [paused, broadcastActive, broadcastState]);

  const bumpFont = useCallback(
    (delta: number): void => {
      void patchStyle({ fontSize: Math.max(12, Math.min(96, ui.fontSize + delta)) });
    },
    [patchStyle, ui.fontSize],
  );

  // 越界一律当「没有当前行」：`lines` 刚换成更短的一份时，`activeIdx` 可能还是上一首
  // 的行号（`applyLines` 已经尽量不留这一帧，这里再兜一层，别再让判空漏掉 undefined ——
  // 原先写的是 `current !== null`，`undefined` 能过，紧接着的 `current.words` 就抛
  // TypeError，整个窗口被错误边界接管）。
  const safeIdx = activeIdx >= 0 && activeIdx < lines.length ? activeIdx : -1;
  const current = safeIdx >= 0 ? lines[safeIdx] : null;
  const prev = safeIdx > 0 ? lines[safeIdx - 1] : null;
  const nextLine = safeIdx >= 0 && safeIdx + 1 < lines.length ? lines[safeIdx + 1] : null;
  const showSecond = ui.lineMode === "two-lines";
  const showThird = ui.lineMode === "three-lines";
  const mainText = broadcastActive
    ? broadcastCaption
    : hasTrack
      ? (current?.text || (currentTrack?.platform === "podcast" ? podcastMessage : songMessage))
      : "轻听 · 桌面歌词";
  // 第二行：有罗马音（日文歌假名注音）就显示罗马音，否则仍是译文，都没有才退下一句
  const secondText = broadcastActive
    ? broadcastStationName
    : hasTrack
    ? current?.romanization ||
      current?.translation ||
      (showSecond ? nextLine?.text : undefined) ||
      ""
    : "播放音乐时显示逐行歌词";
  const prevText = broadcastActive ? "" : hasTrack ? (prev?.text ?? "") : "";
  const thirdText = broadcastActive ? "" : hasTrack ? (nextLine?.text ?? "") : "";

  const alignItems =
    ui.align === "left" ? "flex-start" : ui.align === "right" ? "flex-end" : "center";
  const textAlign = ui.align;

  // 文字基础样式：字体 / 字号 / 字间距 / 行间距 / 描边 / 阴影（桌面歌词防背景盖字的刚需）
  const baseText: React.CSSProperties = {
    fontFamily: ui.fontFamily ? `"${ui.fontFamily}", ${FONT_STACK}` : FONT_STACK,
    fontWeight: ui.fontWeight,
    letterSpacing: `${ui.letterSpacing}px`,
    lineHeight: ui.lineGap,
    WebkitTextStroke: ui.stroke
      ? `${ui.strokeWidth}px rgba(0,0,0,0.55)`
      : undefined,
    paintOrder: "stroke",
    filter: ui.shadow ? "drop-shadow(0 1px 3px rgba(0,0,0,0.7))" : undefined,
  };
  // 当前行 = 渐变高亮；非当前行 = 单色。逐字行把渐变压进「已唱」的那段：
  // 分界点随词时间轴推进（fillRatio 来自 rAF），未唱部分走 inactiveColor ——
  // 网易云桌面歌词的卡拉 OK 观感；非逐字行保持整行渐变（老行为不变）。
  const karaokeActive =
    !broadcastActive && hasTrack && current !== null && current.words !== undefined && current.words.length > 0;
  const fillPct = Math.round(fillRatio * 1000) / 10;
  const currentStyle: React.CSSProperties = {
    ...baseText,
    backgroundImage: karaokeActive
      ? `linear-gradient(90deg, ${ui.gradient[0]} 0%, ${ui.gradient[1]} ${fillPct}%, ${ui.inactiveColor} ${fillPct}%, ${ui.inactiveColor} 100%)`
      : `linear-gradient(90deg, ${ui.gradient[0]}, ${ui.gradient[1]})`,
    WebkitBackgroundClip: "text",
    backgroundClip: "text",
    color: "transparent",
  };
  const inactiveStyle: React.CSSProperties = {
    ...baseText,
    color: ui.inactiveColor,
  };

  // 背景只绘制在歌词内容区域，不覆盖工具条预留的透明区域。
  const lyricBackground: React.CSSProperties =
    ui.backgroundMode === "mask"
      ? {
          backgroundColor: `color-mix(in srgb, ${ui.backgroundColor} ${Math.round(ui.backgroundOpacity * 100)}%, transparent)`,
          borderRadius: `${ui.borderRadius}px`,
        }
      : ui.backgroundMode === "solid"
        ? {
            backgroundColor: ui.backgroundColor,
            borderRadius: `${ui.borderRadius}px`,
          }
        : {};

  return (
    <div
      className="relative flex h-screen w-screen select-none flex-col overflow-hidden"
      style={{
        background: "transparent",
        opacity: ui.opacity,
        cursor: toolbarVisible || ui.locked ? "default" : "move",
      }}
      onPointerDown={onPointerDown}
      onPointerEnter={() => setHovered(true)}
      onPointerLeave={() => setHovered(false)}
      onWheel={onWheel}
      onContextMenu={onContextMenu}
      data-testid="lyric-window-root"
    >
      {/* 工具条独立区域（容器之外的一部分）：始终占位一条，悬停 / 右键固定时
          在这里展示，歌词永远在下方剩余空间内居中，绝不与文字重叠；
          工具条固定水平居中，不随歌词对齐变位（对齐只作用于下方歌词行） */}
      <div
        className="z-20 flex h-11 w-full shrink-0 items-start px-2 pt-1"
        style={{ justifyContent: "center" }}
        onPointerDown={(e) => e.stopPropagation()}
        onContextMenu={(e) => e.stopPropagation()}
        onWheel={(e) => e.stopPropagation()}
      >
        {toolbarVisible && (
          <div className="relative">
          <div className="flex items-center gap-0.5 rounded-full bg-black/75 px-2 py-1 shadow-raised">
            <ToolButton
              title={displayPaused ? "播放" : "暂停"}
              onClick={togglePlay}
              testid="lyric-toolbar-play"
            >
              {displayPaused ? <Play size={15} /> : <Pause size={15} />}
            </ToolButton>
            {!broadcastActive ? <><ToolButton title="上一曲" onClick={() => void previous().catch(() => {})}>
              <SkipBack size={15} />
            </ToolButton>
            <ToolButton title="下一曲" onClick={() => void next().catch(() => {})}>
              <SkipForward size={15} />
            </ToolButton></> : null}
            <span className="mx-0.5 h-4 w-px bg-white/20" />
            <ToolButton title="缩小字号" onClick={() => bumpFont(-2)}>
              <span className="flex items-center text-2xs font-semibold leading-none">
                A<Minus size={10} />
              </span>
            </ToolButton>
            <ToolButton title="放大字号" onClick={() => bumpFont(2)}>
              <span className="flex items-center text-2xs font-semibold leading-none">
                A<Plus size={10} />
              </span>
            </ToolButton>
            <span className="mx-0.5 h-4 w-px bg-white/20" />
            <ToolButton
              title={ui.locked ? "解锁歌词" : "锁定歌词（防误拖）"}
              onClick={() =>
                void setDesktopLyricLocked(!ui.locked).then(setUi).catch(() => {})
              }
              testid="lyric-toolbar-lock"
            >
              {ui.locked ? <Lock size={15} /> : <LockOpen size={15} />}
            </ToolButton>
            {!broadcastActive ? <LyricOffsetControl
              offset={lyricOffset}
              compact
              className="pointer-events-auto"
            /> : null}
            <ToolButton title="歌词设置" onClick={() => void openLyricSettings().catch(() => {})}>
              <Settings size={15} />
            </ToolButton>
            <ToolButton title="关闭桌面歌词" onClick={() => void hideDesktopLyric().catch(() => {})}>
              <X size={15} />
            </ToolButton>
          </div>
          </div>
        )}
      </div>

      {/* 歌词区：工具条下方的剩余空间；内层 my-auto 垂直居中（溢出只向下，
          scrollHeight 才能量准），跟随左 / 中 / 右对齐 */}
      <div
        ref={lyricAreaRef}
        className="flex min-h-0 w-full flex-1 flex-col overflow-hidden"
        style={{
          ...lyricBackground,
          padding: ui.backgroundMode === "mask" ? 0 : 4,
        }}
      >
        <div
          className="my-auto flex w-full flex-col gap-1"
          style={{ alignItems }}
        >
        {/* 三行模式：上一句 */}
        {showThird && prevText && (
          <MarqueeLine
            text={prevText}
            textStyle={{ ...inactiveStyle, fontSize: ui.fontSize * 0.6, textAlign }}
            className="px-4"
            testid="lyric-prev-line"
            marquee={false}
          />
        )}

        <MarqueeLine
          text={mainText}
          textStyle={{ ...currentStyle, fontSize: ui.fontSize, textAlign }}
          className="px-4"
          testid="lyric-main-line"
          marquee
          playing={!displayPaused}
        />

        {showSecond && secondText && (
          <MarqueeLine
            text={secondText}
            textStyle={{ ...inactiveStyle, fontSize: ui.fontSize * 0.6, textAlign }}
            className="px-4"
            testid="lyric-second-line"
            marquee={false}
          />
        )}

        {/* 三行模式：下一句 */}
        {showThird && thirdText && (
          <MarqueeLine
            text={thirdText}
            textStyle={{ ...inactiveStyle, fontSize: ui.fontSize * 0.6, textAlign }}
            className="px-4"
            testid="lyric-next-line"
            marquee={false}
          />
        )}

        {displayPaused && (hasTrack || broadcastActive) && (
          <div className="px-4 text-2xs text-white/50" style={{ textAlign }}>
            已暂停
          </div>
        )}
        </div>
      </div>
    </div>
  );
}

/** 工具条图标按钮：黑色胶囊底 + 白色图标，悬停微亮 */
function ToolButton(props: {
  title: string;
  onClick: () => void;
  children: React.ReactNode;
  active?: boolean;
  testid?: string;
}): React.JSX.Element {
  return (
    <button
      type="button"
      title={props.title}
      aria-label={props.title}
      data-testid={props.testid}
      onClick={props.onClick}
      className={`rounded-full p-1.5 text-white/90 transition-colors hover:bg-white/20 ${
        props.active ? "bg-white/20" : ""
      }`}
    >
      {props.children}
    </button>
  );
}
