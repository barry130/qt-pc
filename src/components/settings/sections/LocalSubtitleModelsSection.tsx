import { useCallback, useEffect, useId, useState } from "react";
import { Button, Input, Select } from "@/components/ui";
import { ConfirmDialog } from "@/components/ui/modal";
import { DirPicker, SettingRow } from "@/components/settings/controls";
import { WhisperDownload } from "@/components/podcast/WhisperDownload";
import { pickWhisperFile, whisperStatus, type OfflineStatus } from "@/services/podcastSubtitles";
import { liveModelCancel, liveModelInstall, liveModelPickEngine, liveModelResetEngine, liveModelStatus, liveModelUninstall, liveSubtitleEnginePreference, type LiveModel, type LiveSubtitleEngine } from "@/services/liveSubtitles";
import { chooseSubtitleModelDirectory, subtitleModelDirectory } from "@/services/ipc";
import { errMsg } from "@/lib/utils";
import { useLiveCaptionStore } from "@/stores/liveSubtitles";
import { useT } from "@/lib/i18n";
import { Captions, Mic2, Radio } from "lucide-react";
import { SettingsGroup } from "../SettingsSurface";

function ModelPathRow(props: {
  label: string;
  value?: string;
  placeholder: string;
  children: React.ReactNode;
}): React.JSX.Element {
  const id = useId();
  return (
    <SettingRow
      title={<label htmlFor={id}>{props.label}</label>}
      controlClassName="min-w-[min(100%,15rem)] max-w-md flex-[2_1_16rem]"
    >
      <div className="flex flex-wrap items-center justify-end gap-2">
        <Input className="min-w-[min(100%,10rem)] flex-1" readOnly id={id} value={props.value ?? ""} title={props.value} placeholder={props.placeholder} />
        {props.children}
      </div>
    </SettingRow>
  );
}

export function LocalSubtitleModelsSection(): React.JSX.Element {
  const tr = useT();
  const liveSessionActive = useLiveCaptionStore((state) => state.session?.active === true);
  const [offline, setOffline] = useState<OfflineStatus | null>(null);
  const [live, setLive] = useState<LiveModel | null>(null);
  const [liveEngine, setLiveEngine] = useState<LiveSubtitleEngine>("auto");
  const [savingLiveEngine, setSavingLiveEngine] = useState(false);
  const [directory, setDirectory] = useState("");
  const [loadingDirectory, setLoadingDirectory] = useState(true);
  const [directoryBusy, setDirectoryBusy] = useState(false);
  const [picking, setPicking] = useState(false);
  const [whisperBusy, setWhisperBusy] = useState(false);
  const [liveStarting, setLiveStarting] = useState(false);
  const [liveCancelling, setLiveCancelling] = useState(false);
  const [livePickingEngine, setLivePickingEngine] = useState(false);
  const [liveRemoving, setLiveRemoving] = useState(false);
  const [confirmUninstallLive, setConfirmUninstallLive] = useState(false);
  const [error, setError] = useState("");

  const refreshWhisper = useCallback(async (): Promise<void> => {
    setOffline(await whisperStatus());
  }, []);
  const onWhisperBusy = useCallback((busy: boolean): void => setWhisperBusy(busy), []);

  useEffect(() => {
    let disposed = false;
    void Promise.allSettled([whisperStatus(), liveModelStatus(), subtitleModelDirectory(), liveSubtitleEnginePreference()]).then((results) => {
      if (disposed) return;
      const [whisper, senseVoice, folder, engine] = results;
      if (whisper.status === "fulfilled") setOffline(whisper.value);
      else setError(errMsg(whisper.reason));
      if (senseVoice.status === "fulfilled") setLive(senseVoice.value);
      else setError(errMsg(senseVoice.reason));
      if (folder.status === "fulfilled") setDirectory(folder.value);
      else setError(tr("settings.ai.subtitleDirectoryLoadFailed", { message: errMsg(folder.reason) }));
      if (engine.status === "fulfilled") setLiveEngine(engine.value);
      else setError(errMsg(engine.reason));
      setLoadingDirectory(false);
    });
    return () => { disposed = true; };
  }, [tr]);

  useEffect(() => {
    if (!live?.downloading && !liveStarting) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async (): Promise<void> => {
      try {
        const status = await liveModelStatus();
        if (disposed) return;
        setLive(status);
        if (status.downloading) timer = setTimeout(() => void poll(), 700);
        else { setLiveStarting(false); setLiveCancelling(false); }
      } catch (reason) {
        if (!disposed) setError(errMsg(reason));
        if (!disposed) timer = setTimeout(() => void poll(), 1200);
      }
    };
    timer = setTimeout(() => void poll(), 500);
    return () => { disposed = true; clearTimeout(timer); };
  }, [live?.downloading, liveStarting]);

  const chooseDirectory = async (reset: boolean): Promise<void> => {
    setDirectoryBusy(true);
    setError("");
    try {
      const selected = await chooseSubtitleModelDirectory(reset);
      if (selected) {
        setDirectory(selected);
        const [whisper, senseVoice] = await Promise.allSettled([whisperStatus(), liveModelStatus()]);
        if (whisper.status === "fulfilled") setOffline(whisper.value);
        if (senseVoice.status === "fulfilled") setLive(senseVoice.value);
        const statusError = whisper.status === "rejected" ? errMsg(whisper.reason) : senseVoice.status === "rejected" ? errMsg(senseVoice.reason) : "";
        if (statusError) setError(statusError);
      }
    } catch (reason) {
      setError(errMsg(reason));
    } finally {
      setDirectoryBusy(false);
    }
  };

  const pickFile = async (kind: "engine" | "model"): Promise<void> => {
    setPicking(true);
    setError("");
    try {
      const status = await pickWhisperFile(kind);
      if (status) setOffline(status);
    } catch (reason) {
      setError(tr("settings.ai.subtitleFilePickFailed", { message: errMsg(reason) }));
    } finally {
      setPicking(false);
    }
  };

  const chooseLiveEngine = async (value: string): Promise<void> => {
    if (value !== "auto" && value !== "sensevoice" && value !== "whisper") return;
    setSavingLiveEngine(true);
    setError("");
    try {
      await useLiveCaptionStore.getState().setEnginePreference(value);
      setLiveEngine(value);
    } catch (reason) { setError(errMsg(reason)); }
    finally { setSavingLiveEngine(false); }
  };

  const installLive = async (force = false): Promise<void> => {
    setLiveStarting(true);
    setError("");
    try {
      setLive(await liveModelInstall(force));
      setLiveStarting(false);
    } catch (reason) {
      setError(errMsg(reason));
      setLiveStarting(false);
      try { setLive(await liveModelStatus()); } catch { /* Keep the installation error visible. */ }
    }
  };

  const chooseLiveEngineFile = async (): Promise<void> => {
    setLivePickingEngine(true);
    setError("");
    try { setLive(await liveModelPickEngine()); }
    catch (reason) { setError(tr("settings.ai.subtitleFilePickFailed", { message: errMsg(reason) })); }
    finally { setLivePickingEngine(false); }
  };

  const resetLiveEngineFile = async (): Promise<void> => {
    setLivePickingEngine(true);
    setError("");
    try { setLive(await liveModelResetEngine()); }
    catch (reason) { setError(errMsg(reason)); }
    finally { setLivePickingEngine(false); }
  };

  const uninstallLive = async (): Promise<void> => {
    setLiveRemoving(true);
    setError("");
    try {
      setLive(await liveModelUninstall());
      setConfirmUninstallLive(false);
    } catch (reason) { setError(errMsg(reason)); }
    finally { setLiveRemoving(false); }
  };

  const cancelLive = async (): Promise<void> => {
    setLiveCancelling(true);
    setError("");
    try { await liveModelCancel(); }
    catch (reason) { setError(errMsg(reason)); setLiveCancelling(false); }
  };

  const busy = loadingDirectory || directoryBusy || picking || whisperBusy || savingLiveEngine || liveStarting || livePickingEngine || liveRemoving || live?.downloading === true || liveSessionActive;
  const selectDisabled = loadingDirectory || directoryBusy || picking || whisperBusy || savingLiveEngine || liveStarting || livePickingEngine || liveRemoving || live?.downloading === true || liveSessionActive;

  return <div className="space-y-4">
    <SettingsGroup title={tr("settings.group.subtitle")} icon={Captions}>
      <p className="py-3 text-xs leading-relaxed text-muted-foreground">{tr("settings.ai.subtitleIntro")}</p>
      <SettingRow title={tr("settings.ai.subtitleDirectory")} description={tr("settings.ai.subtitleDirectoryHint")}>
        <DirPicker path={directory || "…"} busy={busy} onChoose={() => void chooseDirectory(false)} onReset={() => void chooseDirectory(true)} />
      </SettingRow>
      <SettingRow title={tr("settings.ai.subtitleLiveEngine")} description={tr("settings.ai.subtitleLiveEngineHint")}>
        <Select wrapperClassName="w-44 max-w-full" aria-label={tr("settings.ai.subtitleLiveEngine")} value={liveEngine} disabled={selectDisabled} onChange={event => void chooseLiveEngine(event.target.value)}>
          <option value="auto">{tr("settings.ai.subtitleLiveEngineAuto")}</option>
          <option value="sensevoice">SenseVoice</option>
          <option value="whisper">Whisper</option>
        </Select>
      </SettingRow>
    </SettingsGroup>
    <SettingsGroup title={tr("settings.ai.subtitleWhisper")} icon={Mic2}>
      <div className="py-3">
        <WhisperDownload installed={loadingDirectory ? null : offline?.ready === true} disabled={selectDisabled} onInstalled={refreshWhisper} onBusy={onWhisperBusy} />
      </div>
      <ModelPathRow label={tr("settings.ai.subtitleEnginePath")} value={offline?.enginePath} placeholder="whisper-cli">
        <Button size="sm" disabled={selectDisabled} onClick={() => void pickFile("engine")}>{tr("settings.ai.subtitleChooseEngine")}</Button>
      </ModelPathRow>
      <ModelPathRow label={tr("settings.ai.subtitleModelPath")} value={offline?.modelPath} placeholder="ggml-base.bin">
        <Button size="sm" disabled={selectDisabled} onClick={() => void pickFile("model")}>{tr("settings.ai.subtitleChooseModel")}</Button>
      </ModelPathRow>
      {offline?.problem ? <p role="status" className="py-3 text-xs text-muted-foreground">{offline.problem}</p> : null}
    </SettingsGroup>
    <SettingsGroup title={tr("settings.ai.subtitleSenseVoice")} icon={Radio}>
      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1 py-3">
        <p className="text-xs leading-relaxed text-muted-foreground">{tr("settings.ai.subtitleSenseVoiceHint")}</p>
        {live?.installed ? <p role="status" className="text-xs text-muted-foreground">{tr("settings.ai.subtitleSenseVoiceReady")}</p> : null}
      </div>
      <ModelPathRow label={tr("settings.ai.subtitleSenseVoiceEnginePath")} value={live?.enginePath} placeholder="sherpa-onnx-c-api.dll">
        <Button size="sm" disabled={selectDisabled} onClick={() => void chooseLiveEngineFile()}>{tr("settings.ai.subtitleSenseVoiceChooseEngine")}</Button>
        <Button size="sm" variant="ghost" disabled={selectDisabled} onClick={() => void resetLiveEngineFile()}>{tr("settings.ai.subtitleSenseVoiceResetEngine")}</Button>
      </ModelPathRow>
      {live?.installed && !live.engineReady ? <p role="status" className="py-3 text-xs text-destructive">{tr("settings.ai.subtitleSenseVoiceEngineMissing")}</p> : null}
      {live?.downloading || liveStarting ? <div className="flex flex-wrap items-center gap-2 py-3">
        <p role="status" className="text-xs text-muted-foreground">{tr("settings.ai.subtitleSenseVoiceInstalling")}{live?.totalBytes ? " · " + Math.floor(live.progressBytes / live.totalBytes * 100) + "%" : ""}</p>
        {live?.totalBytes ? <progress className="h-2 min-w-24 flex-1 accent-primary" aria-label={tr("settings.ai.subtitleSenseVoiceInstalling")} max={live.totalBytes} value={live.progressBytes} /> : null}
        <Button size="sm" disabled={liveCancelling} onClick={() => void cancelLive()}>{liveCancelling ? tr("settings.ai.subtitleSelecting") : tr("settings.ai.subtitleSenseVoiceCancel")}</Button>
      </div> : null}
      {!live?.downloading && !liveStarting ? <div className="flex flex-wrap gap-2 py-3">
        <Button size="sm" variant="primary" disabled={!live || directoryBusy || picking || whisperBusy || livePickingEngine || liveRemoving || liveSessionActive} loading={liveStarting} onClick={() => void installLive(live?.installed === true)}>{live?.installed ? tr("settings.ai.subtitleSenseVoiceRepair") : tr("settings.ai.subtitleSenseVoiceInstall")}</Button>
        {live?.installed ? <Button size="sm" variant="danger" disabled={selectDisabled} loading={liveRemoving} onClick={() => setConfirmUninstallLive(true)}>{tr("settings.ai.subtitleSenseVoiceUninstall")}</Button> : null}
      </div> : null}
      {live?.error ? <p role="alert" className="py-3 text-xs text-destructive">{live.error}</p> : null}
    </SettingsGroup>
    <ConfirmDialog open={confirmUninstallLive} title={tr("settings.ai.subtitleSenseVoiceUninstall")} description={tr("settings.ai.subtitleSenseVoiceUninstallConfirm")} tone="danger" confirmText={tr("settings.ai.subtitleSenseVoiceUninstallConfirmButton")} cancelText={tr("settings.ai.subtitleSenseVoiceUninstallCancel")} busy={liveRemoving} onConfirm={() => void uninstallLive()} onCancel={() => { if (!liveRemoving) setConfirmUninstallLive(false); }} />
    {error ? <p role="alert" className="py-3 text-xs text-destructive">{error}</p> : null}
  </div>;
}
