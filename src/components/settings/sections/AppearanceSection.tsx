import { useState } from "react";
import { SKINS } from "@/lib/skins";
import { useAppearanceStore } from "@/stores/appearance";
import { SettingRow, Switch, modeOptions } from "../controls";
import { Button, buttonClass, CONTROL_TRACK, Segmented } from "@/components/ui";
import type { AppearancePreference } from "@/types";
import { useT } from "@/lib/i18n";

export function AppearanceSection(): React.JSX.Element {
  const tr = useT();
  const modes = modeOptions(tr);
  const preference = useAppearanceStore((s) => s.preference);
  const update = useAppearanceStore((s) => s.update);
  const saveError = useAppearanceStore((s) => s.saveError);
  const retrySave = useAppearanceStore((s) => s.retrySave);
  const codex = preference.uiTheme === "codex";
  const followCover = !codex && preference.followCoverColor;
  const skinsDisabled = codex || followCover;
  const [bgError, setBgError] = useState<string | null>(null);

  const handleBgImage = (e: React.ChangeEvent<HTMLInputElement>): void => {
    if (useAppearanceStore.getState().preference.uiTheme === "codex") return;
    const file = e.target.files?.[0];
    if (!file) return;
    if (file.size > 5 * 1024 * 1024) {
      setBgError(tr("appearance.bgTooLarge"));
      return;
    }
    setBgError(null);
    const reader = new FileReader();
    reader.onload = () => {
      if (useAppearanceStore.getState().preference.uiTheme === "codex") return;
      void update({ bgImage: reader.result as string });
    };
    reader.readAsDataURL(file);
  };

  return (
    <div className="max-w-4xl">
      {/* 写库失败必须看得见：以前是「界面已生效、重启却回滚」而用户无从察觉（P2-8）。
          role="alert" 让读屏器也念出来（P2-10）。 */}
      {saveError !== null && (
        <div
          role="alert"
          className="mb-4 flex items-start justify-between gap-3 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive"
        >
          <span>{saveError}</span>
          <Button
            variant="danger"
            size="xs"
            onClick={() => void retrySave()}
          >
            {tr("common.retry")}
          </Button>
        </div>
      )}
      <SettingRow title={tr("appearance.theme")} description={tr("appearance.themeHint")}>
        <Segmented<AppearancePreference["uiTheme"]>
          value={preference.uiTheme}
          label={tr("appearance.theme")}
          options={[
            { value: "default", label: tr("appearance.theme.default") },
            { value: "codex", label: tr("appearance.theme.codex") },
          ]}
          onChange={(uiTheme) => void update({ uiTheme })}
        />
      </SettingRow>

      <SettingRow title={tr("appearance.mode")} description={tr("appearance.modeHint")}>
        <Segmented
          value={preference.mode}
          label={tr("appearance.mode")}
          options={modes}
          onChange={(mode) => void update({ mode })}
        />
      </SettingRow>

      <SettingRow
        title={tr("appearance.fontScale")}
        description={tr("appearance.fontScaleHint", { percent: (preference.fontScale * 100).toFixed(0) })}
      >
        <div className="flex w-[200px] shrink-0 items-center gap-[12px]">
          <input
            type="range"
            min={0.85}
            max={1.25}
            step={0.05}
            value={preference.fontScale}
            onChange={(e) => void update({ fontScale: Number(e.target.value) })}
            className="w-full accent-[var(--primary)]"
            aria-label={tr("appearance.fontScale")}
          />
          <span className="w-[46px] shrink-0 text-right text-xs tabular-nums text-muted-foreground">
            {Math.round(preference.fontScale * 100)}%
          </span>
        </div>
      </SettingRow>

      <SettingRow title={tr("appearance.reduceMotion")} description={tr("appearance.reduceMotionHint")}>
        <Switch
          checked={preference.reduceMotion}
          label={tr("appearance.reduceMotion")}
          onToggle={() => void update({ reduceMotion: !preference.reduceMotion })}
        />
      </SettingRow>

      {codex && (
        <p id="appearance-theme-locked" className="mt-4 rounded-lg bg-muted px-4 py-3 text-xs leading-relaxed text-muted-foreground">
          {tr("appearance.codexPaletteHint")}
        </p>
      )}

      <fieldset disabled={codex} aria-describedby={codex ? "appearance-theme-locked" : undefined} className="min-w-0">
        <SettingRow
          title={tr("appearance.followCover")}
          description={tr(codex ? "appearance.defaultThemeOnly" : "appearance.followCoverHint")}
        >
          <Switch
            checked={followCover}
            disabled={codex}
            label={tr("appearance.followCover")}
            onToggle={() => void update({ followCoverColor: !preference.followCoverColor })}
          />
        </SettingRow>

        <div className="border-t border-border py-4">
          <h3 className="text-sm font-medium">{tr("appearance.skins")}</h3>
          <p className="mt-0.5 text-xs text-muted-foreground">
            {codex
              ? tr("appearance.defaultThemeOnly")
              : followCover
                ? tr("appearance.skinsFollowCover")
                : tr("appearance.skinsHint")}
          </p>

          <div
            className={`mt-3 flex flex-wrap gap-1 ${CONTROL_TRACK}`}
          >
            {SKINS.map((skin) => {
              const active = !codex && preference.skinId === skin.id;
              return (
                <Button
                  key={skin.id}
                  variant="choice"
                  selected={active}
                  disabled={skinsDisabled}
                  onClick={() => void update({ skinId: skin.id })}
                  className="h-auto gap-2 p-2 pr-3"
                >
                  <div
                    className="h-7 w-7 rounded-lg"
                    style={{ backgroundColor: skin.primaryLight }}
                  />
                  <div
                    className="h-7 w-1.5 rounded-full"
                    style={{ backgroundColor: skin.sidebarLight }}
                  />
                  <span>{skin.name}</span>
                </Button>
              );
            })}

            <div
              className={buttonClass({
                variant: "choice",
                selected: preference.skinId === "custom" && !codex,
                className: `h-auto gap-2 p-2 pr-3 ${skinsDisabled ? "opacity-50" : ""}`,
              })}
            >
              <label className={`relative ${skinsDisabled ? "cursor-not-allowed" : "cursor-pointer"}`}>
                <input
                  type="color"
                  disabled={skinsDisabled}
                  value={preference.customColor}
                  onChange={(e) =>
                    void update({ skinId: "custom", customColor: e.target.value })
                  }
                  className="absolute inset-0 h-full w-full cursor-pointer opacity-0 disabled:cursor-not-allowed"
                  aria-label={tr("appearance.customColor")}
                />
                <div
                  className="h-7 w-7 rounded-lg"
                  style={{ backgroundColor: preference.customColor }}
                />
              </label>
              <span className="text-xs font-medium">{tr("appearance.custom")}</span>
            </div>
          </div>
        </div>

        <div className="border-t border-border py-4">
          <div className="flex items-center justify-between">
            <div>
              <h3 className="text-sm font-medium">{tr("appearance.bgImage")}</h3>
              <p className="mt-0.5 text-xs text-muted-foreground">
                {tr(codex ? "appearance.defaultThemeOnly" : "appearance.bgImageHint")}
              </p>
            </div>
            {preference.bgImage && (
              <Button
                variant="ghost"
                disabled={codex}
                onClick={() => void update({ bgImage: "" })}
                className="enabled:hover:text-destructive"
              >
                {tr("appearance.bgClear")}
              </Button>
            )}
          </div>

          {preference.bgImage ? (
            <div className={`mt-3 overflow-hidden rounded-lg border border-border ${codex ? "opacity-40" : ""}`}>
              <img
                src={preference.bgImage}
                alt={tr("appearance.bgPreview")}
                className="h-32 w-full object-cover"
              />
            </div>
          ) : (
            <label className={`mt-3 flex h-24 items-center justify-center rounded-lg border-2 border-dashed border-border transition-colors ${codex ? "cursor-not-allowed opacity-40" : "cursor-pointer hover:border-primary/40"}`}>
              <input
                type="file"
                disabled={codex}
                accept="image/*"
                aria-label={tr("appearance.bgPick")}
                onChange={handleBgImage}
                className="hidden"
              />
              <div className="text-center text-xs text-muted-foreground">
                <p>{tr("appearance.bgPick")}</p>
                <p className="mt-1 text-3xs">{tr("appearance.bgFormats")}</p>
              </div>
            </label>
          )}

          {!codex && bgError && (
            <p className="mt-2 text-xs text-destructive">{bgError}</p>
          )}
        </div>
      </fieldset>
    </div>
  );
}

