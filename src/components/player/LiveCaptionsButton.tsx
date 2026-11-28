import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { Captions, Settings, Square, X } from "lucide-react";
import { useNavigate } from "@tanstack/react-router";
import { useAiSettingsStore } from "@/stores/aiSettings";
import { IconButton } from "@/components/common/IconButton";
import { Modal } from "@/components/ui/modal";
import { Button } from "@/components/ui/button";
import { Select } from "@/components/ui/form";
import { useLiveCaptionStore } from "@/stores/liveSubtitles";
import { usePlayerStore } from "@/stores/player";
import type { LiveError, LiveModel, LiveState, LiveWindow } from "@/services/liveSubtitles";
import { errMsg } from "@/lib/utils";
import { useT } from "@/lib/i18n";
import { whisperStatus } from "@/services/podcastSubtitles";
import { useBroadcastCaptions } from "@/hooks/useBroadcastCaptions";

export function LiveCaptionsTrigger(): React.JSX.Element {
  const tr = useT();
  const open = useLiveCaptionStore(s => s.panelOpen);
  const active = useLiveCaptionStore(s => Boolean(s.session?.active) || s.broadcastEnabled);
  return <IconButton label={tr("settings.ai.subtitleLiveCaptions")} size="md" hover="secondary" ariaHasPopup="dialog" ariaExpanded={open}
    className={active ? "text-primary" : ""} onClick={() => useLiveCaptionStore.getState().setPanelOpen(true)}><Captions aria-hidden /></IconButton>;
}

/** Always mounted in the main window so collapsing controls keeps captions visible. */
export function LiveCaptionsButton({ trigger = true }: { trigger?: boolean }): React.JSX.Element {
  const tr = useT();
  const open = useLiveCaptionStore(s => s.panelOpen);
  const setOpen = useLiveCaptionStore(s => s.setPanelOpen);
  useBroadcastCaptions();
  const [ready, setReady] = useState(false);
  const [whisperReady, setWhisperReady] = useState(false);
  const [modelsLoading, setModelsLoading] = useState(false);
  const [connectionError, setConnectionError] = useState("");
  const store = useLiveCaptionStore();
  const navigate = useNavigate();
  const tail = useRef<HTMLDivElement>(null);
  const [following, setFollowing] = useState(true);
  useEffect(() => {
    let disposed = false;
    const off: UnlistenFn[] = [];
    const register = async <T,>(name: string, handle: (value: T) => void): Promise<void> => {
      const unlisten = await listen<T>(name, e => { if (!disposed) handle(e.payload); });
      if (disposed) unlisten(); else off.push(unlisten);
    };
    void Promise.all([
      register<LiveWindow>("live-subtitles-window", e => useLiveCaptionStore.getState().window(e)),
      register<LiveError>("live-subtitles-error", e => useLiveCaptionStore.getState().failure(e)),
      register<LiveState>("live-subtitles-state", e => useLiveCaptionStore.getState().state(e)),
      register<LiveModel>("live-subtitles-model-progress", e => useLiveCaptionStore.getState().modelProgress(e)),
    ]).then(() => { if (!disposed) setReady(true); }).catch(e => { if (!disposed) setConnectionError(errMsg(e)); });
    const unsubscribe = usePlayerStore.subscribe((next, previous) => {
      if (useLiveCaptionStore.getState().broadcastState !== "idle") return;
      if (next.state?.trackId !== previous.state?.trackId || next.state?.sourceId !== previous.state?.sourceId) void useLiveCaptionStore.getState().stop();
    });
    return () => { disposed = true; off.forEach(fn => fn()); unsubscribe(); void useLiveCaptionStore.getState().stop(); };
  }, []);
  useEffect(() => {
    if (!open) return;
    let closed = false;
    setWhisperReady(false);
    setModelsLoading(true);
    void Promise.allSettled([useLiveCaptionStore.getState().load(), whisperStatus()]).then(([ , whisper]) => {
      if (!closed && whisper.status === "fulfilled") setWhisperReady(whisper.value.ready);
      if (!closed) setModelsLoading(false);
    });
    return () => { closed = true; };
  }, [open]);
  useEffect(() => {
    if (following) tail.current?.scrollIntoView?.({ block: "end", behavior: "auto" });
  }, [store.lastWindow, open, following]);
  const active = Boolean(store.session?.active);
  const busy = active || store.starting || store.broadcastEnabled;
  const latest = store.latestText;
  const model = store.model;
  const senseVoiceReady = model?.installed === true && model.engineReady;
  const engineReady = store.enginePreference === "sensevoice" ? senseVoiceReady : store.enginePreference === "whisper" ? whisperReady : senseVoiceReady || whisperReady;
  const engineMissingMessage = store.enginePreference === "sensevoice" ? tr("settings.ai.subtitleSenseVoiceSelectedMissing") : store.enginePreference === "whisper" ? tr("settings.ai.subtitleWhisperSelectedMissing") : tr("settings.ai.subtitleBothLiveEnginesMissing");
  const progress = model?.totalBytes ? Math.min(100, Math.round(model.progressBytes / model.totalBytes * 100)) : null;
  const captionStatus = store.starting ? tr("settings.ai.subtitleLiveCaptionsLoading") : active ? tr("settings.ai.subtitleLiveCaptionsListening") : tr("settings.ai.subtitleLiveCaptionsEmpty");
  const computeStatus = store.computeMs === null ? "" : tr("settings.ai.subtitleLiveCaptionsCompute", { seconds: (store.computeMs / 1000).toFixed(1) }) + (store.droppedMs > 0 ? tr("settings.ai.subtitleLiveCaptionsDropped") : "");
  const stop = (): void => { void store.stop(); };
  const openPanel = (): void => { setModelsLoading(true); setFollowing(true); setOpen(true); };

  return <>
    {trigger ? <LiveCaptionsTrigger /> : null}
    <Modal open={open} onClose={() => setOpen(false)} title={tr("settings.ai.subtitleLiveCaptions")} closeLabel={tr("settings.ai.subtitleLiveCaptionsClosePanel")} size="wide"
      description={tr("settings.ai.subtitleLiveCaptionsDescription")} icon={<Captions className="h-5 w-5" />}
      footer={<>
        {busy ? <Button onClick={stop} icon={<Square className="h-4 w-4" />}>{tr("settings.ai.subtitleLiveCaptionsStop")}</Button> : (
          <Button variant="primary" disabled={!ready || modelsLoading || !engineReady || store.installing} onClick={() => void store.start()}>{tr("settings.ai.subtitleLiveCaptionsStart")}</Button>
        )}
        <Button onClick={() => setOpen(false)}>{tr("settings.ai.subtitleLiveCaptionsClose")}</Button>
      </>}>
      <div className="space-y-4">
        <div className="flex items-center justify-between gap-4">
          <label htmlFor="live-caption-language" className="text-sm">{tr("settings.ai.subtitleLiveCaptionsLanguage")}</label>
          <Select id="live-caption-language" value={store.language} disabled={busy} onChange={e => store.setLanguage(e.target.value)}
            controlSize="md" wrapperClassName="w-36">
            <option value="">{tr("settings.ai.subtitleLiveCaptionsAutoLanguage")}</option><option value="zh">{tr("locale.zh")}</option><option value="en">{tr("locale.en")}</option>
            <option value="ja">{tr("settings.ai.subtitleLiveCaptionsJapanese")}</option><option value="ko">{tr("settings.ai.subtitleLiveCaptionsKorean")}</option><option value="yue">{tr("settings.ai.subtitleLiveCaptionsCantonese")}</option>
          </Select>
        </div>
        {!modelsLoading && !engineReady ? <div className="space-y-3 rounded-lg border border-border bg-secondary/40 p-4">
          <p className="text-sm font-medium">{engineMissingMessage}</p>
          <p className="text-xs leading-relaxed text-muted-foreground">{tr("settings.ai.subtitleMissingModelHint")}</p>
          {store.installing ? <p className="text-xs" role="status">{tr("settings.ai.subtitleSenseVoiceInstalling")}{progress === null ? "" : " · " + progress + "%"}</p> : null}
          <Button onClick={() => {
            useAiSettingsStore.getState().setTab("subtitle");
            setOpen(false);
            void navigate({ to: "/settings/$section", params: { section: "ai" } });
          }} icon={<Settings className="h-4 w-4" />}>{tr("settings.ai.manageSubtitleModels")}</Button>
        </div> : null}
        {store.error || connectionError ? <p className="break-words text-sm text-destructive" role="alert">{store.error || connectionError}</p> : null}
        <div className="max-h-60 min-h-28 overflow-y-auto rounded-lg border border-border p-4" aria-label={tr("settings.ai.subtitleLiveCaptionsHistory")}
          onScroll={e => {
            const el = e.currentTarget;
            setFollowing(el.scrollHeight - el.scrollTop - el.clientHeight < 32);
          }}>
          {store.captions.length ? store.captions.map((c, i) => <p key={c.key} className={"mb-3 break-words text-sm leading-relaxed " + (i === store.captions.length - 1 ? "text-foreground" : "text-muted-foreground")}>{c.text}</p>) : <p className="text-sm leading-relaxed text-muted-foreground" role="status">{captionStatus}</p>}
          <div ref={tail} />
        </div>
        {!following ? <Button onClick={() => setFollowing(true)}>{tr("settings.ai.subtitleLiveCaptionsFollow")}</Button> : null}
        {store.computeMs !== null ? <p className="text-xs text-muted-foreground">{computeStatus}</p> : null}
      </div>
    </Modal>
    {active && !open && store.broadcastState === "idle" ? createPortal(<div className="fixed inset-x-4 bottom-28 z-40 mx-auto flex max-w-3xl items-center gap-3 rounded-xl border border-border bg-card/95 px-4 py-3 text-card-foreground shadow-overlay" aria-label={tr("settings.ai.subtitleLiveCaptionsOverlay")}>
      <button type="button" aria-label={tr("settings.ai.subtitleLiveCaptionsExpand")} className="min-w-0 flex-1 text-left text-sm leading-relaxed" onClick={openPanel}>
        <span role="status" aria-live="polite">{latest || tr("settings.ai.subtitleLiveCaptionsOverlayListening")}</span>
      </button>
      <IconButton label={tr("settings.ai.subtitleLiveCaptionsStopOverlay")} onClick={stop} size="md"><X aria-hidden /></IconButton>
    </div>, document.body) : null}
  </>;
}
