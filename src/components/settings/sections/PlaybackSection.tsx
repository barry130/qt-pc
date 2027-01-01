import { useCallback, useEffect, useState } from "react";
import { CirclePlay, Headphones, ListMusic } from "lucide-react";
import { SettingsGroup } from "../SettingsSurface";
import { SPEED_OPTIONS, speedLabel } from "@/lib/fx";
import { GAPLESS_KEY, STARTUP_AUTOPLAY_KEY } from "@/lib/storageKeys";
import { useT } from "@/lib/i18n";
import { errMsg } from "@/lib/utils";
import * as ipc from "@/services/ipc";
import { SettingRow, Switch } from "../controls";
import { Select } from "@/components/ui/form";
import { Segmented } from "@/components/ui";
import { useListPreferences } from "@/stores/listPreferences";

export function PlaybackSection(): React.JSX.Element {
  const tr = useT();
  const { density, doubleClick } = useListPreferences();
  const [devices, setDevices] = useState<string[]>([]);
  const [current, setCurrent] = useState<string>("");
  const [outputMode, setOutputModeState] = useState<ipc.OutputMode>("shared");
  const [speed, setSpeedState] = useState(1);
  const [gapless, setGaplessState] = useState(false);
  const [startupAutoplay, setStartupAutoplay] = useState(false);
  const [localFirst, setLocalFirstState] = useState(true);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async (): Promise<void> => {
    try {
      const [list, snap, savedOutputMode, savedGapless, savedLocalFirst, savedStartupAutoplay] =
        await Promise.all([
          ipc.listOutputDevices(),
          ipc.getPlaybackState(),
          typeof ipc.getOutputMode === "function"
            ? ipc.getOutputMode().catch(() => "shared" as const)
            : Promise.resolve("shared" as const),
          ipc.getSetting(GAPLESS_KEY),
          ipc.getLocalFirst().catch(() => true),
          ipc.getSetting(STARTUP_AUTOPLAY_KEY),
        ]);
      setStartupAutoplay(savedStartupAutoplay === "true");
      setGaplessState(savedGapless === "true");
      setLocalFirstState(savedLocalFirst);
      setDevices(list);
      setCurrent(snap?.outputDevice ?? "");
      setOutputModeState(savedOutputMode);
      if (snap?.speed) setSpeedState(snap.speed);
    } catch (err) {
      setError(errMsg(err));
    } finally {
      setBusy(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const choose = async (name: string): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      // 空串 = 跟随系统默认
      await ipc.setOutputDevice(name || undefined);
      await load();
    } catch (err) {
      setError(errMsg(err));
    } finally {
      setBusy(false);
    }
  };

  const chooseOutputMode = async (mode: ipc.OutputMode): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      await ipc.setOutputMode(mode);
      setOutputModeState(mode);
    } catch (err) {
      setError(errMsg(err));
    } finally {
      setBusy(false);
    }
  };

  const chooseGapless = async (): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      await ipc.setGapless(!gapless);
      setGaplessState(!gapless);
    } catch (err) {
      setError(errMsg(err));
    } finally {
      setBusy(false);
    }
  };

  const chooseStartupAutoplay = async (): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      await ipc.setSetting(STARTUP_AUTOPLAY_KEY, String(!startupAutoplay));
      setStartupAutoplay(!startupAutoplay);
    } catch (err) {
      setError(errMsg(err));
    } finally {
      setBusy(false);
    }
  };

  const chooseLocalFirst = async (): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      await ipc.setLocalFirst(!localFirst);
      setLocalFirstState(!localFirst);
    } catch (err) {
      setError(errMsg(err));
    } finally {
      setBusy(false);
    }
  };

  const chooseSpeed = async (v: number): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      await ipc.setSpeed(v);
      setSpeedState(v);
    } catch (err) {
      setError(errMsg(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="max-w-4xl space-y-4">
      <SettingsGroup title={tr("settings.group.behavior")} icon={ListMusic}>
        <SettingRow title={tr("settings.playback.rowClick")}>
          <Segmented label={tr("settings.playback.rowClick")} value={doubleClick ? "double" : "single"}
            options={[{ value: "single", label: tr("settings.playback.single") }, { value: "double", label: tr("settings.playback.double") }]}
            onChange={(value) => useListPreferences.setState({ doubleClick: value === "double" })} />
        </SettingRow>
        <SettingRow title={tr("settings.playback.density")}>
          <Segmented label={tr("settings.playback.density")} value={density}
            options={(["compact", "standard", "comfortable"] as const).map((value) => ({ value, label: tr(`settings.playback.${value}`) }))}
            onChange={(value) => useListPreferences.setState({ density: value })} />
        </SettingRow>
        <SettingRow
          title={tr("settings.playback.startupAutoplay.title")}
          description={tr("settings.playback.startupAutoplay.desc")}
        >
          <Switch label={tr("settings.playback.startupAutoplay.title")} checked={startupAutoplay} disabled={busy} onToggle={() => void chooseStartupAutoplay()} />
        </SettingRow>
      </SettingsGroup>
      <SettingsGroup title={tr("settings.group.output")} icon={Headphones}>
        <SettingRow
          title={tr("settings.playback.outputDevice.title")}
          description={tr("settings.playback.outputDevice.desc")}
        >
          <Select
            value={current}
            disabled={busy}
            onChange={(e) => void choose(e.target.value)}
            wrapperClassName="w-52 max-w-full"
            aria-label={tr("settings.playback.outputDevice.title")}
          >
            <option value="">{tr("settings.playback.outputDevice.followSystem")}</option>
            {devices.map((d) => (
              <option key={d} value={d}>
                {d}
              </option>
            ))}
          </Select>
        </SettingRow>
        <SettingRow
          title={tr("settings.playback.outputMode.title")}
          description={tr("settings.playback.outputMode.desc")}
        >
          <Select
            value={outputMode}
            disabled={busy}
            onChange={(e) => void chooseOutputMode(e.target.value as ipc.OutputMode)}
            wrapperClassName="w-52 max-w-full"
            aria-label={tr("settings.playback.outputMode.title")}
          >
            <option value="shared">{tr("settings.playback.outputMode.shared")}</option>
            <option value="adaptive">{tr("settings.playback.outputMode.adaptive")}</option>
            <option value="exclusive">{tr("settings.playback.outputMode.exclusive")}</option>
          </Select>
        </SettingRow>
      </SettingsGroup>
      <SettingsGroup title={tr("settings.group.playback")} icon={CirclePlay}>
        {/* 默认播放音质已改为按平台独立设置（音源平台管理页），此处不再有全局入口 */}
        <SettingRow
          title={tr("settings.playback.gapless.title")}
          description={tr("settings.playback.gapless.desc")}
        >
          <Switch label={tr("settings.playback.gapless.title")} checked={gapless} disabled={busy} onToggle={() => void chooseGapless()} />
        </SettingRow>
        <SettingRow
          title={tr("settings.playback.localFirst.title")}
          description={tr("settings.playback.localFirst.desc")}
        >
          <Switch label={tr("settings.playback.localFirst.title")}
            checked={localFirst}
            disabled={busy}
            onToggle={() => void chooseLocalFirst()}
          />
        </SettingRow>
        <SettingRow
          title={tr("settings.playback.speed.title")}
          description={tr("settings.playback.speed.desc", { speed: speedLabel(speed) })}
        >
          <Select
            value={speed}
            disabled={busy}
            aria-label={tr("settings.playback.speed.title")}
            onChange={(e) => void chooseSpeed(Number(e.target.value))}
            wrapperClassName="w-28"
          >
            {SPEED_OPTIONS.map((v) => (
              <option key={v} value={v}>
                {speedLabel(v)}
              </option>
            ))}
          </Select>
        </SettingRow>
      </SettingsGroup>
      {error && <p className="py-2 text-xs text-destructive">{error}</p>}
    </div>
  );
}

/**
 * 播放条按钮（设置 → 播放条）：播放条上除「上一首 / 播放 / 下一首」以外的
 * 按钮都能自行开关。开关存「展示中的按钮 id」（见 lib/player-bar.ts），
 * 默认只开 收藏 / 播放模式 / 桌面歌词 / 下载 / 音质 / 音量（用户 m07452），
 * 非音量按钮最多展示 10 个 —— 名额满了其余开关置灰，先关一个再开。
 * 「播放链接」是 qt_admin 专属入口，只对内部账号列出。
 */
