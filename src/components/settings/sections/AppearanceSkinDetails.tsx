import { useState } from "react";
import { Segmented, SettingRow } from "../controls";
import { CONTROL_TRACK } from "@/components/ui";
import { createCustomPalette } from "@/lib/skins";
import { useT, type BaseMessageKey } from "@/lib/i18n";
import { useAppearanceStore } from "@/stores/appearance";
import type { AppearanceColorSet, CustomAppearancePalette } from "@/types";

type PaletteField = keyof AppearanceColorSet;
type PaletteMode = keyof CustomAppearancePalette;

const COLOR_FIELDS: { key: PaletteField; label: BaseMessageKey }[] = [
  { key: "accent", label: "appearance.palette.accent" },
  { key: "background", label: "appearance.palette.background" },
  { key: "surface", label: "appearance.palette.surface" },
  { key: "text", label: "appearance.palette.text" },
  { key: "textMuted", label: "appearance.palette.textMuted" },
  { key: "border", label: "appearance.palette.border" },
];

export function AppearanceSkinDetails(): React.JSX.Element {
  const tr = useT();
  const preference = useAppearanceStore((state) => state.preference);
  const update = useAppearanceStore((state) => state.update);
  const [paletteMode, setPaletteMode] = useState<PaletteMode>(() =>
    preference.mode === "dark" ||
    (preference.mode === "system" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-color-scheme: dark)").matches)
      ? "dark"
      : "light",
  );
  const palette = preference.customPalette ?? createCustomPalette(preference.skinId, preference.customColor);

  const updateColor = (field: PaletteField, color: string): void => {
    const nextPalette: CustomAppearancePalette = {
      ...(preference.customPalette ?? createCustomPalette(preference.skinId, preference.customColor)),
      [paletteMode]: {
        ...palette[paletteMode],
        [field]: color,
      },
    };
    void update({
      skinId: "custom",
      customPalette: nextPalette,
      ...(field === "accent" ? { accentStyle: "skin", customColor: color } : {}),
    });
  };

  return (
    <div className="border-t border-border py-4">
      <h3 className="text-sm font-medium">{tr("appearance.skinDetails")}</h3>
      <div className="mt-2 divide-y divide-border/70">
        <SettingRow title={tr("appearance.cardStyle")} description={tr("appearance.cardStyleHint")}>
          <Segmented
            value={preference.cardStyle}
            label={tr("appearance.cardStyle")}
            options={[
              { value: "flat", label: tr("appearance.cardStyle.flat") },
              { value: "outlined", label: tr("appearance.cardStyle.outlined") },
            ]}
            onChange={(cardStyle) => void update({ cardStyle })}
          />
        </SettingRow>

        <SettingRow title={tr("appearance.accentStyle")} description={tr("appearance.accentStyleHint")}>
          <Segmented
            value={preference.accentStyle}
            label={tr("appearance.accentStyle")}
            options={[
              { value: "skin", label: tr("appearance.accentStyle.skin") },
              { value: "mono", label: tr("appearance.accentStyle.mono") },
              { value: "crimson", label: tr("appearance.accentStyle.crimson") },
              { value: "brass", label: tr("appearance.accentStyle.brass") },
            ]}
            onChange={(accentStyle) => void update({ accentStyle })}
          />
        </SettingRow>

        <SettingRow title={tr("appearance.coverRadius")} description={tr("appearance.coverRadiusHint")}>
          <Segmented
            value={preference.coverRadius}
            label={tr("appearance.coverRadius")}
            options={[
              { value: "sharp", label: tr("appearance.coverRadius.sharp") },
              { value: "soft", label: tr("appearance.coverRadius.soft") },
            ]}
            onChange={(coverRadius) => void update({ coverRadius })}
          />
        </SettingRow>

        <SettingRow title={tr("appearance.wallpaperOpacity")} description={tr("appearance.wallpaperOpacityHint")}>
          <Segmented
            value={preference.wallpaperOpacity}
            label={tr("appearance.wallpaperOpacity")}
            options={[
              { value: "light", label: tr("appearance.wallpaperOpacity.light") },
              { value: "medium", label: tr("appearance.wallpaperOpacity.medium") },
              { value: "strong", label: tr("appearance.wallpaperOpacity.strong") },
            ]}
            onChange={(wallpaperOpacity) => void update({ wallpaperOpacity })}
          />
        </SettingRow>
      </div>

      <div className="mt-4 border-t border-border/70 pt-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h4 className="text-sm font-medium">{tr("appearance.customPalette")}</h4>
            <p className="mt-0.5 text-xs text-muted-foreground">{tr("appearance.customPaletteHint")}</p>
          </div>
          <Segmented<PaletteMode>
            value={paletteMode}
            label={tr("appearance.customPalette")}
            options={[
              { value: "light", label: tr("appearance.palette.light") },
              { value: "dark", label: tr("appearance.palette.dark") },
            ]}
            onChange={setPaletteMode}
          />
        </div>
        <div className={`mt-3 grid grid-cols-2 gap-2 sm:grid-cols-3 ${CONTROL_TRACK}`}>
          {COLOR_FIELDS.map(({ key, label }) => (
            <label key={key} className="flex min-w-0 items-center gap-2 rounded-md border border-border/70 bg-background/50 px-2 py-2">
              <input
                type="color"
                value={palette[paletteMode][key]}
                onChange={(event) => updateColor(key, event.target.value)}
                aria-label={tr(label)}
                className="h-7 w-8 shrink-0 cursor-pointer rounded border-0 bg-transparent p-0"
              />
              <span className="min-w-0 flex-1 truncate text-xs">{tr(label)}</span>
              <code className="shrink-0 text-2xs text-muted-foreground">{palette[paletteMode][key]}</code>
            </label>
          ))}
        </div>
      </div>
    </div>
  );
}
