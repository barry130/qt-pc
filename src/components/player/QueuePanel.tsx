import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  GripVertical,
  ListChecks,
  ListMusic,
  ListX,
  LocateFixed,
  Square,
  SquareCheckBig,
  SquareMinus,
  Trash2,
  X,
} from "lucide-react";
import * as ipc from "@/services/ipc";
import { usePlayerStore } from "@/stores/player";
import { radioOwnsQueue, useRadioStore } from "@/stores/radio";
import { useAppearanceStore } from "@/stores/appearance";
import { qtresCoverUrl, formatTime } from "@/lib/lrc";
import { cn, errMsg } from "@/lib/utils";
import { filterTracks } from "@/lib/track-selection";
import { editQueueWithUndo } from "@/lib/queue-undo";
import { useRowWindow } from "@/hooks/useRowWindow";
import { playOnClick, songRowStyle, useListPreferences, type Density } from "@/stores/listPreferences";
import { SourceTag } from "@/components/common/SourceTag";
import { EqBars } from "@/components/common/EqBars";
import { log } from "@/lib/logger";
import { toastError } from "@/stores/toast";
import { LocalCover } from "@/components/library/LocalCover";
import { IconButton } from "@/components/common/IconButton";
import { PlayNextIcon } from "@/components/common/PlayNextIcon";
import { useT } from "@/lib/i18n";
import type { Track } from "@/types";
import { Button, EmptyState, Input } from "@/components/ui";
import { SaveQueueDialog } from "./SaveQueueDialog";

type QueueSnapshot = {
  queue: Track[];
  keys: string[];
  hasDuplicates: boolean;
};

function trackKey(track: Track): string {
  return JSON.stringify([
    track.platform,
    track.id,
    track.startMs ?? null,
    track.endMs ?? null,
  ]);
}

function snapshotQueue(queue: Track[]): QueueSnapshot {
  const keys = queue.map(trackKey);
  return { queue, keys, hasDuplicates: new Set(keys).size !== keys.length };
}

function matchesQueueKeys(
  snapshot: QueueSnapshot,
  keys: string[],
  queue: Track[],
): boolean {
  return (
    snapshot.keys.length === keys.length &&
    // 重复身份没有队列条目 ID，新快照无法确认条目顺序，保守作废。
    (!snapshot.hasDuplicates || snapshot.queue === queue) &&
    snapshot.keys.every((key, i) => key === keys[i])
  );
}

function matchesQueue(snapshot: QueueSnapshot, queue: Track[]): boolean {
  return matchesQueueKeys(snapshot, queue.map(trackKey), queue);
}

const EMPTY_SELECTION = new Set<number>();
const LOCATE_MAX_FRAMES = 16;
const LOCATE_TOLERANCE_PX = 1;
const LOCATE_MIN_PROGRESS_PX = 0.5;

/**
 * 播放队列面板（DESIGN §5.5 QueueButton / §11.5 队列 2.0）。
 *
 * 挂在 AppShell 主区右侧的布局级面板：高度撑满内容区、宽度固定 320px，
 * 主内容区相应收缩。当前曲高亮，点击行 play_at 跳曲。
 *
 * 队列 2.0 新增：单曲移除、拖动排序、下一首播放、清空后续；
 * 批量管理：多选（含全选）后一次移除，走 queue_remove_indices 单事件重排。
 *
 * 拖动排序走 **pointer 事件自绘**，不用 draggable / dragover / drop（见下方
 * startPointerDrag 的注释）：Tauri 在 Windows 上会把整个窗口的 OLE IDropTarget
 * 换成自己的，页面内的 HTML5 拖放事件被它压掉，表现为「拖了没反应」。
 *
 * 私人 FM 期间（A7，2026-11-02，用户 m18755「私人 FM 时将播放列表禁止打开」）：
 * 面板不给开 —— 入口那头播放条的队列按钮置灰（PlayerBar，与播放页同一套禁用），
 * 这里再兜一句：FM 开始时面板正开着就直接收起来。FM 用的是它自己往下补的那条
 * 队列，没有"用户的播放列表"可言，展示出来只会误导。
 */
export function QueuePanel(): React.JSX.Element | null {
  const tr = useT();
  const queue = usePlayerStore((s) => s.queue);
  const queueIndex = usePlayerStore((s) => s.queueIndex);
  const preparingTrack = usePlayerStore((store) => store.queueOpen ? store.preparingTrack : null);
  const currentTrackId = usePlayerStore((s) => s.state?.trackId ?? null);
  // 当前行要不要让跳动条动起来（暂停时 stops，静止也能区分"这一首"与"别的首"）
  const isPlaying = usePlayerStore((s) => s.state?.status === "playing");
  const currentPlatform = usePlayerStore(
    (s) => s.state?.track?.platform ?? s.state?.sourceId ?? null,
  );
  const playAt = usePlayerStore((s) => s.playAt);
  const open = usePlayerStore((s) => s.queueOpen);
  const setQueueOpen = usePlayerStore((s) => s.setQueueOpen);
  // FM 持有队列期间，这个面板展示的是 FM 的无限队列，不是用户的播放列表。
  const radioActive = useRadioStore(radioOwnsQueue);

  // 私人 FM 期间不给开播放列表（用户 m18755「私人 FM 时将播放列表禁止打开」）：
  // 入口那头由 PlayerBar 的队列按钮置灰，这里兜住"FM 开始时面板正开着"的情况。
  useEffect(() => {
    if (radioActive && open) setQueueOpen(false);
  }, [radioActive, open, setQueueOpen]);

  useEffect(() => {
    if (radioActive) return;
    const toggle = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || event.isComposing || event.repeat || event.altKey || event.shiftKey
        || !(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== "j") return;
      if (document.querySelector('[aria-modal="true"], [role="alertdialog"]')) return;
      event.preventDefault();
      usePlayerStore.getState().toggleQueue();
    };
    window.addEventListener("keydown", toggle);
    return () => window.removeEventListener("keydown", toggle);
  }, [radioActive]);

  // 优先使用有效的引擎下标；镜像尚未同步时以 platform + id 回退，避免跨源同 ID 误命中。
  const activeIndex = useMemo(() => {
    if (queueIndex !== null && Number.isInteger(queueIndex) && queueIndex >= 0 && queueIndex < queue.length) return queueIndex;
    const fallback = queue.findIndex((track) => track.id === currentTrackId && track.platform === currentPlatform);
    return fallback >= 0 ? fallback : null;
  }, [queue, queueIndex, currentTrackId, currentPlatform]);
  const currentRef = useRef<HTMLDivElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const autoLocatedRef = useRef(false);
  const locateRafRef = useRef<number | null>(null);
  const bgImage = useAppearanceStore((s) => (s.preference.uiTheme === "codex" ? "" : s.preference.bgImage));

  // 拖动排序：dragIndex 为被拖的行，overIndex 为当前悬停的行
  const [dragIndex, setDragIndex] = useState<number | null>(null);
  const [overIndex, setOverIndex] = useState<number | null>(null);
  // 本次按下的原始信息（起始行 / 起始 Y / 是否已越过阈值）。用 ref 而非 state：
  // move 事件每帧都来，走 state 会丢帧且闭包里读到的常是旧值。
  const dragRef = useRef<{
    pointerId: number;
    index: number;
    startY: number;
    active: boolean;
    overIndex: number;
    element: HTMLElement;
    snapshot: QueueSnapshot;
  } | null>(null);
  // 刚拖完立即抬手时浏览器仍会补一个 click，用它吃掉（否则拖完会顺手切歌）
  const justDraggedRef = useRef(false);
  const [selecting, setSelecting] = useState(false);
  const [selection, setSelection] = useState<{
    snapshot: QueueSnapshot;
    indices: Set<number>;
  } | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [query, setQuery] = useState("");
  const filtering = !!query.trim();
  const visibleIndices = useMemo(() => {
    if (!open) return [];
    const matches = filtering ? new Set(filterTracks(queue, query)) : null;
    const indices: number[] = [];
    queue.forEach((track, index) => {
      if (!matches || matches.has(track)) indices.push(index);
    });
    return indices;
  }, [queue, query, filtering, open]);
  const windowed = useRowWindow(visibleIndices.length, listRef);
  const density = useListPreferences((prefs) => prefs.density);
  const { centerRow, focusRow } = windowed;
  const [saveSnapshot, setSaveSnapshot] = useState<Track[] | null>(null);
  useEffect(() => { if (!open || radioActive) setSaveSnapshot(null); }, [open, radioActive]);

  // 行组件 memo 的配套：queueKeys 只在队列变化时重算一次，行 key 与选择校验
  // 共用，不再每行每渲染各做一次 JSON.stringify（#14）。
  const queueKeys = useMemo(() => queue.map(trackKey), [queue]);
  const hasDuplicates = useMemo(() => new Set(queueKeys).size < queueKeys.length, [queueKeys]);
  const selected =
    selection && matchesQueueKeys(selection.snapshot, queueKeys, queue)
      ? selection.indices
      : EMPTY_SELECTION;

  // 行事件处理器要做成身份稳定的 useCallback，就必然会跨渲染存活；里面读到
  // 的渲染值（queue/selecting/activeIndex/dragIndex）走 latest-ref，提交时取最新。
  const queueRef = useRef(queue);
  const selectingRef = useRef(selecting);
  const activeIndexRef = useRef(activeIndex);
  const dragIndexRef = useRef<number | null>(null);
  useEffect(() => {
    queueRef.current = queue;
    selectingRef.current = selecting;
    activeIndexRef.current = activeIndex;
  });

  const resetPointerDrag = useCallback((suppressClick: boolean): void => {
    const drag = dragRef.current;
    dragRef.current = null;
    dragIndexRef.current = null;
    if (suppressClick) justDraggedRef.current = true;
    setDragIndex(null);
    setOverIndex(null);
    // 先清 ref：releasePointerCapture 同步触发 lostpointercapture 时不能再提交或取消一次。
    if (drag?.element.hasPointerCapture(drag.pointerId)) {
      drag.element.releasePointerCapture(drag.pointerId);
    }
  }, []);

  const cancelPointerDrag = useCallback((): void => {
    if (dragRef.current) resetPointerDrag(true);
  }, [resetPointerDrag]);

  // 行位置一旦变化，原下标不再可信；唯一身份且顺序相同的元数据刷新保留选择。
  useEffect(() => {
    setSelection((prev) =>
      prev && (!open || !selecting || !matchesQueue(prev.snapshot, queue))
        ? null
        : prev,
    );
    if (!open) setSelecting(false);
    if (!open || !queue.length) setQuery("");
    const drag = dragRef.current;
    if (!open || (drag && !matchesQueue(drag.snapshot, queue))) {
      cancelPointerDrag();
    }
  }, [open, queue, selecting, cancelPointerDrag]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing || saveSnapshot) return;
      if (dragRef.current) {
        event.preventDefault();
        cancelPointerDrag();
      } else if (!selecting && !document.querySelector('[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]')) {
        event.preventDefault();
        if (query) setQuery("");
        else setQueueOpen(false);
      }
    };
    const onVisibilityChange = (): void => {
      if (document.hidden) cancelPointerDrag();
    };
    window.addEventListener("blur", cancelPointerDrag);
    window.addEventListener("keydown", onKeyDown);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      window.removeEventListener("blur", cancelPointerDrag);
      window.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      cancelPointerDrag();
    };
  }, [open, cancelPointerDrag, query, selecting, saveSnapshot, setQueueOpen]);

  const cancelLocate = useCallback((): void => {
    if (locateRafRef.current !== null) {
      window.cancelAnimationFrame(locateRafRef.current);
      locateRafRef.current = null;
    }
  }, []);

  useEffect(() => cancelLocate, [cancelLocate]);

  const scrollToCurrent = useCallback((): boolean => {
    cancelLocate();
    if (centerRow && activeIndex !== null && !filtering) {
      centerRow(activeIndex);
      return true;
    }
    if (!listRef.current || !currentRef.current) return false;
    const runLocateStep = (
      attempt: number,
      previousDelta: number | null,
      previousScrollHeight: number | null,
    ): void => {
      const container = listRef.current;
      const target = currentRef.current;
      if (!container || !target) {
        locateRafRef.current = null;
        return;
      }
      const containerRect = container.getBoundingClientRect();
      const targetRect = target.getBoundingClientRect();
      const delta =
        targetRect.top -
        containerRect.top -
        (container.clientHeight - target.clientHeight) / 2;
      const scrollHeight = container.scrollHeight;
      if (attempt > 0 && Math.abs(delta) <= LOCATE_TOLERANCE_PX) {
        locateRafRef.current = null;
        return;
      }
      if (
        attempt > 0 &&
        previousDelta !== null &&
        previousScrollHeight === scrollHeight &&
        Math.abs(delta - previousDelta) < LOCATE_MIN_PROGRESS_PX
      ) {
        locateRafRef.current = null;
        return;
      }
      const maxScrollTop =
        scrollHeight > container.clientHeight
          ? scrollHeight - container.clientHeight
          : null;
      const rawNextScrollTop = container.scrollTop + delta;
      const nextScrollTop =
        maxScrollTop !== null
          ? Math.min(maxScrollTop, Math.max(0, rawNextScrollTop))
          : Math.max(0, rawNextScrollTop);
      const moved = Math.abs(nextScrollTop - container.scrollTop) > LOCATE_MIN_PROGRESS_PX;
      if (moved) {
        container.scrollTop = nextScrollTop;
      }
      if (moved && attempt + 1 < LOCATE_MAX_FRAMES) {
        locateRafRef.current = window.requestAnimationFrame(() => {
          runLocateStep(attempt + 1, delta, scrollHeight);
        });
      } else {
        locateRafRef.current = null;
      }
    };
    runLocateStep(0, null, null);
    return true;
  }, [cancelLocate, centerRow, activeIndex, filtering]);

  const locate = (): void => {
    if (filtering) {
      autoLocatedRef.current = false;
      setQuery("");
    } else scrollToCurrent();
  };

  // 打开面板时把当前曲目滚到列表可视区中央（队列长的时候不定位就得手动翻找）。
  // 这里直接算 scrollTop，而不用 scrollIntoView —— 后者会连带滚动所有可滚动祖先，
  // 在这套嵌套布局里行为不好预期。
  // 队列和播放快照可能在面板打开后才同步；等当前行真实挂载后定位一次，
  // 随后不再追踪切歌，避免打断用户手动浏览队列。
  useEffect(() => {
    if (!open) {
      autoLocatedRef.current = false;
      cancelLocate();
      return;
    }
    if (filtering || autoLocatedRef.current || activeIndex === null) return;
    // 两帧：第一帧等列表 DOM 插入并完成布局，第二帧等行高（封面占位）稳定
    let raf2 = 0;
    const raf1 = window.requestAnimationFrame(() => {
      raf2 = window.requestAnimationFrame(() => {
        if (scrollToCurrent()) autoLocatedRef.current = true;
      });
    });
    return () => {
      window.cancelAnimationFrame(raf1);
      window.cancelAnimationFrame(raf2);
    };
  }, [open, activeIndex, scrollToCurrent, cancelLocate, filtering]);

  /**
   * 拖动排序的落点提交。
   *
   * 不用 HTML5 拖放（draggable / dragover / drop）：Tauri 在 Windows 上会把自己
   * 的 OLE IDropTarget 注册到窗口的每个子 HWND 上（`wry` 的 drag_drop.rs 用
   * EnumChildWindows 逐个 RevokeDragDrop + RegisterDragDrop），而这个 target 只认
   * CF_HDROP（外部文件拖入），页面内的 dragstart/dragover/drop 全被它压掉 ——
   * 表现就是「拖了没反应」。队列内部排序改成 pointer 事件自绘（与播放条的
   * 进度条 / 音量条同一套写法），与窗口接收外部文件拖入的处理互不干扰。
   */
  const dropAt = useCallback(
    (to: number): void => {
      const drag = dragRef.current;
      const latest = usePlayerStore.getState();
      if (
        drag &&
        latest.queueOpen &&
        matchesQueue(drag.snapshot, latest.queue) &&
        to >= 0 &&
        to < latest.queue.length &&
        drag.index !== to
      ) {
        void ipc.queueMove(drag.index, to).catch((err) => {
          log.warn("[queue] 拖拽排序失败", err);
        });
      }
      // 越过阈值的拖动即使回到原位，也必须吃掉浏览器补发的 click。
      resetPointerDrag(true);
    },
    [resetPointerDrag],
  );

  /**
   * 按下手柄：先只登记起点，等移动超过阈值（4px）才真正进入拖动态 ——
   * 否则普通点击切歌会被判成一次零位移拖拽。
   *
   * 按下点落在行内按钮上（「下一首」/「移除」）不启动拖拽，让按钮自己处理点击。
   */
  const startPointerDrag = useCallback(
    (e: React.PointerEvent<HTMLDivElement>, i: number): void => {
      if (e.button !== 0) return;
      // 新一轮真实按下不属于上次拖动的尾随 click，选择模式和行内按钮也一样。
      justDraggedRef.current = false;
      if (selectingRef.current || filtering) return;
      const el = e.target as HTMLElement | null;
      if (el?.closest("button")) return;
      cancelPointerDrag();
      dragRef.current = {
        pointerId: e.pointerId,
        index: i,
        startY: e.clientY,
        active: false,
        overIndex: i,
        element: e.currentTarget,
        snapshot: snapshotQueue(queueRef.current),
      };
      justDraggedRef.current = false;
      e.currentTarget.setPointerCapture(e.pointerId);
    },
    [cancelPointerDrag, filtering],
  );

  /**
   * 命中测试：指针下面那一行的下标。
   *
   * 不能用回调自带的 i —— 一旦 setPointerCapture，后续 pointermove 全部重定向到
   * 捕获元素（也就是起始行），拿到的永远是起点下标。故按坐标做真实命中测试，
   * 行上挂 data-queue-index 供查找；指针飘到列表外时返回 null，保留上一次落点。
   */
  const indexAtPoint = useCallback(
    (x: number, y: number): number | null => {
      const el = document.elementFromPoint(x, y) as HTMLElement | null;
      const row = el?.closest("[data-queue-index]") as HTMLElement | null;
      if (!row || !listRef.current?.contains(row)) return null;
      const raw = Number(row.dataset.queueIndex);
      return Number.isInteger(raw) && raw >= 0 && raw < queueRef.current.length
        ? raw
        : null;
    },
    [],
  );

  const movePointerDrag = useCallback(
    (e: React.PointerEvent): void => {
      const d = dragRef.current;
      if (!d || d.pointerId !== e.pointerId) return;
      const latest = usePlayerStore.getState();
      if (!latest.queueOpen || !matchesQueue(d.snapshot, latest.queue)) {
        cancelPointerDrag();
        return;
      }
      // 越过阈值才点亮拖动态：避免手抖把点击吃掉，也避免误触就整行变淡
      if (!d.active) {
        if (Math.abs(e.clientY - d.startY) < 4) return;
        d.active = true;
      }
      if (dragIndexRef.current !== d.index) {
        dragIndexRef.current = d.index;
        setDragIndex(d.index);
      }
      const over = indexAtPoint(e.clientX, e.clientY) ?? d.overIndex;
      d.overIndex = over;
      setOverIndex(over);
    },
    [cancelPointerDrag, indexAtPoint],
  );

  const endPointerDrag = useCallback(
    (e: React.PointerEvent): void => {
      const d = dragRef.current;
      if (!d || d.pointerId !== e.pointerId) return;
      const latest = usePlayerStore.getState();
      if (!latest.queueOpen || !matchesQueue(d.snapshot, latest.queue)) {
        cancelPointerDrag();
      } else if (d.active) {
        const over = indexAtPoint(e.clientX, e.clientY) ?? d.overIndex;
        dropAt(over);
      } else {
        // 没越过阈值＝这是一次点击，交给 onClick 走切歌。
        resetPointerDrag(false);
      }
    },
    [cancelPointerDrag, indexAtPoint, dropAt, resetPointerDrag],
  );

  const cancelPointerEvent = useCallback(
    (e: React.PointerEvent): void => {
      if (dragRef.current?.pointerId === e.pointerId) cancelPointerDrag();
    },
    [cancelPointerDrag],
  );

  const toggleOne = useCallback(
    (i: number): void => {
      setSelection((prev) => {
        const next = new Set(
          prev && matchesQueue(prev.snapshot, queueRef.current)
            ? prev.indices
            : [],
        );
        if (next.has(i)) next.delete(i);
        else next.add(i);
        return { snapshot: snapshotQueue(queueRef.current), indices: next };
      });
    },
    [],
  );

  const selectAll = useCallback((): void => {
    cancelPointerDrag();
    setSelecting(true);
    const q = queueRef.current;
    setSelection({
      snapshot: snapshotQueue(q),
      indices: new Set(q.map((_, i) => i)),
    });
  }, [cancelPointerDrag]);

  // 行内「下一首播放」：引擎先移除再插入；来自当前曲之前的行会让当前下标减一。
  const playNextAt = useCallback(
    (i: number): void => {
      const ai = activeIndexRef.current;
      if (i === ai) return;
      const len = queueRef.current.length;
      const target = ai === null ? 0 : i < ai ? ai : Math.min(ai + 1, len - 1);
      void ipc.queueMove(i, target).catch((err) => {
        log.warn("[queue] 下一首播放失败", err);
        toastError(`下一首播放失败：${errMsg(err)}`);
      });
    },
    [],
  );

  const removeAt = useCallback(
    (i: number): void => {
      void ipc.queueRemoveAt(i).catch((err) => {
        log.warn("[queue] 移除失败", err);
        toastError(`从队列移除失败：${errMsg(err)}`);
      });
    },
    [],
  );

  const handleRowClick = useCallback(
    (e: React.MouseEvent, i: number): void => {
      if ((e.target as HTMLElement).closest("button")) return;
      // 刚拖完的那一下 click 是浏览器补的，不当作切歌
      if (justDraggedRef.current) {
        justDraggedRef.current = false;
        return;
      }
      if (selectingRef.current) toggleOne(i);
      else if (playOnClick(e.detail)) void playAt(i);
    },
    [toggleOne, playAt],
  );

  const handleRowKeyDown = useCallback(
    (e: React.KeyboardEvent, i: number): void => {
      // 行内原生按钮保留 Enter / Space 等默认语义，不把冒泡当成行快捷键。
      if (e.target !== e.currentTarget) return;
      if (focusRow && ["Home", "End", "ArrowUp", "ArrowDown"].includes(e.key)) {
        const current = filtering ? visibleIndices.indexOf(i) : i;
        const target = e.key === "Home" ? 0 : e.key === "End" ? visibleIndices.length - 1 : current + (e.key === "ArrowDown" ? 1 : -1);
        e.preventDefault();
        focusRow(target);
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "a") {
        e.preventDefault();
        if (!filtering) selectAll();
      } else if (e.key === "Escape") {
        if (!selectingRef.current) return;
        e.preventDefault();
        cancelPointerDrag();
        setSelecting(false);
        setSelection(null);
      } else if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        if (selectingRef.current) toggleOne(i);
        else void playAt(i);
      }
    },
    [selectAll, cancelPointerDrag, toggleOne, playAt, filtering, focusRow, visibleIndices],
  );

  if (!open) return null;

  const deleteSelected = async (): Promise<void> => {
    if (
      deleting ||
      !selection ||
      selected.size === 0 ||
      !matchesQueue(selection.snapshot, usePlayerStore.getState().queue)
    ) return;
    setDeleting(true);
    try {
      await ipc.queueRemoveIndices([...selected]);
      setSelecting(false);
    } catch (err) {
      // 批量删除失败不上浮全局错误浮层，也不在面板里堆红字（选择集还得留着
      // 重试）：右上角一条红 Toast 告知即可，日志照留可排查
      log.warn("[queue] 批量删除失败", err);
      toastError(`批量删除失败：${errMsg(err)}`);
    } finally {
      setDeleting(false);
    }
  };

  const rows = visibleIndices.slice(windowed.start, windowed.end).map((index) => (
    <QueueRow
      key={`${queueKeys[index]}-${index}`}
      track={queue[index]}
      index={index}
      filtering={filtering}
      windowed={!!centerRow}
      active={index === activeIndex}
      preparing={preparingTrack?.id === queue[index].id && preparingTrack.platform === queue[index].platform}
      playing={index === activeIndex && isPlaying}
      selecting={selecting}
      checked={selected.has(index)}
      dragging={dragIndex === index}
      dropTarget={overIndex === index && dragIndex !== null && dragIndex !== index}
      rowRef={index === activeIndex ? currentRef : null}
      onRowPointerDown={startPointerDrag}
      onRowPointerMove={movePointerDrag}
      onRowPointerUp={endPointerDrag}
      onRowPointerCancel={cancelPointerEvent}
      onRowClick={handleRowClick}
      density={density}
      onRowKeyDown={handleRowKeyDown}
      onPlayNext={playNextAt}
      onRemove={removeAt}
    />
  ));

  return (
    // 悬浮窗模式：队列以浮层卡片形式叠在内容上方，自带高度上限、圆角和阴影。
    // bgImage 时降低不透明度并加投影；否则用较实底 + 环境投影，均保持可读性。
    <aside
      className={cn(
        "pointer-events-auto flex max-h-[min(70vh,560px)] w-[360px] shrink-0 flex-col overflow-hidden rounded-xl border border-border/45 backdrop-blur-xl shadow-lg shadow-black/20 dark:shadow-black/40",
        bgImage
          ? "bg-background/72 shadow-[inset_1px_1px_0_rgba(255,255,255,0.22)] dark:shadow-[inset_1px_1px_0_rgba(255,255,255,0.06)]"
          : "bg-background/90",
      )}
    >
      <div className="flex h-11 shrink-0 items-center justify-between border-b border-border px-3">
        {selecting ? (
          <>
            <div className="flex items-center gap-2 text-sm font-medium">
              {tr("queue.selected", { n: selected.size, total: queue.length })}
            </div>
            <div className="flex items-center gap-1">
              <IconButton
                label={tr("queue.locate")}
                size="md"
                hover="secondary"
                disabled={activeIndex === null}
                onClick={locate}
              >
                <LocateFixed />
              </IconButton>
              <IconButton
                label={selected.size === queue.length ? tr("queue.selectNone") : tr("queue.selectAll")}
                size="lg"
                hover="secondary"
                onClick={() =>
                  selected.size === queue.length
                    ? setSelection(null)
                    : selectAll()
                }
              >
                {/* 图标说的是「当前状态」而不是「点了会变成什么」：全选 → 勾选方框；
                    只选了一部分 → 半选方框；一首没选 → 空方框。 */}
                {selected.size === queue.length ? (
                  <SquareCheckBig />
                ) : selected.size > 0 ? (
                  <SquareMinus />
                ) : (
                  <Square />
                )}
              </IconButton>
              <IconButton
                label={deleting ? tr("queue.deleting") : tr("queue.deleteSelected", { n: selected.size })}
                size="lg"
                hover="secondary"
                danger
                disabled={deleting || selected.size === 0}
                onClick={() => void deleteSelected()}
              >
                <Trash2 />
              </IconButton>
              <IconButton
                label={tr("queue.exitBatch")}
                size="lg"
                hover="secondary"
                onClick={() => setSelecting(false)}
              >
                <X />
              </IconButton>
            </div>
          </>
        ) : (
          <>
            <div className="flex items-center gap-2 text-sm font-medium">
              <ListMusic className="h-4 w-4" />
              {tr("queue.title", { count: queue.length })}
            </div>
            <div className="flex items-center gap-1">
              <IconButton
                label={tr("queue.locate")}
                size="md"
                hover="secondary"
                disabled={activeIndex === null}
                onClick={locate}
              >
                <LocateFixed />
              </IconButton>
              {!filtering && queue.length > 1 && (
                <IconButton
                  label={tr("queue.batch")}
                  size="lg"
                  hover="secondary"
                  onClick={() => {
                    cancelPointerDrag();
                    setSelecting(true);
                  }}
                >
                  <ListChecks />
                </IconButton>
              )}
              {!filtering && activeIndex !== null && activeIndex < queue.length - 1 && (
                <IconButton
                  label={tr("queue.clearAfter")}
                  size="lg"
                  hover="secondary"
                  onClick={() =>
                    void editQueueWithUndo("after").catch((err) => {
                      log.warn("[queue] 清空后续失败", err);
                      toastError(`清空后续失败：${errMsg(err)}`);
                    })
                  }
                >
                  <ListX />
                </IconButton>
              )}
              {!filtering && queue.length > 0 && (
                <IconButton
                  label={tr("queue.clear")}
                  size="lg"
                  hover="secondary"
                  danger
                  onClick={() =>
                    void editQueueWithUndo("clear")
                      .catch((err) => {
                        log.warn("[queue] 清空队列失败", err);
                        toastError(`清空队列失败：${errMsg(err)}`);
                      })
                  }
                >
                  <Trash2 />
                </IconButton>
              )}
              <IconButton
                label={tr("queue.close")}
                size="lg"
                hover="secondary"
                onClick={() => setQueueOpen(false)}
              >
                <X />
              </IconButton>
            </div>
          </>
        )}
      </div>
      {queue.length > 0 && !selecting && <div className="flex flex-wrap items-center gap-2 border-b border-border px-3 py-2">
        <Input
          type="search"
          value={query}
          className="h-7 min-w-0 flex-1 text-xs"
          aria-label={tr("queue.search")}
          placeholder={tr("queue.search")}
          onChange={(event) => {
            cancelLocate();
            cancelPointerDrag();
            if (listRef.current) listRef.current.scrollTop = 0;
            setQuery(event.target.value);
          }}
        />
        {filtering ? <span role="status" className="text-xs tabular-nums text-muted-foreground">{visibleIndices.length} / {queue.length}</span> : (
          <Button size="xs" variant="outline" onClick={() => setSaveSnapshot(queue.map((track) => ({ ...track })))}>{tr("queue.save")}</Button>
        )}
        {!filtering && hasDuplicates && <Button size="xs" variant="ghost" onClick={() =>
          void editQueueWithUndo("dedupe").catch((err) => toastError(tr("tools.queue.dedupeFailed", { error: errMsg(err) })))}>{tr("queue.deduplicate")}</Button>}
      </div>}
      {saveSnapshot && <SaveQueueDialog tracks={saveSnapshot} onClose={() => setSaveSnapshot(null)} />}
      <div
        ref={listRef}
        className="min-h-0 flex-1 overflow-y-auto"
        onWheel={cancelLocate}
        onTouchStart={cancelLocate}
        onPointerDown={cancelLocate}
        onScroll={centerRow ? () => { if (dragRef.current?.active) cancelPointerDrag(); } : undefined}
      >
        {visibleIndices.length === 0 ? (
          <EmptyState size="sm" icon={ListMusic} title={tr(filtering ? "queue.noMatch" : "queue.empty")} />
        ) : centerRow ? <div ref={windowed.group} style={windowed.style}>{rows}</div> : rows}
      </div>
    </aside>
  );
}

type QueueRowProps = {
  track: Track;
  index: number;
  filtering: boolean;
  windowed: boolean;
  active: boolean;
  preparing: boolean;
  /** 只有当前行会拿到 true：播放中才让跳动条动，暂停时静止 */
  playing: boolean;
  selecting: boolean;
  checked: boolean;
  dragging: boolean;
  dropTarget: boolean;
  rowRef: React.RefObject<HTMLDivElement | null> | null;
  onRowPointerDown: (e: React.PointerEvent<HTMLDivElement>, i: number) => void;
  onRowPointerMove: (e: React.PointerEvent) => void;
  onRowPointerUp: (e: React.PointerEvent) => void;
  onRowPointerCancel: (e: React.PointerEvent) => void;
  onRowClick: (e: React.MouseEvent, i: number) => void;
  density: Density;
  onRowKeyDown: (e: React.KeyboardEvent, i: number) => void;
  onPlayNext: (i: number) => void;
  onRemove: (i: number) => void;
};

/**
 * 单行队列条目（#12：从 QueuePanel 抽成 memo 叶子组件）。
 *
 * 面板每 100ms 会随播放进度重渲一次；行内 props 全是原始值或稳定回调，
 * memo 后只有真正变化的那一行重新渲染。回调一律由父级 useCallback 提供。
 */
const QueueRow = memo(function QueueRow({
  track: t,
  index: i,
  filtering,
  windowed,
  active,
  preparing,
  playing,
  selecting,
  checked,
  dragging,
  dropTarget,
  rowRef,
  onRowPointerDown,
  onRowPointerMove,
  onRowPointerUp,
  onRowPointerCancel,
  onRowClick,
  density,
  onRowKeyDown,
  onPlayNext,
  onRemove,
}: QueueRowProps): React.JSX.Element {
  const tr = useT();
  const cover = t.platform === "local" ? null : qtresCoverUrl(t.picUrl);
  return (
    <div
      ref={rowRef}
      role="button"
      tabIndex={0}
      aria-current={active ? "true" : undefined}
      aria-busy={preparing || undefined}
      aria-pressed={selecting ? checked : undefined}
      // 拖动排序走 pointer 自绘（见 startPointerDrag）：行上挂下标供命中测试
      data-queue-index={i}
      style={songRowStyle(density, !!windowed, true)}
      draggable={false}
      onDragStart={(e) => e.preventDefault()}
      onPointerDown={(e) => onRowPointerDown(e, i)}
      onPointerMove={onRowPointerMove}
      onPointerUp={onRowPointerUp}
      onPointerCancel={onRowPointerCancel}
      onLostPointerCapture={onRowPointerCancel}
      onClick={(e) => onRowClick(e, i)}
      onKeyDown={(e) => onRowKeyDown(e, i)}
      className={cn(
        // cv-row：视口外的行跳过布局与绘制（见 index.css）。队列可长达数百条，
        // 拖拽 / 多选时每次重渲都要处理全部行，跳绘能明显减轻滚动与拖拽的掉帧。
        "cv-row group relative flex w-full cursor-pointer items-center gap-2 px-2 py-2 text-left transition-colors hover:bg-secondary/60",
        // 当前曲目已有左侧主色竖条做标识，底色只需中性抬一档
        active && "bg-secondary hover:bg-secondary",
        checked && !active && "bg-secondary/40",
        dragging && "opacity-50",
        dropTarget
          ? "border-t-2 border-primary"
          : "border-t-2 border-transparent",
      )}
    >
      {/* 当前曲目：左侧主色竖条 —— 列表滚起来时最先被眼睛抓住的就是这一条 */}
      {active && (
        <span
          aria-hidden
          className="absolute inset-y-1 left-0 w-[3px] rounded-r-full bg-primary"
        />
      )}
      {selecting ? (
        <span
          aria-hidden
          className={cn(
            "flex h-4 w-4 shrink-0 items-center justify-center rounded border transition-colors",
            checked
              ? "border-primary bg-primary text-primary-foreground"
              : "border-muted-foreground/40",
          )}
        >
          {checked && (
            <svg viewBox="0 0 12 12" className="h-3 w-3" fill="none">
              <path
                d="M2.5 6.5L5 9l4.5-5.5"
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          )}
        </span>
      ) : filtering ? null : (
        <GripVertical
          className="h-3.5 w-3.5 shrink-0 cursor-grab text-muted-foreground/40"
          aria-hidden
        />
      )}
      <div data-cover-art className="h-8 w-8 shrink-0 overflow-hidden rounded bg-secondary">
        {t.platform === "local" ? (
          <LocalCover path={t.id} className="h-full w-full object-cover" />
        ) : (
          cover && (
            <img
              src={cover}
              alt=""
              className="h-full w-full object-cover"
              loading="lazy"
            />
          )
        )}
      </div>
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 items-center gap-1.5">
          {active && (
            <span
              className="flex h-3 shrink-0 items-center text-primary"
              role="img"
              aria-label={tr("queue.nowPlaying")}
            >
              <EqBars playing={playing} />
            </span>
          )}
          <span
            className={cn(
              "truncate text-xs",
              active ? "font-medium text-primary" : "text-foreground",
            )}
          >
            {t.title}
          </span>
          <SourceTag platform={t.platform} size="xs" />
          {preparing && <span className="shrink-0 text-2xs text-primary">{tr("tools.track.preparing")}</span>}
        </div>
        <div className="truncate text-2xs text-muted-foreground">
          {t.singer}
        </div>
      </div>
      {t.duration > 0 && (
        <span className="shrink-0 text-2xs tabular-nums text-muted-foreground">
          {formatTime(t.duration * 1000)}
        </span>
      )}
      {/* 行内操作：悬停才出现，避免平时干扰阅读；批量模式下不显示（点击行本身即选择） */}
      {!selecting && (
        <div className="flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity focus-within:opacity-100 group-hover:opacity-100">
          <IconButton
            label={tr("queue.playNext")}
            disabled={active}
            onClick={(e) => {
              e.stopPropagation();
              if (active) return;
              onPlayNext(i);
            }}
          >
            <PlayNextIcon />
          </IconButton>
          <IconButton
            label={tr("queue.remove")}
            danger
            onClick={(e) => {
              e.stopPropagation();
              onRemove(i);
            }}
          >
            <X />
          </IconButton>
        </div>
      )}
    </div>
  );
});
