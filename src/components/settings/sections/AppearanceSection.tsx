import { useRef, useState, useSyncExternalStore } from "react";
import { ImageIcon, Monitor, Palette, RotateCcw, Type } from "lucide-react";
import { SettingsGroup } from "../SettingsSurface";
import { SKINS } from "@/lib/skins";
import {
  clearStoredCustomFontData,
  DEFAULT_FONT_STYLE,
  FONT_STYLES,
  inferFontName,
  isAllowedFontFileName,
  isCustomFontLoaded,
  loadCustomFontFace,
  MAX_CUSTOM_FONT_BYTES,
  normalizeFontStyle,
  readFontFileAsDataUrl,
  readStoredCustomFontData,
  resolveSampleFontFamily,
  saveStoredCustomFontData,
  subscribeCustomFontState,
  unloadCustomFontFace,
} from "@/lib/fonts";
import { useAppearanceStore } from "@/stores/appearance";
import { SettingRow, Switch, modeOptions } from "../controls";
import { Button, buttonClass, CONTROL_TRACK, Segmented } from "@/components/ui";
import { DEFAULT_APPEARANCE, type AppearancePreference, type FontStyleId } from "@/types";
import { useT, type BaseMessageKey } from "@/lib/i18n";
import { HomeLayoutSetting } from "./HomeLayoutSetting";
import { AppearanceSkinDetails } from "./AppearanceSkinDetails";
import { createCustomPalette } from "@/lib/skins";

const SKIN_NAME_KEYS: Partial<Record<string, BaseMessageKey>> = {
  obsidian: "appearance.skin.obsidian",
  brass: "appearance.skin.brass",
  celadon: "appearance.skin.celadon",
  slate: "appearance.skin.slate",
  aurora: "appearance.skin.aurora",
  blossom: "appearance.skin.blossom",
};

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
  const fontInputRef = useRef<HTMLInputElement | null>(null);
  const [fontBusy, setFontBusy] = useState(false);
  const [fontError, setFontError] = useState<string | null>(null);
  const customFontReady = useSyncExternalStore(
    subscribeCustomFontState,
    isCustomFontLoaded,
    isCustomFontLoaded,
  );
  const activeFontStyle = normalizeFontStyle(preference.fontStyle);
  const hasCustomFont = preference.customFontName.trim().length > 0;
  const builtinFontStyles = FONT_STYLES.filter((preset) => preset.id !== "custom");
  const customFontActive = activeFontStyle === "custom";
  const customAccent = preference.skinId === "custom"
    ? preference.customPalette?.light.accent ?? preference.customColor
    : preference.customColor;

  const handleCustomAccentChange = (customColor: string): void => {
    const base = preference.customPalette ?? createCustomPalette(preference.skinId, preference.customColor);
    void update({
      skinId: "custom",
      customColor,
      accentStyle: "skin",
      customPalette: {
        light: { ...base.light, accent: customColor },
        dark: { ...base.dark, accent: customColor },
      },
    });
  };

  const handleSelectFontStyle = async (style: FontStyleId): Promise<void> => {
    if (style !== "custom") {
      setFontError(null);
      await update({ fontStyle: style });
      return;
    }
    if (!hasCustomFont) {
      setFontError(null);
      fontInputRef.current?.click();
      return;
    }
    if (!isCustomFontLoaded()) {
      setFontBusy(true);
      try {
        const storedData = await readStoredCustomFontData();
        if (!storedData) {
          fontInputRef.current?.click();
          return;
        }
        const loaded = await loadCustomFontFace(storedData);
        if (!loaded) {
          setFontError(tr("appearance.fontLoadFailed"));
          return;
        }
      } finally {
        setFontBusy(false);
      }
    }
    setFontError(null);
    await update({ fontStyle: "custom" });
  };

  const handleCustomFontFile = async (
    event: React.ChangeEvent<HTMLInputElement>,
  ): Promise<void> => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    if (!isAllowedFontFileName(file.name)) {
      setFontError(tr("appearance.fontInvalidFormat"));
      return;
    }
    if (file.size === 0 || file.size > MAX_CUSTOM_FONT_BYTES) {
      setFontError(tr("appearance.fontTooLarge"));
      return;
    }
    setFontError(null);
    setFontBusy(true);
    try {
      const dataUrl = await readFontFileAsDataUrl(file);
      const loaded = await loadCustomFontFace(dataUrl);
      if (!loaded) {
        setFontError(tr("appearance.fontLoadFailed"));
        return;
      }
      await saveStoredCustomFontData(dataUrl);
      const fontName = inferFontName(file.name);
      await update({ fontStyle: "custom", customFontName: fontName });
    } catch {
      setFontError(tr("appearance.fontLoadFailed"));
    } finally {
      setFontBusy(false);
    }
  };

  const handleRemoveCustomFont = async (): Promise<void> => {
    setFontError(null);
    unloadCustomFontFace();
    try {
      await clearStoredCustomFontData();
    } catch {
      // 忽略清理底层 KV 失败，先确保界面状态回退默认字体
    }
    const nextStyle = activeFontStyle === "custom" ? DEFAULT_FONT_STYLE : activeFontStyle;
    await update({ fontStyle: nextStyle, customFontName: "" });
  };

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

  const handleRestoreDefaults = async (): Promise<void> => {
    setFontError(null);
    setBgError(null);
    setFontBusy(true);
    unloadCustomFontFace();

    try {
      const savePromise = update({ ...DEFAULT_APPEARANCE, customPalette: undefined });
      try {
        await clearStoredCustomFontData();
      } catch {
        setFontError(tr("appearance.fontDataClearFailed"));
      }
      await savePromise;
    } finally {
      setFontBusy(false);
    }
  };

  return (
    <div className="max-w-4xl space-y-4">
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
      <SettingsGroup title={tr("settings.group.theme")} icon={Monitor}>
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
        <HomeLayoutSetting />
        <SettingRow title={tr("appearance.reduceMotion")} description={tr("appearance.reduceMotionHint")}>
          <Switch
            checked={preference.reduceMotion}
            label={tr("appearance.reduceMotion")}
            onToggle={() => void update({ reduceMotion: !preference.reduceMotion })}
          />
        </SettingRow>
      </SettingsGroup>
      <SettingsGroup title={tr("settings.group.fonts")} icon={Type}>
        <SettingRow
          title={tr("appearance.fontScale")}
          description={tr("appearance.fontScaleHint", { percent: (preference.fontScale * 100).toFixed(0) })}
        >
          <div className="flex w-52 max-w-full items-center gap-[12px]">
            <input
              type="range"
              min={0.85}
              max={1.25}
              step={0.05}
              value={preference.fontScale}
              onChange={(e) => void update({ fontScale: Number(e.target.value) })}
              className="min-w-0 flex-1 accent-[var(--primary)]"
              aria-label={tr("appearance.fontScale")}
            />
            <span className="w-[46px] shrink-0 text-right text-xs tabular-nums text-muted-foreground">
              {Math.round(preference.fontScale * 100)}%
            </span>
          </div>
        </SettingRow>
        <div className="py-4">
          <h3 className="text-sm font-medium">{tr("appearance.fontStyle")}</h3>
          <p className="mt-0.5 text-xs text-muted-foreground">
            {tr("appearance.fontStyleHint")}
          </p>

          <div
            role="radiogroup"
            aria-label={tr("appearance.fontStyle")}
            className="mt-3 space-y-2"
          >
            <div className={`grid grid-cols-1 gap-1.5 @min-[30rem]/settings:grid-cols-2 ${CONTROL_TRACK}`}>
              {builtinFontStyles.map((preset) => {
                const active = activeFontStyle === preset.id;
                return (
                  <Button
                    key={preset.id}
                    variant="choice"
                    selected={active}
                    role="radio"
                    aria-checked={active}
                    disabled={fontBusy}
                    onClick={() => void handleSelectFontStyle(preset.id)}
                    className="h-auto w-full justify-start gap-3 p-2.5"
                  >
                    <span
                      aria-hidden="true"
                      className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg border border-border/60 bg-background/70 text-base text-foreground"
                      style={{ fontFamily: resolveSampleFontFamily(preset.id, customFontReady) }}
                    >
                      {tr("appearance.fontSample")}
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-xs font-medium text-foreground">
                        {tr(preset.nameKey)}
                      </span>
                      <span className="mt-0.5 block truncate text-2xs text-muted-foreground">
                        {tr(preset.descriptionKey)}
                      </span>
                    </span>
                  </Button>
                );
              })}
            </div>

            <div className={CONTROL_TRACK}>
              <div
                className={buttonClass({
                  variant: "choice",
                  selected: customFontActive,
                  className: "flex h-auto w-full flex-wrap items-center justify-between gap-2.5 p-2.5",
                })}
              >
                <button
                  type="button"
                  role="radio"
                  aria-checked={customFontActive}
                  disabled={fontBusy}
                  onClick={() => void handleSelectFontStyle("custom")}
                  className="flex min-w-0 flex-1 items-center gap-3 rounded-md text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:pointer-events-none disabled:opacity-50"
                >
                  <span
                    aria-hidden="true"
                    className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg border border-border/60 bg-background/70 text-base text-foreground"
                    style={{ fontFamily: resolveSampleFontFamily("custom", customFontReady) }}
                  >
                    {tr("appearance.fontSample")}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-xs font-medium text-foreground">
                      {tr("appearance.fontStyle.custom")}
                    </span>
                    <span className="mt-0.5 block truncate text-2xs text-muted-foreground">
                      {hasCustomFont
                        ? tr("appearance.fontImported", { name: preference.customFontName })
                        : tr("appearance.fontFormats")}
                    </span>
                  </span>
                </button>

                <div className="flex shrink-0 items-center gap-1.5">
                  <input
                    ref={fontInputRef}
                    type="file"
                    accept=".ttf,.otf,.woff2,.woff"
                    aria-label={tr("appearance.fontImport")}
                    onChange={(event) => void handleCustomFontFile(event)}
                    className="hidden"
                  />
                  <Button
                    variant="secondary"
                    size="sm"
                    loading={fontBusy}
                    onClick={() => fontInputRef.current?.click()}
                  >
                    {fontBusy
                      ? tr("appearance.fontLoading")
                      : hasCustomFont
                        ? tr("appearance.fontReplace")
                        : tr("appearance.fontImport")}
                  </Button>
                  {hasCustomFont && (
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={fontBusy}
                      onClick={() => void handleRemoveCustomFont()}
                      className="enabled:hover:text-destructive"
                    >
                      {tr("appearance.fontRemove")}
                    </Button>
                  )}
                </div>
              </div>
            </div>
          </div>

          {fontError !== null && (
            <p role="alert" className="mt-2 text-xs text-destructive">
              {fontError}
            </p>
          )}
        </div>
      </SettingsGroup>

      {codex && (
        <p id="appearance-theme-locked" className="mt-4 rounded-lg bg-muted px-4 py-3 text-xs leading-relaxed text-muted-foreground">
          {tr("appearance.codexPaletteHint")}
        </p>
      )}

      <fieldset disabled={codex} aria-describedby={codex ? "appearance-theme-locked" : undefined} className="min-w-0 space-y-4">
        <SettingsGroup title={tr("settings.group.colors")} icon={Palette}>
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
          <div className="py-4">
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
                    <span>{SKIN_NAME_KEYS[skin.id] ? tr(SKIN_NAME_KEYS[skin.id]!) : skin.name}</span>
                  </Button>
                );
              })}

              <div className="relative">
                <Button
                  variant="choice"
                  selected={preference.skinId === "custom" && !codex}
                  disabled={skinsDisabled}
                  onClick={() => void update({ skinId: "custom", accentStyle: "skin" })}
                  className="h-auto gap-2 p-2 pr-3"
                >
                  <div
                    className="h-7 w-7 rounded-lg"
                    style={{ backgroundColor: customAccent }}
                  />
                  <span className="text-xs font-medium">{tr("appearance.custom")}</span>
                </Button>
                <label className={`absolute left-2 top-2 h-7 w-7 ${skinsDisabled ? "cursor-not-allowed" : "cursor-pointer"}`}>
                  <input
                    type="color"
                    disabled={skinsDisabled}
                    value={customAccent}
                    onChange={(e) => handleCustomAccentChange(e.target.value)}
                    className="absolute inset-0 h-full w-full cursor-pointer opacity-0 disabled:cursor-not-allowed"
                    aria-label={tr("appearance.customColor")}
                  />
                </label>
              </div>
            </div>
          </div>
        </SettingsGroup>
        <AppearanceSkinDetails />
        <SettingsGroup title={tr("settings.group.wallpaper")} icon={ImageIcon}>
          <div className="py-4">
            <div className="flex flex-wrap items-center gap-2 justify-between">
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
        </SettingsGroup>
      </fieldset>
      <SettingsGroup>
        <SettingRow
          title={tr("appearance.restoreDefaults")}
          description={tr("appearance.restoreDefaultsHint")}
        >
          <Button
            variant="outline"
            icon={<RotateCcw className="size-4" />}
            loading={fontBusy}
            onClick={() => void handleRestoreDefaults()}
          >
            {tr("common.restoreDefault")}
          </Button>
        </SettingRow>
      </SettingsGroup>
    </div>
  );
}

