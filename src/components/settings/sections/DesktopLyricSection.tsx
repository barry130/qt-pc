import { useCallback, useEffect, useState } from "react";
import { AlignCenter, Blend, Palette, PanelTop, Type } from "lucide-react";
import { SettingsGroup } from "../SettingsSurface";
import { useT } from "@/lib/i18n";
import { LYRICS_WINDOW_LABEL } from "@/lib/window-labels";
import * as ipc from "@/services/ipc";
import { getDesktopLyricState, hideDesktopLyric, onLyricWindowChanged, resetDesktopLyric, setDesktopLyricLocked, setDesktopLyricStyle, showDesktopLyric } from "@/services/ipc";
import { type DesktopLyricState, type DesktopLyricStylePatch } from "@/types";
import { Segmented, SettingRow, Switch, cssToHex } from "../controls";
import { getAllWindows } from "@tauri-apps/api/window";
import { buttonClass } from "@/components/ui";
import { Select } from "@/components/ui/form";

export function DesktopLyricSection(): React.JSX.Element {
  const tr = useT();
  const [state, setState] = useState<DesktopLyricState | null>(null);

  useEffect(() => {
    let off: (() => void) | null = null;
    let disposed = false;
    void getDesktopLyricState()
      .then((s) => {
        if (!disposed) setState(s);
      })
      .catch(() => {});
    void onLyricWindowChanged((s) => setState(s)).then((u) => {
      if (disposed) u();
      else off = u;
    });
    return () => {
      disposed = true;
      off?.();
    };
  }, []);

  const patch = useCallback((p: DesktopLyricStylePatch): void => {
    void setDesktopLyricStyle(p)
      .then(setState)
      .catch(() => {});
  }, []);

  const visible = state?.visible ?? false;

  if (!state) {
    return <p className="py-6 text-xs text-muted-foreground">{tr("settings.desktopLyric.loading")}</p>;
  }

  return (
    <div className="max-w-4xl space-y-4">
      <SettingsGroup title={tr("settings.group.window")} icon={PanelTop}>
        <SettingRow
          title={tr("settings.desktopLyric.show")}
          description={tr("settings.desktopLyric.showHint")}
        >
          <Switch label={tr("settings.desktopLyric.show")}
            checked={visible}
            onToggle={() =>
              void (visible ? hideDesktopLyric() : showDesktopLyric())
                .then(setState)
                .catch(() => {})
            }
          />
        </SettingRow>
        <SettingRow
          title={tr("settings.desktopLyric.alwaysOnTop")}
          description={tr("settings.desktopLyric.alwaysOnTopHint")}
        >
          <Switch label={tr("settings.desktopLyric.alwaysOnTop")}
            checked={state.alwaysOnTop}
            onToggle={() => patch({ alwaysOnTop: !state.alwaysOnTop })}
          />
        </SettingRow>
        <SettingRow
          title={tr("settings.desktopLyric.lock")}
          description={tr("settings.desktopLyric.lockHint")}
        >
          <Switch label={tr("settings.desktopLyric.lock")}
            checked={state.locked}
            onToggle={() =>
              void setDesktopLyricLocked(!state.locked).then(setState).catch(() => {})
            }
          />
        </SettingRow>
      </SettingsGroup>
      <SettingsGroup title={tr("settings.group.typography")} icon={Type}>
        <SettingRow title={tr("settings.desktopLyric.font")}>
          <Select
            value={state.fontFamily}
            onChange={(e) => patch({ fontFamily: e.target.value })}
            wrapperClassName="w-40 max-w-full"
            aria-label={tr("settings.desktopLyric.font")}
          >
            <option value="">{tr("settings.desktopLyric.fontSystemDefault")}</option>
            <option value="Microsoft YaHei">{tr("settings.desktopLyric.fontMicrosoftYaHei")}</option>
            <option value="SimSun">{tr("settings.desktopLyric.fontSimSun")}</option>
            <option value="SimHei">{tr("settings.desktopLyric.fontSimHei")}</option>
            <option value="KaiTi">{tr("settings.desktopLyric.fontKaiTi")}</option>
            <option value="STXingkai">{tr("settings.desktopLyric.fontSTXingkai")}</option>
            <option value="FangSong">{tr("settings.desktopLyric.fontFangSong")}</option>
            <option value="Arial">Arial</option>
            <option value="Georgia">Georgia</option>
            <option value="Consolas">Consolas</option>
          </Select>
        </SettingRow>
        <SettingRow
          title={tr("settings.desktopLyric.fontSize", { size: state.fontSize })}
          description={tr("settings.desktopLyric.fontSizeHint")}
        >
          <input
            type="range"
          aria-label={tr("settings.desktopLyric.fontSize", { size: state.fontSize })}
            min={12}
            max={96}
            step={1}
            value={state.fontSize}
            onChange={(e) => patch({ fontSize: Number(e.target.value) })}
            className="w-40 accent-[var(--primary)]"
          />
        </SettingRow>
        <SettingRow
          title={tr("settings.desktopLyric.letterSpacing", {
            spacing: state.letterSpacing.toFixed(1),
          })}
        >
          <input
            type="range"
          aria-label={tr("settings.desktopLyric.letterSpacing", { spacing: state.letterSpacing.toFixed(1) })}
            min={0}
            max={20}
            step={0.5}
            value={state.letterSpacing}
            onChange={(e) => patch({ letterSpacing: Number(e.target.value) })}
            className="w-40 accent-[var(--primary)]"
          />
        </SettingRow>
        <SettingRow
          title={tr("settings.desktopLyric.lineGap", { gap: state.lineGap.toFixed(2) })}
        >
          <input
            type="range"
          aria-label={tr("settings.desktopLyric.lineGap", { gap: state.lineGap.toFixed(2) })}
            min={1}
            max={2.5}
            step={0.05}
            value={state.lineGap}
            onChange={(e) => patch({ lineGap: Number(e.target.value) })}
            className="w-40 accent-[var(--primary)]"
          />
        </SettingRow>
      </SettingsGroup>
      <SettingsGroup title={tr("settings.group.lyricsColor")} icon={Palette}>
        <SettingRow
          title={tr("settings.desktopLyric.currentLineColor")}
          description={tr("settings.desktopLyric.currentLineColorHint")}
        >
          <div className="flex items-center gap-2">
            <input
              type="color"
              aria-label={tr("settings.desktopLyric.gradientStart")}
              value={state.gradient[0]}
              onChange={(e) => patch({ gradient: [e.target.value, state.gradient[1]] })}
              className="h-6 w-8 cursor-pointer rounded border border-border bg-transparent p-0"
            />
            <span className="text-xs text-muted-foreground">→</span>
            <input
              type="color"
              aria-label={tr("settings.desktopLyric.gradientEnd")}
              value={state.gradient[1]}
              onChange={(e) => patch({ gradient: [state.gradient[0], e.target.value] })}
              className="h-6 w-8 cursor-pointer rounded border border-border bg-transparent p-0"
            />
          </div>
        </SettingRow>
        <SettingRow
          title={tr("settings.desktopLyric.inactiveColor")}
          description={tr("settings.desktopLyric.inactiveColorHint")}
        >
          <input
            type="color"
            aria-label={tr("settings.desktopLyric.inactiveColorAria")}
            value={cssToHex(state.inactiveColor)}
            onChange={(e) => patch({ inactiveColor: e.target.value })}
            className="h-6 w-8 cursor-pointer rounded border border-border bg-transparent p-0"
          />
        </SettingRow>
        <SettingRow
          title={tr("settings.desktopLyric.stroke")}
          description={tr("settings.desktopLyric.strokeHint")}
        >
          <div className="flex items-center gap-3">
            {state.stroke && (
              <input
                type="range"
                min={0.5}
                max={4}
                step={0.5}
                value={state.strokeWidth}
                onChange={(e) => patch({ strokeWidth: Number(e.target.value) })}
                className="w-24 accent-[var(--primary)]"
                aria-label={tr("settings.desktopLyric.strokeWidth")}
              />
            )}
            <Switch label={tr("settings.desktopLyric.stroke")} checked={state.stroke} onToggle={() => patch({ stroke: !state.stroke })} />
          </div>
        </SettingRow>
        <SettingRow title={tr("settings.desktopLyric.shadow")}>
          <Switch label={tr("settings.desktopLyric.shadow")} checked={state.shadow} onToggle={() => patch({ shadow: !state.shadow })} />
        </SettingRow>
      </SettingsGroup>
      <SettingsGroup title={tr("settings.group.lyricBackground")} icon={Blend}>
        <SettingRow
          title={tr("settings.desktopLyric.background")}
          description={tr("settings.desktopLyric.backgroundHint")}
        >
          <Segmented label={tr("settings.desktopLyric.background")}
            value={state.backgroundMode}
            options={[
              { value: "none", label: tr("settings.desktopLyric.bgNone") },
              { value: "mask", label: tr("settings.desktopLyric.bgMask") },
              { value: "solid", label: tr("settings.desktopLyric.bgSolid") },
            ]}
            onChange={(v) => patch({ backgroundMode: v })}
          />
        </SettingRow>
        {state.backgroundMode === "mask" && (
          <SettingRow
            title={tr("settings.desktopLyric.maskOpacity", {
              percent: Math.round(state.backgroundOpacity * 100),
            })}
          >
            <input
              type="range"
            aria-label={tr("settings.desktopLyric.maskOpacity", { percent: Math.round(state.backgroundOpacity * 100) })}
              min={0}
              max={1}
              step={0.05}
              value={state.backgroundOpacity}
              onChange={(e) => patch({ backgroundOpacity: Number(e.target.value) })}
              className="w-40 accent-[var(--primary)]"
            />
          </SettingRow>
        )}
        {state.backgroundMode === "solid" && (
          <SettingRow title={tr("settings.desktopLyric.backgroundColor")}>
            <input
              type="color"
              aria-label={tr("settings.desktopLyric.backgroundColor")}
              value={cssToHex(state.backgroundColor)}
              onChange={(e) => patch({ backgroundColor: e.target.value })}
              className="h-6 w-8 cursor-pointer rounded border border-border bg-transparent p-0"
            />
          </SettingRow>
        )}
        <SettingRow title={tr("settings.desktopLyric.radius", { radius: state.borderRadius })}>
          <input
            type="range"
          aria-label={tr("settings.desktopLyric.radius", { radius: state.borderRadius })}
            min={0}
            max={40}
            step={1}
            value={state.borderRadius}
            onChange={(e) => patch({ borderRadius: Number(e.target.value) })}
            className="w-40 accent-[var(--primary)]"
          />
        </SettingRow>
      </SettingsGroup>
      <SettingsGroup title={tr("settings.group.layout")} icon={AlignCenter}>
        <SettingRow
          title={tr("settings.desktopLyric.width", { width: state.width })}
          description={tr("settings.desktopLyric.widthHint")}
        >
          <input
            type="range"
          aria-label={tr("settings.desktopLyric.width", { width: state.width })}
            min={480}
            max={1280}
            step={20}
            value={state.width}
            onChange={(e) => {
              const w = Number(e.target.value);
              void (async () => {
                try {
                  const windows = await getAllWindows();
                  const win = windows.find((candidate) => candidate.label === LYRICS_WINDOW_LABEL);
                  if (!win) return;
                  const pos = await win.outerPosition();
                  const size = await win.outerSize();
                  const next = await ipc.setDesktopLyricBounds(pos.x, pos.y, w, size.height);
                  setState(next);
                } catch {
                  /* 窗口暂不可用时忽略，下一次交互会重试 */
                }
              })();
            }}
            className="w-40 accent-[var(--primary)]"
          />
        </SettingRow>
        <SettingRow title={tr("settings.desktopLyric.align")}>
          <Segmented label={tr("settings.desktopLyric.align")}
            value={state.align}
            options={[
              { value: "left", label: tr("settings.desktopLyric.alignLeft") },
              { value: "center", label: tr("settings.desktopLyric.alignCenter") },
              { value: "right", label: tr("settings.desktopLyric.alignRight") },
            ]}
            onChange={(v) => patch({ align: v })}
          />
        </SettingRow>
        <SettingRow
          title={tr("settings.desktopLyric.lineCount")}
          description={tr("settings.desktopLyric.lineCountHint")}
        >
          <Segmented label={tr("settings.desktopLyric.lineCount")}
            value={state.lineMode}
            options={[
              { value: "single", label: tr("settings.desktopLyric.linesSingle") },
              { value: "two-lines", label: tr("settings.desktopLyric.linesTwo") },
              { value: "three-lines", label: tr("settings.desktopLyric.linesThree") },
            ]}
            onChange={(v) => patch({ lineMode: v })}
          />
        </SettingRow>
        <SettingRow
          title={tr("settings.desktopLyric.resetPosition")}
          description={tr("settings.desktopLyric.resetPositionHint")}
        >
          <button
            type="button"
            onClick={() => void resetDesktopLyric().then(setState).catch(() => {})}
            className={buttonClass({ variant: "primary" })}
          >
            {tr("settings.desktopLyric.resetButton")}
          </button>
        </SettingRow>
      </SettingsGroup>
    </div>
  );
}

/** 把 css 颜色归一成 <input type="color"> 需要的 #rrggbb。
 * 带透明的 rgba（如默认的 rgba(255,255,255,0.65)）取 RGB 部分，解析失败回退白色 */
