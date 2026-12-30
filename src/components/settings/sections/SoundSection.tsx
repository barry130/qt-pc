import { useCallback, useEffect, useRef, useState } from "react";
import { AudioLines, Disc3, SlidersVertical, Volume2 } from "lucide-react";
import { SettingsGroup } from "../SettingsSurface";
import { EQ_BANDS, EQ_GAIN_LIMIT_DB, EQ_PRESETS, FADE_DURATION_OPTIONS, eqBandLabel } from "@/lib/fx";
import { type MessageKey, useT } from "@/lib/i18n";
import { errMsg } from "@/lib/utils";
import * as ipc from "@/services/ipc";
import { type EqParams, type FxState } from "@/types";
import { PitchControls } from "@/components/player/PitchControl";
import { usePitchSync } from "@/hooks/usePitchSync";
import { usePlayerStore } from "@/stores/player";
import { useSongStyleStore } from "@/stores/song-style";
import { Button, FormRow as SettingRow, Segmented, Select, Switch } from "@/components/ui";

/** 预设名在 lib/fx.ts 里是中文标识（下拉 value 必须与之一致），显示时再查词条 */
const PRESET_KEYS: Record<string, MessageKey> = {
  平直: "settings.sound.preset.flat",
  流行: "settings.sound.preset.pop",
  摇滚: "settings.sound.preset.rock",
  古典: "settings.sound.preset.classical",
  爵士: "settings.sound.preset.jazz",
  人声: "settings.sound.preset.vocal",
  低音增强: "settings.sound.preset.bassBoost",
  电子: "settings.sound.preset.electronic",
};

export function SoundSection(): React.JSX.Element {
  const tr = useT();
  const [fx, setFx] = useState<FxState | null>(null);
  const [applying, setApplying] = useState(false);
  const [sceneHint, setSceneHint] = useState("");
  const [error, setError] = useState<string | null>(null);
  const modelStatus = useSongStyleStore((state) => state.modelStatus);
  const setModelStatus = useSongStyleStore((state) => state.setModelStatus);
  const styleAnalysisEnabled = useSongStyleStore((state) => state.styleAnalysisEnabled);
  const setStyleAnalysisEnabled = useSongStyleStore((state) => state.setStyleAnalysisEnabled);
  const modelVerifying = useSongStyleStore((state) => state.modelVerifying);
  const modelVerifyError = useSongStyleStore((state) => state.modelVerifyError);
  const [modelBusy, setModelBusy] = useState(false);
  const [modelNotice, setModelNotice] = useState<string | null>(null);
  const casting = usePlayerStore((state) => state.state?.cast != null);
  const autoStyleEq = useSongStyleStore((state) => state.autoStyleEq);
  const setAutoStyleEq = useSongStyleStore((state) => state.setAutoStyleEq);
  const lastAutoEqPreset = useSongStyleStore((state) => state.lastAutoEqPreset);
  const cachedStyleCount = useSongStyleStore((state) => Object.keys(state.records).length);
  const clearAllStyles = useSongStyleStore((state) => state.clearAll);
  usePitchSync(setFx, setError);
  // 滑条拖动会高频触发，统一走本地状态 + 120ms 防抖下发
  const eqTimerRef = useRef<number | null>(null);

  useEffect(() => () => {
    if (eqTimerRef.current !== null) window.clearTimeout(eqTimerRef.current);
  }, []);

  useEffect(() => {
    let active = true;
    let unlisten: (() => void) | null = null;

    try {
      void ipc
        .styleModelStatus()
        .then((status) => {
          if (active && status) setModelStatus(status);
        })
        .catch(() => {});
    } catch {
      // 忽略测试部分 mock 缺失该命令
    }

    try {
      void ipc
        .onStyleModelProgress((status) => {
          if (active && status) setModelStatus(status);
        })
        .then((stop) => {
          if (active) unlisten = stop;
          else stop();
        })
        .catch(() => {});
    } catch {
      // 忽略测试部分 mock 缺失该事件
    }

    return () => {
      active = false;
      if (unlisten) unlisten();
    };
  }, [setModelStatus]);

  const pushEq = useCallback((next: EqParams): void => {
    setFx((f) => (f ? { ...f, eq: next } : f));
    if (eqTimerRef.current !== null) window.clearTimeout(eqTimerRef.current);
    eqTimerRef.current = window.setTimeout(() => {
      void ipc.setEq(next).catch((err) => setError(errMsg(err)));
    }, 120);
  }, []);

  if (!fx) {
    return (
      <div className="max-w-4xl">
        {error ? (
          <p className="py-4 text-xs text-destructive">{error}</p>
        ) : (
          <p className="py-4 text-xs text-muted-foreground">{tr("settings.sound.loading")}</p>
        )}
      </div>
    );
  }

  const eq = fx.eq;
  const scenes = [
    { name: tr("settings.sound.scene.night"), loudnorm: true, replayGain: "off", fade: true },
    { name: tr("settings.sound.scene.album"), loudnorm: false, replayGain: "album", fade: false },
    { name: tr("settings.sound.scene.original"), loudnorm: false, replayGain: "off", fade: false },
  ] as const;
  const applyScene = async (scene: typeof scenes[number]) => {
    const fade = { ...fx.fade, enabled: scene.fade };
    setApplying(true);
    setError(null);
    setSceneHint("");
    try {
      const results = await Promise.allSettled([ipc.setLoudnorm(scene.loudnorm), ipc.setReplayGainMode(scene.replayGain), ipc.setFade(fade)]);
      const failure = results.find((result) => result.status === "rejected");
      if (failure) {
        setFx(await ipc.getFxState());
        throw failure.reason;
      }
      setFx((current) => current && { ...current, loudnorm: scene.loudnorm, replayGain: scene.replayGain, fade });
      setSceneHint(tr("settings.sound.scene.applied", { scene: scene.name }));
    } catch (err) { setError(errMsg(err)); }
    finally { setApplying(false); }
  };
  const activePreset = EQ_PRESETS.find(
    (p) => p.gains.every((g, i) => Math.abs(g - (eq.gainsDb[i] ?? 0)) < 0.5),
  );

  const downloadPercent =
    modelStatus && modelStatus.totalBytes > 0
      ? Math.min(100, Math.round((modelStatus.progressBytes / modelStatus.totalBytes) * 100))
      : 0;

  const handleInstallModel = async (): Promise<void> => {
    setError(null);
    setModelNotice(null);
    setModelBusy(true);
    try {
      const next = await ipc.styleModelInstall();
      setModelStatus(next);
    } catch (err) {
      setError(errMsg(err));
    } finally {
      setModelBusy(false);
    }
  };

  const handleCancelModel = async (): Promise<void> => {
    setError(null);
    try {
      await ipc.styleModelCancel();
      const next = await ipc.styleModelStatus();
      setModelStatus(next);
    } catch (err) {
      setError(errMsg(err));
    }
  };

  const handleDeleteModel = async (): Promise<void> => {
    setError(null);
    setModelNotice(null);
    setModelBusy(true);
    try {
      const next = await ipc.styleModelDelete();
      setModelStatus(next);
      if (styleAnalysisEnabled) {
        await setStyleAnalysisEnabled(false);
      }
    } catch (err) {
      setError(errMsg(err));
    } finally {
      setModelBusy(false);
    }
  };

  const handleClearStyleCache = async (): Promise<void> => {
    setError(null);
    const removed = await clearAllStyles();
    setModelNotice(tr("settings.sound.styleModel.cleared", { count: removed }));
  };

  return (
    <div className="max-w-4xl space-y-4">
      <SettingsGroup title={tr("settings.group.volume")} icon={Volume2}>
        <SettingRow title={tr("settings.sound.scene.title")} description={sceneHint || tr("settings.sound.scene.help")}>
          <div className="flex flex-wrap justify-end gap-1.5">
            {scenes.map((scene) => (
              <Button key={scene.name} size="xs" variant="outline" disabled={applying || casting}
                onClick={() => void applyScene(scene)}>
                {scene.name}
              </Button>
            ))}
          </div>
        </SettingRow>
        <SettingRow
          title={tr("settings.sound.loudnorm.title")}
          description={tr("settings.sound.loudnorm.desc")}
        >
          <Switch label={tr("settings.sound.loudnorm.title")}
            checked={fx.loudnorm}
            disabled={applying}
            onToggle={async () => {
              const next = !fx.loudnorm;
              setApplying(true);
              setSceneHint("");
              try {
                await ipc.setLoudnorm(next);
                setFx((current) => current && { ...current, loudnorm: next });
              } catch (err) { setError(errMsg(err)); }
              finally { setApplying(false); }
            }}
          />
        </SettingRow>
        <SettingRow
          title={tr("settings.sound.replayGain.title")}
          description={tr("settings.sound.replayGain.desc")}
        >
          <Segmented<"off" | "track" | "album">
            label={tr("settings.sound.replayGain.mode")}
            value={fx.replayGain}
            options={[
              { value: "off", label: tr("settings.sound.replayGain.off") },
              { value: "track", label: tr("settings.sound.replayGain.track") },
              { value: "album", label: tr("settings.sound.replayGain.album") },
            ]}
            onChange={(next) => {
              if (applying) return;
              setSceneHint("");
              setFx({ ...fx, replayGain: next });
              void ipc.setReplayGainMode(next).catch((err) => setError(errMsg(err)));
            }}
          />
        </SettingRow>
      </SettingsGroup>
      <SettingsGroup title={tr("settings.group.effects")} icon={AudioLines}>
        <SettingRow controlClassName="max-w-full"
          title={tr("settings.sound.pitch.title")}
          description={tr(casting ? "settings.sound.pitch.localOnly" : "settings.sound.pitch.desc")}
        >
          <PitchControls className="w-64 max-w-full" />
        </SettingRow>
        <SettingRow controlClassName="max-w-full"
          title={tr("settings.sound.fade.title")}
          description={tr("settings.sound.fade.desc")}
        >
          <div className="flex flex-wrap items-center justify-end gap-2">
            {fx.fade.enabled && (
              <Segmented label={tr("settings.sound.fade.title")}
                value={String(fx.fade.durationMs)}
                options={FADE_DURATION_OPTIONS.map((ms) => ({
                  value: String(ms),
                  label: `${ms}ms`,
                }))}
                onChange={(v) => {
                  if (applying) return;
                  setSceneHint("");
                  const next = { ...fx.fade, durationMs: Number(v) };
                  setFx({ ...fx, fade: next });
                  void ipc.setFade(next).catch((err) => setError(errMsg(err)));
                }}
              />
            )}
            <Switch label={tr("settings.sound.fade.title")}
              checked={fx.fade.enabled}
              disabled={applying}
              onToggle={() => {
                setSceneHint("");
                const next = { ...fx.fade, enabled: !fx.fade.enabled };
                setFx({ ...fx, fade: next });
                void ipc.setFade(next).catch((err) => setError(errMsg(err)));
              }}
            />
          </div>
        </SettingRow>
      </SettingsGroup>
      <SettingsGroup title={tr("settings.group.equalizer")} icon={SlidersVertical}>
        <SettingRow
          title={tr("settings.sound.spectrum.title")}
          description={tr("settings.sound.spectrum.desc")}
        >
          <Switch label={tr("settings.sound.spectrum.title")}
            checked={fx.spectrum}
            onToggle={() => {
              const next = !fx.spectrum;
              setFx({ ...fx, spectrum: next });
              void ipc.setSpectrum(next).catch((err) => setError(errMsg(err)));
            }}
          />
        </SettingRow>
        <SettingRow title={tr("settings.sound.eq.title")} description={tr("settings.sound.eq.desc")}>
          <div className="flex flex-wrap items-center justify-end gap-2">
            <Select
              value={activePreset?.name ?? "自定义"}
              disabled={!eq.enabled}
              aria-label={tr("settings.sound.eq.preset")}
              onChange={(e) => {
                const preset = EQ_PRESETS.find((p) => p.name === e.target.value);
                if (preset) pushEq({ ...eq, gainsDb: [...preset.gains] });
              }}
              wrapperClassName="w-36 max-w-full"
            >
              {EQ_PRESETS.map((p) => (
                <option key={p.name} value={p.name}>
                  {PRESET_KEYS[p.name] ? tr(PRESET_KEYS[p.name]) : p.name}
                </option>
              ))}
              {!activePreset && (
                <option value="自定义">{tr("settings.sound.eq.custom")}</option>
              )}
            </Select>
            <Switch label={tr("settings.sound.eq.title")}
              checked={eq.enabled}
              onToggle={() => pushEq({ ...eq, enabled: !eq.enabled })}
            />
          </div>
        </SettingRow>
        {eq.enabled && (
          <div className="py-4">
            <div className="flex items-center justify-between gap-4 text-xs">
              <span className="shrink-0 text-muted-foreground">{tr("settings.sound.eq.preamp")}</span>
              <input
                type="range"
                min={-EQ_GAIN_LIMIT_DB}
                max={EQ_GAIN_LIMIT_DB}
                step={0.5}
                value={eq.preampDb}
                onChange={(e) => pushEq({ ...eq, preampDb: Number(e.target.value) })}
                className="min-w-0 max-w-48 flex-1 accent-[var(--primary)]"
                aria-label={tr("settings.sound.eq.preamp")}
              />
              <span className="w-12 shrink-0 text-right tabular-nums text-muted-foreground">
                {eq.preampDb > 0 ? "+" : ""}
                {eq.preampDb.toFixed(1)}dB
              </span>
            </div>
            <div className="mt-3 grid grid-cols-1 @min-[32rem]/settings:grid-cols-2 gap-x-8 gap-y-2.5">
              {EQ_BANDS.map((hz, i) => (
                <div key={hz} className="flex items-center gap-2 text-xs">
                  <span className="w-8 shrink-0 text-right tabular-nums text-muted-foreground">
                    {eqBandLabel(hz)}
                  </span>
                  <input
                    type="range"
                    min={-EQ_GAIN_LIMIT_DB}
                    max={EQ_GAIN_LIMIT_DB}
                    step={1}
                    value={eq.gainsDb[i] ?? 0}
                    onChange={(e) => {
                      const gainsDb = [...eq.gainsDb];
                      gainsDb[i] = Number(e.target.value);
                      pushEq({ ...eq, gainsDb });
                    }}
                    className="min-w-0 flex-1 accent-[var(--primary)]"
                    aria-label={tr("settings.sound.eq.bandGain", { band: eqBandLabel(hz) })}
                  />
                  <span className="w-10 shrink-0 text-right tabular-nums text-muted-foreground">
                    {(eq.gainsDb[i] ?? 0) > 0 ? "+" : ""}
                    {eq.gainsDb[i] ?? 0}
                  </span>
                </div>
              ))}
            </div>
          </div>
        )}
        <SettingRow
          title={tr("settings.sound.eq.autoStyle.title")}
          description={
            !styleAnalysisEnabled
              ? tr("settings.sound.eq.autoStyle.disabledHint")
              : autoStyleEq && lastAutoEqPreset
                ? `${tr("settings.sound.eq.autoStyle.desc")}（${tr("settings.sound.eq.autoStyle.applied", {
                    preset: PRESET_KEYS[lastAutoEqPreset]
                      ? tr(PRESET_KEYS[lastAutoEqPreset])
                      : lastAutoEqPreset,
                  })}）`
                : tr("settings.sound.eq.autoStyle.desc")
          }
        >
          <Switch label={tr("settings.sound.eq.autoStyle.title")}
            checked={styleAnalysisEnabled && autoStyleEq}
            disabled={!styleAnalysisEnabled}
            onToggle={() => {
              const next = !autoStyleEq;
              void setAutoStyleEq(next).then(() => {
                if (next) {
                  void ipc
                    .getFxState()
                    .then((fresh) => setFx(fresh))
                    .catch(() => {});
                }
              });
            }}
          />
        </SettingRow>
      </SettingsGroup>
      <SettingsGroup title={tr("settings.group.genre")} icon={Disc3}>
        <div>
          <SettingRow
            title={tr("settings.sound.styleAnalysis.title")}
            description={
              modelVerifying
                ? tr("settings.sound.styleAnalysis.verifying")
                : tr("settings.sound.styleAnalysis.desc")
            }
          >
            <Switch
              checked={styleAnalysisEnabled}
              disabled={modelVerifying || modelBusy || modelStatus?.downloading === true}
              label={tr("settings.sound.styleAnalysis.title")}
              onToggle={() => {
                setError(null);
                setModelNotice(null);
                void setStyleAnalysisEnabled(!styleAnalysisEnabled);
              }}
            />
          </SettingRow>
          {modelVerifyError && (
            <p role="alert" className="pb-2 text-xs text-destructive">
              {modelVerifyError}
            </p>
          )}
        </div>
        <div className="py-3">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-[min(100%,14rem)] flex-1">
              <div className="text-sm font-medium text-foreground">
                {tr("settings.sound.styleModel.title")}
              </div>
              <p className="mt-0.5 text-xs text-muted-foreground">
                {tr("settings.sound.styleModel.desc")}
              </p>
              <div className="mt-2 flex flex-wrap items-center gap-2 text-2xs">
                <span className="rounded bg-secondary px-2 py-0.5 text-foreground">
                  {modelStatus?.installed
                    ? tr("settings.sound.styleModel.ready")
                    : tr("settings.sound.styleModel.notInstalled")}
                </span>
                {modelStatus && (
                  <span className="rounded bg-secondary/70 px-2 py-0.5 text-muted-foreground">
                    {modelStatus.runtimeReady
                      ? tr("settings.sound.styleModel.runtimeReady")
                      : tr("settings.sound.styleModel.runtimeNeeded")}
                  </span>
                )}
                <span className="rounded bg-secondary/70 px-2 py-0.5 text-muted-foreground">
                  {modelVerifying
                    ? tr("settings.sound.styleModel.loading")
                    : modelStatus?.installed && modelStatus.runtimeReady && modelStatus.modelLoaded !== false
                      ? tr("settings.sound.styleModel.loaded")
                      : tr("settings.sound.styleModel.notLoaded")}
                </span>
                <span className="rounded bg-secondary/70 px-2 py-0.5 tabular-nums text-muted-foreground">
                  {tr("settings.sound.styleModel.cachedCount", { count: cachedStyleCount })}
                </span>
              </div>
            </div>
            <div className="flex max-w-full flex-wrap items-center gap-2">
              {modelStatus?.downloading ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => void handleCancelModel()}
                >
                  {tr("settings.sound.styleModel.cancel")}
                </Button>
              ) : modelStatus?.installed ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={modelBusy}
                  onClick={() => void handleDeleteModel()}
                >
                  {tr("settings.sound.styleModel.delete")}
                </Button>
              ) : (
                <Button
                  type="button"
                  variant="primary"
                  size="sm"
                  disabled={modelBusy}
                  onClick={() => void handleInstallModel()}
                >
                  {tr("settings.sound.styleModel.install")}
                </Button>
              )}
              {cachedStyleCount > 0 && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => void handleClearStyleCache()}
                >
                  {tr("settings.sound.styleModel.clearCache")}
                </Button>
              )}
            </div>
          </div>

          {modelStatus?.downloading && (
            <div className="mt-3 space-y-1">
              <div className="flex items-center justify-between text-2xs tabular-nums text-muted-foreground">
                <span>
                  {tr("settings.sound.styleModel.downloading", { percent: downloadPercent })}
                </span>
                <span>{downloadPercent}%</span>
              </div>
              <div className="h-1.5 w-full overflow-hidden rounded-full bg-secondary">
                <div
                  className="h-full rounded-full bg-primary transition-[width] duration-fast"
                  style={{ width: `${downloadPercent}%` }}
                />
              </div>
            </div>
          )}

          {modelStatus?.error && (
            <p className="mt-2 text-xs text-destructive">{modelStatus.error}</p>
          )}
          {modelNotice && (
            <p className="mt-2 text-xs text-muted-foreground">{modelNotice}</p>
          )}
        </div>
      </SettingsGroup>
      {error && <p className="py-2 text-xs text-destructive">{error}</p>}
    </div>
  );
}
