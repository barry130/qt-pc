import { useEffect, useEffectEvent, useRef, useState, type CSSProperties } from "react";
import { listen } from "@tauri-apps/api/event";
import { Activity, CalendarDays, ChevronUp, LoaderCircle, Maximize2, Music2, Pause, Play, Radio, RotateCw, SkipBack, SkipForward, X } from "lucide-react";
import { useTauriEvent } from "@/hooks/useTauriEvent";
import { useMarqueeOverflow } from "@/hooks/useMarqueeOverflow";
import { useLocaleStore, useT } from "@/lib/i18n";
import { formatTime } from "@/lib/lrc";
import {
  getIslandOptions, islandAction, islandDefaults, setIslandEnabled, setIslandExpanded,
  type IslandLyric, type IslandSnapshot,
} from "@/services/island";
import type { PositionChanged } from "@/types";
import { IslandCalendar, IslandClock } from "./IslandCalendar";
import { IslandMonitor } from "./IslandMonitor";
import "./dynamic-island.css";

type IslandPage = "music" | "calendar" | "monitor";

function Cover({ src, live }: { src: string | null; live: boolean }) {
  const [failed, setFailed] = useState(false);
  return (
    <span className="island-art" aria-hidden="true">
      {src && !failed
        ? <img src={src} alt="" draggable={false} onError={() => setFailed(true)} />
        : live ? <Radio size={18} /> : <Music2 size={17} />}
    </span>
  );
}

function Progress({ snapshot }: { snapshot: IslandSnapshot }) {
  const tr = useT();
  const [tick, setTick] = useState<{ source: IslandSnapshot; time: PositionChanged } | null>(null);
  useTauriEvent<PositionChanged>("position-changed", ({ payload }) => setTick({ source: snapshot, time: payload }));
  const time = tick?.source === snapshot ? tick.time : snapshot;
  if (time.durationMs <= 0) return null;
  const position = Math.max(0, Math.min(time.durationMs, time.positionMs));
  return (
    <div className="island-progress">
      <span>{formatTime(position)}</span>
      <progress aria-label={tr("island.progress")} max={time.durationMs} value={position} />
      <span>{formatTime(time.durationMs)}</span>
    </div>
  );
}

function LyricLine({ text, current, scroll, remainingMs, translation }: {
  text: string; current?: boolean; scroll: boolean; remainingMs?: number; translation?: boolean;
}) {
  const { outerRef, textRef, overflow } = useMarqueeOverflow<HTMLSpanElement, HTMLElement>(text, scroll);
  const Text = current ? "strong" : "span";
  const fade = 8;
  const distance = overflow + fade * 2;
  // 留出句首、句尾的阅读时间。短句不挂动画，末句无时间戳时按字宽决定速度。
  const duration = Math.min(Math.max(1000, distance / 0.06), remainingMs ? remainingMs * 0.88 : Infinity);
  const style = overflow > 0 ? {
    "--mq-d": distance + "px",
    "--mq-fade": fade + "px",
    "--mq-time": Math.round(duration) + "ms",
  } as CSSProperties : undefined;
  return (
    <span ref={outerRef} className={translation ? "island-verse island-translation" : "island-verse"}
      data-scroll={overflow > 0} style={style}>
      <Text key={text} ref={textRef}>{text}</Text>
    </span>
  );
}

function Lyrics({ line, count, compact = false, translation = false, scroll }: {
  line: IslandLyric; count: number; compact?: boolean; translation?: boolean; scroll: boolean;
}) {
  const previous = count === 3 || (count === 2 && !line.next);
  const motion = { scroll, remainingMs: line.remainingMs };
  return (
    <span className={compact ? "island-compact-lines" : "island-lyrics"}>
      {previous && line.previous && <LyricLine text={line.previous} {...motion} />}
      <LyricLine text={line.current} current {...motion} />
      {translation && line.translation && <LyricLine text={line.translation} translation {...motion} />}
      {count > 1 && line.next && <LyricLine text={line.next} {...motion} />}
    </span>
  );
}

export function DynamicIsland() {
  const tr = useT();
  const [snapshot, setSnapshot] = useState<IslandSnapshot | null>(null);
  const [lyric, setLyric] = useState<IslandLyric | null>(null);
  useTauriEvent<IslandLyric | null>("island-lyric", ({ payload }) => setLyric(payload));
  const [options, setOptions] = useState(islandDefaults);
  const [expanded, setExpanded] = useState(false);
  const [page, setPage] = useState<IslandPage>("music");
  const calendar = page === "calendar";
  const monitoring = page === "monitor" && options.monitor.enabled;
  const [failed, setFailed] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  const request = useRef(0);
  const latestOptions = useRef(islandDefaults);

  useEffect(() => {
    let active = true;
    let changed = false;
    let off: (() => void) | undefined;
    void listen<typeof islandDefaults>("island-options", ({ payload }) => {
      changed = true;
      if (!active) return;
      latestOptions.current = payload;
      if (!payload.hoverExpand || payload.clickThrough) window.clearTimeout(timer.current);
      setOptions(payload);
      if (!payload.monitor.enabled) setPage(current => current === "monitor" ? "music" : current);
    }).then(async stop => {
      if (!active) return stop();
      off = stop;
      const saved = await getIslandOptions();
      if (active && !changed && saved) {
        latestOptions.current = saved;
        setOptions(saved);
      }
    }).catch(() => { if (active) setFailed(true); });
    return () => {
      active = false;
      off?.();
    };
  }, []);

  useEffect(() => {
    let disposed = false;
    let off: (() => void) | undefined;
    void listen<IslandSnapshot>("island-playback", ({ payload }) => {
      if (disposed) return;
      document.documentElement.lang = payload.locale;
      useLocaleStore.getState().setLocale(payload.locale);
      setSnapshot(payload);
      setLyric(payload.lyric ?? null);
      setFailed(false);
    }).then(stop => {
      if (disposed) return stop();
      off = stop;
      return islandAction("ready");
    }).catch(() => { if (!disposed) setFailed(true); });
    return () => {
      disposed = true;
      window.clearTimeout(timer.current);
      off?.();
    };
  }, []);

  function run(operation: Promise<unknown>) {
    setFailed(false);
    void operation.catch(() => setFailed(true));
  }

  const live = !!snapshot?.live;
  const line = !live && snapshot?.status === "playing" ? lyric : null;
  const hasLyrics = !!line?.current;
  const scroll = options.scrollLyrics && !snapshot?.reduceMotion;
  const lyricKey = line && `${line.timeMs ?? ""}:${line.current}`;
  const sizedForLyrics = useRef(false);
  useEffect(() => {
    if (!expanded || calendar || monitoring || sizedForLyrics.current === hasLyrics) return;
    sizedForLyrics.current = hasLyrics;
    void setIslandExpanded(true, hasLyrics).catch(() => setFailed(true));
  }, [expanded, calendar, monitoring, hasLyrics]);

  function resize(next: boolean, delay = 0, nextPage: IslandPage = "music") {
    window.clearTimeout(timer.current);
    const id = ++request.current;
    const apply = () => {
      const showLyrics = next && nextPage === "music" && hasLyrics;
      const sizing = nextPage === "calendar" ? setIslandExpanded(true, false, true)
        : nextPage === "monitor" ? setIslandExpanded(true, false, false, true)
        : setIslandExpanded(next, showLyrics);
      void sizing.then(() => {
        if (id !== request.current) return;
        sizedForLyrics.current = showLyrics;
        setExpanded(next);
        const target = nextPage === "monitor" && !latestOptions.current.monitor.enabled ? "music" : nextPage;
        setPage(target);
        if (next && target === "music") run(islandAction("ready"));
      }).catch(() => {
        if (id === request.current) setFailed(true);
      });
    };
    if (delay) timer.current = window.setTimeout(apply, delay);
    else apply();
  }

  const status = snapshot?.status;
  const playing = status === "playing";
  const loading = status === "buffering" || status === "loading";
  const title = snapshot?.title || (live ? tr("listening.live.title") : tr("island.idle"));
  const subtitle = failed ? tr("island.commandFailed")
    : loading ? tr("island.loading")
    : status === "error" ? tr("island.failed")
    : snapshot?.artist || (live ? tr("listening.live.title") : "QuietMusic");
  const toggleLabel = status === "error" ? tr("common.retry") : tr(playing ? "player.pause" : "player.play");
  const expandLabel = tr(expanded ? "island.collapse" : "island.expand");
  const mainLabel = tr("island.open");
  const closeLabel = tr("island.disable");
  const compactTitle = status === "paused" && snapshot?.artist?.trim()
    ? `${title} - ${snapshot.artist.trim()}` : title;
  const idle = !snapshot?.title && !live && (!status || status === "stopped");
  const showClock = idle && options.idleClock;
  const hover = options.hoverExpand && !options.clickThrough;
  const hasIndicator = options.monitor.enabled && options.monitor.compact !== "off";
  const openPage = options.monitor.enabled && options.monitor.openFirst ? "monitor"
    : idle && options.calendarOnIdle ? "calendar" : "music";
  const togglePanel = () => resize(!expanded, 0, expanded ? "music" : openPage);
  const style = {
    "--island-lyric-size": options.fontSize + "px",
    opacity: options.clickThrough && !expanded ? options.opacity / 100 : undefined,
  } as CSSProperties;
  useTauriEvent("island-toggle-panel", togglePanel);
  const summary = useRef<HTMLButtonElement>(null);
  const collapse = useEffectEvent(() => {
    resize(false);
    summary.current?.focus({ preventScroll: true });
  });
  useEffect(() => {
    if (!expanded) return;
    // Hover and the shortcut can leave keyboard focus on the WebView body.
    function onKeyDown(event: KeyboardEvent) {
      if (event.key !== "Escape" || event.defaultPrevented || event.repeat) return;
      event.preventDefault();
      collapse();
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [expanded]);
  useEffect(() => {
    if (!hover) window.clearTimeout(timer.current);
  }, [hover]);
  const pageLabel = tr(calendar ? "island.music" : "island.calendar");
  const monitorLabel = tr(monitoring ? "island.music" : "island.monitor");

  return (
    <main
      className="island"
      aria-label={tr("island.title")}
      data-expanded={expanded}
      data-shape={options.shape}
      style={style}
      data-motion={snapshot?.reduceMotion ? "off" : "on"}
      data-calendar={expanded && calendar}
      data-monitor={expanded && monitoring}
      onMouseEnter={() => {
        if (!hover) return;
        window.clearTimeout(timer.current);
        if (!expanded) resize(true, 180, openPage);
      }}
      onMouseLeave={() => { if (hover) resize(false, 320); }}
      onBlur={event => {
        if (hover && !event.currentTarget.contains(event.relatedTarget)) resize(false, 180);
      }}
    >
      <div className="island-head">
        <button ref={summary} type="button" className="island-summary" aria-label={expandLabel}
          aria-expanded={expanded} aria-description={title + " · " + subtitle}
          onClick={togglePanel}>
          {showClock && !expanded && options.showCover
            ? <span className="island-art"><CalendarDays size={17} /></span>
            : options.showCover && <Cover key={snapshot?.cover} src={snapshot?.cover ?? null} live={live} />}
          <span className="island-text" aria-live="polite">
            {!expanded && showClock ? <IslandClock hour12={options.hour12} />
              : !expanded && line?.current
                ? <Lyrics key={lyricKey} line={line} count={options.lines} compact scroll={scroll} />
                : <span className="island-title">{expanded ? title : compactTitle}</span>}
            {expanded && <span className="island-artist">{subtitle}</span>}
          </span>
          {hasIndicator && <IslandMonitor options={options.monitor} compact visible={!expanded} />}
          {(expanded || !hasIndicator) && (
            <span className="island-signal" aria-hidden="true">
              {loading ? <LoaderCircle size={16} className="island-spinner" />
                : playing ? options.showWaveform ? <span className="island-bars"><i /><i /><i /><i /><i /></span> : null
                : status === "error" ? <RotateCw size={15} />
                : snapshot?.title ? <Pause size={14} fill="currentColor" />
                : idle ? null : <Music2 size={15} />}
            </span>
          )}
          {expanded && <ChevronUp size={16} aria-hidden="true" />}
        </button>
        {expanded && options.monitor.enabled && (
          <button type="button" className="island-page" aria-label={monitorLabel}
            onClick={() => resize(true, 0, monitoring ? "music" : "monitor")}>
            {monitoring ? <Music2 size={17} /> : <Activity size={17} />}
          </button>
        )}
        {expanded && (
          <button type="button" className="island-page" aria-label={pageLabel}
            onClick={() => resize(true, 0, calendar ? "music" : "calendar")}>
            {calendar ? <Music2 size={17} /> : <CalendarDays size={17} />}
          </button>
        )}
      </div>
      <div className="island-panel" hidden={!expanded}>
        {options.monitor.enabled && <IslandMonitor options={options.monitor} visible={expanded && monitoring} />}
        {expanded && <>
          {calendar && <IslandCalendar sundayFirst={options.sundayFirst} hour12={options.hour12} />}
          {!calendar && !monitoring && line?.current && (
            <Lyrics key={lyricKey} line={line} count={options.matchCompact ? options.lines : options.expandedLines}
              translation={options.showTranslation} scroll={scroll} />
          )}
          {!calendar && !monitoring && !live && snapshot?.title && (
            <Progress snapshot={snapshot} />
          )}
          <div className="island-actions">
            <button type="button" aria-label={mainLabel} title={mainLabel}
              onClick={() => run(islandAction("main"))}><Maximize2 size={16} /></button>
            <div className="island-transport">
              {!live && <button type="button" aria-label={tr("player.prev")} title={tr("player.prev")}
                disabled={!snapshot?.canSkip} onClick={() => run(islandAction("previous"))}>
                <SkipBack size={17} fill="currentColor" />
              </button>}
              <button type="button" className="island-toggle" aria-label={toggleLabel} title={toggleLabel}
                disabled={!snapshot?.canToggle} onClick={() => run(islandAction("toggle"))}>
                {status === "error" ? <RotateCw size={18} />
                  : playing ? <Pause size={18} fill="currentColor" /> : <Play size={18} fill="currentColor" />}
              </button>
              {!live && <button type="button" aria-label={tr("player.next")} title={tr("player.next")}
                disabled={!snapshot?.canSkip} onClick={() => run(islandAction("next"))}>
                <SkipForward size={17} fill="currentColor" />
              </button>}
            </div>
            <button type="button" aria-label={closeLabel} title={closeLabel}
              onClick={() => run(setIslandEnabled(false))}><X size={18} /></button>
          </div>
        </>}
      </div>
    </main>
  );
}
