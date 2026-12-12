import { useEffect, useRef, useState } from "react";
import { Download, RefreshCw, Sparkles } from "lucide-react";
import { Button, Modal } from "@/components/ui";
import {
  MAX_STYLE_CANDIDATES,
  SONG_STYLE_GROUP_ORDER,
  eqPresetForStyle,
  hasIdentifiedSongStyle,
  songStyleKeyOf,
  songStyleGroupLabel,
  validStyleCandidates,
  type SongStyleGroupId,
  type SongStyleSource,
} from "@/lib/song-style";
import { t, useT, type MessageKey } from "@/lib/i18n";
import { cn, errMsg } from "@/lib/utils";
import * as ipc from "@/services/ipc";
import { usePlayerStore } from "@/stores/player";
import { useSongStyleStore, waitingForStyleCache } from "@/stores/song-style";
import type { Track } from "@/types";

const SOURCE_LABEL_KEYS: Record<SongStyleSource, MessageKey> = {
  model: "songStyle.source.model",
  manual: "songStyle.source.manual",
  server: "songStyle.source.server",
  legacy: "songStyle.source.legacy",
};

function modelAttemptMessage(
  status: string | null | undefined,
  modelId: string | null | undefined,
  attemptedVersion: string | null | undefined,
  tr: typeof t,
): string | null {
  const modelName =
    modelId === "ced-tiny" ||
    attemptedVersion === "efe3a5cfad74e56598d855d055006903adc00e38"
      ? "CED-Tiny"
      : "Discogs-EffNet";
  switch (status) {
    case "labels-available":
      return tr("songStyle.attempt.labelsAvailable", { model: modelName });
    case "empty":
      return tr("songStyle.attempt.empty", { model: modelName });
    case "failed":
      return tr("songStyle.attempt.failed", { model: modelName });
    case "runtime-unavailable":
      return tr("songStyle.attempt.runtimeUnavailable");
    case "files-missing":
      return tr("songStyle.attempt.filesMissing");
    case "busy":
      return tr("songStyle.attempt.busy");
    case "not-installed":
      return tr("songStyle.attempt.notInstalled");
    case "setup-failed":
      return tr("songStyle.attempt.setupFailed");
    default:
      return null;
  }
}

export interface SongStyleBadgeProps {
  track: Track | null;
  interactive?: boolean;
  className?: string;
}

export function SongStyleBadge(props: SongStyleBadgeProps): React.JSX.Element | null {
  const { track, interactive = false, className } = props;
  const tr = useT();
  const [open, setOpen] = useState(false);
  const [modelStatus, setModelStatus] = useState<ipc.StyleModelStatus | null>(null);
  const [modelBusy, setModelBusy] = useState(false);
  const [modelError, setModelError] = useState<string | null>(null);
  const [modelNotice, setModelNotice] = useState<string | null>(null);

  const trackKey = songStyleKeyOf(track);
  const waitingForCache = usePlayerStore((player) => interactive && waitingForStyleCache(player.state, trackKey));
  const latestTrackKeyRef = useRef(trackKey);
  latestTrackKeyRef.current = trackKey;
  const latestTrackRef = useRef(track);
  latestTrackRef.current = track;
  const pendingAutoReanalyzeKeyRef = useRef<string | null>(null);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const record = useSongStyleStore((s) => (trackKey ? s.records[trackKey] ?? null : null));
  const styleAnalysisEnabled = useSongStyleStore((state) => state.styleAnalysisEnabled);
  const analyzing = useSongStyleStore(
    (state) =>
      trackKey.length > 0 &&
      (state.analyzingKey === trackKey || state.manualAnalyzingKey === trackKey),
  );
  const manualError = useSongStyleStore((state) =>
    state.manualError?.trackKey === trackKey ? state.manualError.message : null,
  );
  const setManualStyle = useSongStyleStore((s) => s.setManualStyle);
  const reanalyzeTrack = useSongStyleStore((s) => s.reanalyzeTrack);

  useEffect(() => {
    setOpen(false);
    setModelNotice(null);
    setModelError(null);
    pendingAutoReanalyzeKeyRef.current = null;
  }, [trackKey, styleAnalysisEnabled]);

  useEffect(() => {
    if (!open) return;
    let active = true;
    let unlisten: (() => void) | undefined;
    void ipc.styleModelStatus().then((status) => {
      if (active) setModelStatus(status);
    }).catch((error) => {
      if (active) setModelError(errMsg(error));
    });
    void ipc.onStyleModelProgress((status) => {
      if (!active) return;
      setModelStatus(status);
      const pendingKey = pendingAutoReanalyzeKeyRef.current;
      if (!pendingKey || status.downloading) return;
      pendingAutoReanalyzeKeyRef.current = null;
      if (pendingKey !== latestTrackKeyRef.current) return;
      if (!status.installed || !status.runtimeReady) {
        setModelError(status.error || t("songStyle.model.notReady"));
        return;
      }
      const targetTrack = latestTrackRef.current;
      if (!targetTrack) {
        setModelNotice(t("songStyle.model.readySelectTrack"));
        return;
      }
      void reanalyzeTrack(targetTrack)
        .then(() => {
          if (active && latestTrackKeyRef.current === pendingKey) {
            if (!waitingForStyleCache(usePlayerStore.getState().state, pendingKey)) setModelNotice(t("songStyle.model.readyReanalyzing"));
          }
        })
        .catch((error) => {
          if (active && latestTrackKeyRef.current === pendingKey) {
            setModelError(errMsg(error));
          }
        });
    }).then((stop) => {
      if (active) unlisten = stop;
      else stop();
    }).catch((error) => {
      if (active) setModelError(errMsg(error));
    });
    return () => {
      active = false;
      unlisten?.();
    };
  }, [open, reanalyzeTrack]);

  if (!styleAnalysisEnabled || !track || track.platform === "podcast" || track.platform === "broadcast") {
    return null;
  }

  const primaryStyle = record && hasIdentifiedSongStyle(record) ? record.style : null;
  const label = primaryStyle ? songStyleGroupLabel(primaryStyle) : tr("songStyle.unidentified");
  if (!interactive) {
    if (!record) return null;
    return (
      <span
        className={cn(
          "min-w-0 truncate text-2xs tabular-nums text-muted-foreground",
          className,
        )}
        title={tr("songStyle.badge.sourceTooltip", { label, source: tr(SOURCE_LABEL_KEYS[record.source]) })}
      >
        {label}
      </span>
    );
  }

  const badgeText = record
    ? label
    : analyzing
      ? tr("songStyle.badge.analyzing")
      : tr("songStyle.badge.identify");

  const activePresetName = primaryStyle ? eqPresetForStyle(primaryStyle).name : null;
  const otherCandidates = open && record && primaryStyle
    ? validStyleCandidates(record.candidates)
        .filter(candidate => candidate.value !== primaryStyle)
        .slice(0, MAX_STYLE_CANDIDATES - 1)
    : [];
  const modelDiagnostic = record?.modelAttemptStatus && !(primaryStyle && record.modelAttemptStatus === "labels-available")
    ? modelAttemptMessage(record.modelAttemptStatus, record.modelId, record.modelAttemptedVersion, tr)
    : null;

  const handleSelectStyle = (styleId: SongStyleGroupId): void => {
    void setManualStyle(track, styleId);
  };

  const handleReanalyze = (): void => {
    setModelError(null);
    setModelNotice(null);
    void reanalyzeTrack(track).catch((error) => setModelError(errMsg(error)));
  };

  const handleUseModel = async (): Promise<void> => {
    if (modelBusy || modelStatus?.downloading) return;
    const startedTrackKey = trackKey;
    setModelBusy(true);
    setModelError(null);
    setModelNotice(null);
    try {
      const status = await ipc.styleModelStatus();
      const installed = status.installed && status.runtimeReady
        ? (status.modelLoaded === false && typeof ipc.styleModelVerify === "function"
            ? await ipc.styleModelVerify()
            : status)
        : await ipc.styleModelInstall();
      const ready =
        !installed.downloading &&
        installed.installed &&
        installed.runtimeReady &&
        installed.modelLoaded === false &&
        typeof ipc.styleModelVerify === "function"
          ? await ipc.styleModelVerify()
          : installed;
      if (!mountedRef.current) return;
      setModelStatus(ready);
      if (latestTrackKeyRef.current !== startedTrackKey) return;
      if (ready.downloading) {
        pendingAutoReanalyzeKeyRef.current = startedTrackKey;
        setModelNotice(t("songStyle.model.downloadingNotice"));
        return;
      }
      if (!ready.installed || !ready.runtimeReady || ready.modelLoaded === false) {
        throw new Error(ready.error || t("songStyle.model.notReady"));
      }
      await reanalyzeTrack(track);
      if (!mountedRef.current || latestTrackKeyRef.current !== startedTrackKey) return;
      if (!waitingForStyleCache(usePlayerStore.getState().state, startedTrackKey)) setModelNotice(t("songStyle.model.readyReanalyzing"));
    } catch (error) {
      if (mountedRef.current && latestTrackKeyRef.current === startedTrackKey) {
        setModelError(errMsg(error));
      }
    } finally {
      if (mountedRef.current) setModelBusy(false);
    }
  };

  const modelDownloading = modelStatus?.downloading === true;
  const modelReady = modelStatus?.installed && modelStatus.runtimeReady;
  const visibleModelError = modelError ?? manualError ?? (!modelDownloading ? modelStatus?.error ?? null : null);
  const modelPercent = modelStatus && modelStatus.totalBytes > 0
    ? Math.min(100, Math.round(modelStatus.progressBytes / modelStatus.totalBytes * 100))
    : 0;

  return (
    <>
      <Button
        variant="outline"
        size="xs"
        shape="pill"
        onClick={() => setOpen(true)}
        className={cn(
          "h-auto gap-1 border-border/60 bg-foreground/[0.04] py-0.5 tabular-nums text-foreground/85 hover:bg-foreground/[0.09]",
          analyzing && "animate-pulse",
          className,
        )}
        title={tr("songStyle.badge.tooltip")}
      >
        <Sparkles className="h-3 w-3 shrink-0 text-primary" aria-hidden />
        <span>{badgeText}</span>
      </Button>

      {open && (
        <Modal
          open={open}
          onClose={() => setOpen(false)}
          size="wide"
          title={tr("songStyle.dialog.title")}
          description={<span className="block truncate">{track.title} · {track.singer}</span>}
          icon={<Sparkles className="h-4 w-4" aria-hidden />}
          closeLabel={tr("songStyle.dialog.close")}
          footer={
            <Button
              variant="outline"
              onClick={handleReanalyze}
              disabled={waitingForCache || analyzing || modelBusy || modelDownloading}
            >
              <RefreshCw className={cn("h-3.5 w-3.5", analyzing && "animate-spin")} aria-hidden />
              {analyzing ? tr("songStyle.dialog.analyzing") : tr("songStyle.dialog.reanalyze")}
            </Button>
          }
        >
          {record?.modelId !== "discogs-effnet" && (
            <div className="rounded-xl border border-primary/15 bg-primary/[0.04] p-3.5">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="min-w-0 flex-1 basis-48">
                  <p className="text-xs font-medium">{tr("songStyle.model.title")}</p>
                  <p className="mt-1 text-2xs leading-relaxed text-muted-foreground">
                    {tr("songStyle.model.desc")}
                    {!modelReady && tr("songStyle.model.sizeHint")}
                    {tr("songStyle.model.licenseHint")}
                  </p>
                </div>
                <Button
                  variant="primary"
                  disabled={modelBusy || modelDownloading || analyzing || (modelReady && waitingForCache)}
                  onClick={() => void handleUseModel()}
                >
                  {modelBusy || modelDownloading
                    ? <RefreshCw className="h-3.5 w-3.5 animate-spin" aria-hidden />
                    : <Download className="h-3.5 w-3.5" aria-hidden />}
                  {modelDownloading ? tr("songStyle.model.downloadingProgress", { percent: modelPercent })
                    : modelBusy ? tr("songStyle.model.applying")
                    : modelReady ? tr("songStyle.model.applyAndReanalyze") : tr("songStyle.model.downloadAndApply")}
                </Button>
              </div>
              {modelDownloading && (
                <div className="mt-3 flex items-center gap-3">
                  <div role="progressbar" aria-label={tr("songStyle.model.progressAria")} aria-valuemin={0} aria-valuemax={100} aria-valuenow={modelPercent} className="h-1.5 flex-1 overflow-hidden rounded-full bg-primary/10">
                    <div className="h-full rounded-full bg-primary" style={{ width: `${modelPercent}%` }} />
                  </div>
                  <Button variant="ghost" size="xs" onClick={() => void ipc.styleModelCancel().catch((error) => setModelError(errMsg(error)))}>
                    {tr("songStyle.model.cancelDownload")}
                  </Button>
                </div>
              )}
            </div>
          )}
          {visibleModelError && <p role="alert" className="mt-2 text-xs text-destructive">{visibleModelError}</p>}
          {modelNotice && <p role="status" className="mt-2 text-xs text-muted-foreground">{modelNotice}</p>}

          {record ? (
            <div className="mt-4 space-y-3 rounded-xl border border-border/60 bg-foreground/[0.025] p-3.5">
              <div className="flex flex-wrap items-center gap-2 text-xs">
                <span className="rounded-md bg-primary/15 px-2 py-0.5 font-semibold text-primary">{label}</span>
                <span className="rounded-md bg-secondary/70 px-2 py-0.5 text-muted-foreground">
                  {tr("songStyle.dialog.source", { source: tr(SOURCE_LABEL_KEYS[record.source]) })}
                </span>
                <span className="rounded-md bg-secondary/70 px-2 py-0.5 tabular-nums text-muted-foreground">
                  {tr("songStyle.dialog.confidence", { percent: Math.round(record.confidence * 100) })}
                </span>
                {activePresetName && (
                  <span className="rounded-md bg-secondary/70 px-2 py-0.5 text-muted-foreground">
                    {tr("songStyle.dialog.eqPreset", { preset: activePresetName })}
                  </span>
                )}
              </div>
              {modelDiagnostic && <p className="text-xs leading-relaxed text-muted-foreground">{modelDiagnostic}</p>}
              {otherCandidates.length > 0 && (
                <div className="flex flex-wrap items-center gap-1.5 text-2xs text-muted-foreground">
                  <span>{tr("songStyle.dialog.candidates")}</span>
                  {otherCandidates.map((candidate) => (
                    <span key={candidate.value} className="rounded bg-secondary/60 px-1.5 py-0.5 tabular-nums">
                      {songStyleGroupLabel(candidate.value)} {Math.round(candidate.score * 100)}%
                    </span>
                  ))}
                </div>
              )}
            </div>
          ) : (
            <div className="mt-4 rounded-xl border border-border/60 bg-foreground/[0.025] px-3.5 py-3 text-xs text-muted-foreground">
              {waitingForCache ? tr("songStyle.dialog.waitingForCache") : analyzing
                ? tr("songStyle.dialog.analyzingHint") : tr("songStyle.dialog.unidentifiedHint")}
            </div>
          )}
          <div className="mb-2 mt-4 flex flex-wrap items-center justify-between gap-1 text-xs">
            <span className="font-medium text-foreground">{tr("songStyle.dialog.manualTitle")}</span>
            <span className="text-2xs text-muted-foreground">{tr("songStyle.dialog.manualHint")}</span>
          </div>
          <div className="grid grid-cols-2 gap-1.5 rounded-lg border border-border/60 bg-foreground/[0.02] p-1.5 sm:grid-cols-3">
            {SONG_STYLE_GROUP_ORDER.map((styleId) => (
              <Button
                key={styleId}
                variant="choice"
                selected={primaryStyle === styleId}
                onClick={() => handleSelectStyle(styleId)}
              >
                {songStyleGroupLabel(styleId)}
              </Button>
            ))}
          </div>
        </Modal>
      )}
    </>
  );
}
