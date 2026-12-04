import { useCallback, useEffect, useRef, useState } from "react";
import { useNavigate } from "@tanstack/react-router";
import { Mic, Music2, Search, Square } from "lucide-react";
import { IconButton } from "@/components/common/IconButton";
import { PageContainer } from "@/components/layout/PageContainer";
import { Button } from "@/components/ui/button";
import { useT } from "@/lib/i18n";
import { qtresCoverUrl } from "@/lib/lrc";
import { cn } from "@/lib/utils";
import { cancelRecognition, onRecognitionProgress, PlaybackAudioUnavailableError, recognizeSong, type RecognizedSong, type RecognitionProgress } from "@/services/songRecognition";
import { useBroadcastStore } from "@/stores/broadcast";
import { usePlayerStore } from "@/stores/player";

type RecognitionInput = "mic" | "music" | "broadcast";
interface RecognitionSession { requestId: string; source: RecognitionInput }
type View =
  | { phase: "idle" }
  | { phase: "listening"; source: RecognitionInput; stage: "listening" | RecognitionProgress["phase"] }
  | { phase: "empty" }
  | { phase: "error"; message: string }
  | { phase: "result"; song: RecognizedSong };

export function SongRecognitionPage(): React.JSX.Element {
  const navigate = useNavigate();
  const t = useT();
  const [view, setView] = useState<View>({ phase: "idle" });
  const [elapsed, setElapsed] = useState(0);
  const active = useRef<RecognitionSession | null>(null);
  const timer = useRef<ReturnType<typeof setInterval> | null>(null);
  const clearTimer = useCallback(() => {
    if (timer.current !== null) clearInterval(timer.current);
    timer.current = null;
  }, []);
  const stop = useCallback(() => {
    const session = active.current;
    active.current = null;
    clearTimer();
    if (session !== null) void cancelRecognition(session.requestId).catch(() => {});
  }, [clearTimer]);
  const cancel = useCallback(() => {
    stop();
    setView({ phase: "idle" });
    setElapsed(0);
  }, [stop]);
  useEffect(() => stop, [stop]);
  useEffect(() => {
    let disposed = false;
    let unsubscribe: (() => void) | undefined;
    void onRecognitionProgress((progress) => {
      if (disposed || active.current?.requestId !== progress.requestId) return;
      setView((previous) => active.current?.requestId === progress.requestId && previous.phase === "listening"
        ? { ...previous, stage: progress.phase } : previous);
    }).then((stopListening) => {
      if (disposed) stopListening();
      else unsubscribe = stopListening;
    }).catch(() => {});
    return () => { disposed = true; unsubscribe?.(); };
  }, []);
  useEffect(() => {
    const onVisibility = (): void => {
      if (document.hidden && active.current !== null) cancel();
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, [cancel]);
  useEffect(() => usePlayerStore.subscribe((next, previous) => {
    const session = active.current;
    if (!session || session.source === "mic") return;
    if (session.source === "music") {
      if (next.state?.trackId !== previous.state?.trackId || next.state?.sourceId !== previous.state?.sourceId
        || (next.state?.status !== previous.state?.status && next.state?.status !== "playing")) cancel();
    } else if (next.state?.status !== previous.state?.status && next.state?.status === "playing") cancel();
  }), [cancel]);
  useEffect(() => useBroadcastStore.subscribe((next, previous) => {
    const session = active.current;
    if (!session || session.source === "mic") return;
    if (session.source === "broadcast") {
      if (next.status.stationId !== previous.status.stationId
        || next.status.lineName !== previous.status.lineName
        || (next.status.state !== previous.status.state && next.status.state !== "playing")) cancel();
    } else if (next.status.state !== previous.status.state && next.status.state === "playing") cancel();
  }), [cancel]);

  const start = async (): Promise<void> => {
    if (active.current !== null) return;
    const session: RecognitionSession = {
      requestId: crypto.randomUUID(),
      source: useBroadcastStore.getState().status.state === "playing" ? "broadcast"
        : usePlayerStore.getState().state?.status === "playing" ? "music" : "mic",
    };
    active.current = session;
    setElapsed(0);
    setView({ phase: "listening", source: session.source, stage: "listening" });
    const startedAt = Date.now();
    timer.current = setInterval(() => {
      if (active.current !== session) return;
      const seconds = Math.floor((Date.now() - startedAt) / 1000);
      setElapsed(seconds);
      if (seconds >= 55) {
        stop();
        setView({ phase: "error", message: t("recognition.timeout") });
      }
    }, 1000);
    try {
      let song: RecognizedSong | null;
      try {
        song = await recognizeSong(session.requestId, session.source === "mic" ? "mic" : "playback");
      } catch (error) {
        if (active.current !== session) return;
        if (session.source === "mic" || !(error instanceof PlaybackAudioUnavailableError)) throw error;
        session.requestId = crypto.randomUUID();
        session.source = "mic";
        setView({ phase: "listening", source: "mic", stage: "listening" });
        song = await recognizeSong(session.requestId, "mic");
      }
      if (active.current !== session) return;
      setView(song ? { phase: "result", song } : { phase: "empty" });
    } catch (error) {
      if (active.current !== session) return;
      setView({ phase: "error", message: error instanceof Error ? error.message : String(error) });
    } finally {
      if (active.current === session) {
        active.current = null;
        clearTimer();
      }
    }
  };
  const busy = view.phase === "listening";
  const song = view.phase === "result" ? view.song : null;
  const status = view.phase === "listening" ? t(view.stage === "matching" ? "recognition.matching"
    : view.stage === "retrying" ? "recognition.continuing" : "recognition.listening") : song ? t("recognition.found")
    : view.phase === "empty" ? t("recognition.empty") : view.phase === "error" ? t("recognition.failed")
    : t("recognition.ready");
  const hint = view.phase === "empty" ? t("recognition.emptyHint")
    : view.phase === "listening" ? t(view.source === "mic" ? "recognition.listeningMic" : "recognition.listeningPlayback")
    : t("recognition.autoHint");

  return (
    <PageContainer title={t("recognition.title")}>
      <div className="mx-auto grid min-h-full w-full max-w-5xl items-center gap-6 py-4 @min-[40rem]/workspace:grid-cols-[minmax(0,1fr)_minmax(0,1.1fr)] @min-[56rem]/workspace:gap-12">
        <div className="relative flex aspect-square w-full max-w-[min(20rem,48vh)] items-center justify-center justify-self-center">
          <div aria-hidden className={cn("pointer-events-none absolute inset-0 rounded-full border border-border/50", busy && "border-primary/20")} />
          <div aria-hidden className={cn("pointer-events-none absolute inset-[10%] rounded-full border border-border/70", busy && "border-primary/30")} />
          <div aria-hidden className={cn("pointer-events-none absolute inset-[20%] rounded-full bg-primary/5", busy && "motion-safe:animate-pulse bg-primary/10")} />
          <IconButton label={busy ? t("recognition.cancelMic") : t("recognition.startMic")} variant="primary" size="lg"
            className="relative h-[44%] w-[44%] rounded-full shadow-raised focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-4 focus-visible:ring-offset-background [&_svg]:h-[38%] [&_svg]:w-[38%]"
            onClick={() => { if (busy) cancel(); else void start(); }}>
            {busy ? <Square aria-hidden /> : <Mic aria-hidden strokeWidth={1.7} />}
          </IconButton>
        </div>
        <div className="w-full min-w-0 max-w-md justify-self-center text-left">
          <div role="status" aria-live="polite">
            <h2 className="text-xl font-semibold">{status}</h2>
            {view.phase === "error" ? <p className="mt-3 max-h-28 overflow-y-auto break-words text-sm leading-relaxed text-destructive" role="alert">{view.message}</p>
              : !song ? <p className="mt-3 text-sm leading-relaxed text-muted-foreground">{hint}</p> : null}
          </div>
          {busy ? <p className="mt-3 text-sm tabular-nums text-muted-foreground">{t("recognition.elapsed", { seconds: elapsed })}</p> : null}
          {song ? (
            <div className="mt-5 flex w-full items-center gap-4 rounded-xl bg-secondary/60 p-4">
              {song.coverUrl ? <img src={qtresCoverUrl(song.coverUrl) ?? undefined} alt="" className="h-16 w-16 shrink-0 rounded-lg object-cover" />
                : <div className="flex h-16 w-16 shrink-0 items-center justify-center rounded-lg bg-background"><Music2 className="h-7 w-7 text-muted-foreground" aria-hidden /></div>}
              <div className="min-w-0">
                <p className="line-clamp-2 break-words text-base font-semibold" title={song.title}>{song.title}</p>
                {song.artist ? <p className="mt-1 truncate text-sm text-muted-foreground" title={song.artist}>{song.artist}</p> : null}
                {song.album ? <p className="mt-1 truncate text-xs text-muted-foreground" title={song.album}>{song.album}</p> : null}
              </div>
            </div>
          ) : null}
          <div className="mt-6 flex flex-wrap items-center gap-3">
            {busy ? <Button size="lg" shape="pill" variant="outline" onClick={cancel}>{t("recognition.cancel")}</Button> : (
              <>
                {song ? <Button size="lg" shape="pill" variant="primary" icon={<Search className="h-4 w-4" />} onClick={() => {
                  void navigate({ to: "/search", search: { q: [song.title, song.artist].filter(Boolean).join(" "), type: "song" } });
                }}>{t("recognition.search")}</Button> : null}
                <Button size="lg" shape="pill" variant={song ? "outline" : "primary"} onClick={() => void start()}>
                  {view.phase === "idle" ? t("recognition.start") : t("recognition.retry")}
                </Button>
              </>
            )}
          </div>
          <p className="mt-4 text-xs leading-relaxed text-muted-foreground">{t("recognition.sampleHint")}</p>
        </div>
      </div>
    </PageContainer>
  );
}
