import { useEffect, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { ChevronUp, LoaderCircle, Maximize2, Music2, Pause, Play, Radio, RotateCw, SkipBack, SkipForward, X } from "lucide-react";
import { useTauriEvent } from "@/hooks/useTauriEvent";
import { useLocaleStore, useT } from "@/lib/i18n";
import { formatTime } from "@/lib/lrc";
import { islandAction, setIslandEnabled, setIslandExpanded, type IslandLyric, type IslandSnapshot } from "@/services/island";
import type { PositionChanged } from "@/types";
import "./dynamic-island.css";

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

export function DynamicIsland() {
  const tr = useT();
  const [snapshot, setSnapshot] = useState<IslandSnapshot | null>(null);
  const [lyric, setLyric] = useState<IslandLyric | null>(null);
  useTauriEvent<IslandLyric | null>("island-lyric", ({ payload }) => setLyric(payload));
  const [expanded, setExpanded] = useState(false);
  const [failed, setFailed] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  const request = useRef(0);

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
  const line = !live && (snapshot?.status === "playing" || snapshot?.status === "paused") ? lyric : null;
  const hasLyrics = !!line?.current;
  const sizedForLyrics = useRef(false);
  useEffect(() => {
    if (!expanded || sizedForLyrics.current === hasLyrics) return;
    sizedForLyrics.current = hasLyrics;
    void setIslandExpanded(true, hasLyrics).catch(() => setFailed(true));
  }, [expanded, hasLyrics]);

  function resize(next: boolean, delay = 0) {
    window.clearTimeout(timer.current);
    const id = ++request.current;
    const apply = () => {
      const showLyrics = next && hasLyrics;
      void setIslandExpanded(next, showLyrics).then(() => {
        if (id !== request.current) return;
        sizedForLyrics.current = showLyrics;
        setExpanded(next);
        if (next) run(islandAction("ready"));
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

  return (
    <main
      className="island"
      aria-label={tr("settings.general.island.title")}
      data-expanded={expanded}
      data-motion={snapshot?.reduceMotion ? "off" : "on"}
      onMouseEnter={() => {
        window.clearTimeout(timer.current);
        if (!expanded) resize(true, 180);
      }}
      onMouseLeave={() => resize(false, 320)}
      onKeyDown={event => {
        if (event.key === "Escape") {
          event.preventDefault();
          resize(false);
          event.currentTarget.querySelector("button")?.focus();
        }
      }}
      onBlur={event => {
        if (!event.currentTarget.contains(event.relatedTarget)) resize(false, 180);
      }}
    >
      <button type="button" className="island-summary" aria-label={expandLabel}
        aria-expanded={expanded} title={title + " · " + subtitle}
        onClick={() => resize(!expanded)}>
        <Cover key={snapshot?.cover} src={snapshot?.cover ?? null} live={live} />
        <span className="island-text" aria-live="polite">
          {!expanded && playing && line?.current
            ? <span className="island-title island-now" key={line.current}>{line.current}</span>
            : <span className="island-title">{title}</span>}
          {expanded && <span className="island-artist">{subtitle}</span>}
        </span>
        <span className="island-signal" aria-hidden="true">
          {loading ? <LoaderCircle size={16} className="island-spinner" />
            : playing ? <span className="island-bars"><i /><i /><i /><i /><i /></span>
            : status === "error" ? <RotateCw size={15} />
            : snapshot?.title ? <Pause size={14} fill="currentColor" />
            : <Music2 size={15} />}
        </span>
        {expanded && <ChevronUp size={16} aria-hidden="true" />}
      </button>
      {expanded && (
        <div className="island-panel">
          {line?.current && (
            <div className="island-lyrics" key={line.current}>
              <span>{line.previous}</span>
              <strong title={line.current}>{line.current}</strong>
              {line.translation && <span className="island-translation" title={line.translation}>{line.translation}</span>}
              <span>{line.next}</span>
            </div>
          )}
          {!live && snapshot?.title && (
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
        </div>
      )}
    </main>
  );
}
