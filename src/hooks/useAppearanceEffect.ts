import { useEffect, useLayoutEffect, useRef, useSyncExternalStore } from "react";
import { useAppearanceStore } from "@/stores/appearance";
import { SURFACE_TOKEN_KEYS, getSkin, hexToRgb, isLightColor, surfaceTokens } from "@/lib/skins";
import { getCoverPalette, subscribeCoverPalette } from "@/hooks/useCoverColor";
import { flushThemeSurfaceSwitch } from "@/lib/theme-switch";
import {
  isCustomFontLoaded,
  loadCustomFontFace,
  normalizeFontStyle,
  readStoredCustomFontData,
  resolveFontFamily,
  subscribeCustomFontState,
  unloadCustomFontFace,
} from "@/lib/fonts";

/**
 * 外观偏好应用（DESIGN §9.2 / R7）：
 * - mode → html 上的 .dark 类；system 模式挂 matchMedia 监听实时跟随
 * - skinId → 根据皮肤定义设置 --primary / --ring / --background / --sidebar / --sidebar-primary
 * - customColor → skinId="custom" 时覆盖主色
 * - followCoverColor → 优先使用 useCoverColor 派生的封面主题色板覆盖主色、底色、侧栏与表面层级
 * - bgImage → 设置 --bg-image CSS 变量，并把标题栏/侧栏底色派生为半透明的 --sidebar-surface，
 *   同时把页头渐隐的收尾色 --page-fade 放宽到 ~80% 不透明
 * - fontScale → html font-size（rem 基准，0.85–1.25）
 * - reduceMotion → html 上的 .reduce-motion 类
 */

/**
 * 有背景图时标题栏 / 侧边栏底色的不透明度（%）。
 * 壁纸层本身是 opacity-40，再叠这一层后壁纸的实际可见度约为 (100-该值)% × 40%。
 * 35 时约 26%：壁纸能看清，同时给侧栏那几行导航文字留了压底。
 */
const SIDEBAR_BG_ALPHA = 35;

/**
 * 有背景图时页头 hero 渐隐收尾色的不透明度（%）。
 * 原先收尾色是实底 --background，页头底部会在壁纸上压出一条本色带，
 * 与紧邻的内容区（半透明砖，壁纸透出）之间出现明显接缝。
 * 80 是折中：壁纸连得过去，底下的模糊封面仍被压住，页头文字对比度不受影响。
 */
const PAGE_FADE_ALPHA = 80;

export function useAppearanceEffect(): void {
  const preference = useAppearanceStore((s) => s.preference);
  const load = useAppearanceStore((s) => s.load);
  const loaded = useAppearanceStore((s) => s.loaded);
  const coverPalette = useSyncExternalStore(
    subscribeCoverPalette,
    getCoverPalette,
    getCoverPalette,
  );
  const {
    uiTheme,
    mode,
    fontScale,
    fontStyle,
    customFontName,
    reduceMotion,
    skinId,
    followCoverColor,
    customColor,
    bgImage,
    cardStyle,
    accentStyle,
    coverRadius,
    wallpaperOpacity,
    customPalette,
  } = preference;

  // 启动时从 SQLite 读一次
  useEffect(() => {
    if (!loaded) void load();
  }, [loaded, load]);

  const previousSurfaceRef = useRef<{ isDark: boolean; codex: boolean } | null>(null);

  // 亮暗模式 + 皮肤配色
  useLayoutEffect(() => {
    const root = document.documentElement;
    const skin = getSkin(skinId, customColor);
    const codex = uiTheme === "codex";
    const coverTintEnabled = !codex && followCoverColor;
    const activeCoverPalette = coverTintEnabled ? coverPalette : null;
    const hasWallpaper = !codex && bgImage.length > 0;

    const apply = (): void => {
      const isDark =
        mode === "dark" ||
        (mode === "system" &&
          window.matchMedia("(prefers-color-scheme: dark)").matches);
      root.classList.toggle("dark", isDark);
      root.style.colorScheme = isDark ? "dark" : "light";
      root.dataset.uiTheme = codex ? "codex" : "default";

      const paletteSource = activeCoverPalette ?? skin;
      const customModePalette =
        !codex && skinId === "custom" && activeCoverPalette === null
          ? customPalette?.[isDark ? "dark" : "light"] ?? null
          : null;
      const accentOverride =
        accentStyle === "mono"
          ? isDark ? "#f3f1ec" : "#181715"
          : accentStyle === "crimson"
            ? isDark ? "#d64e54" : "#c43b41"
            : accentStyle === "brass"
              ? isDark ? "#d4a86a" : "#9b733e"
              : null;
      const activePrimary = activeCoverPalette !== null
        ? (isDark ? paletteSource.primaryDark : paletteSource.primaryLight)
        : accentOverride ?? customModePalette?.accent ??
          (isDark ? paletteSource.primaryDark : paletteSource.primaryLight);
      const activeBg = codex
        ? "var(--codex-background)"
        : activeCoverPalette !== null
          ? isDark ? paletteSource.bgDark : paletteSource.bgLight
          : customModePalette?.background ?? (isDark ? paletteSource.bgDark : paletteSource.bgLight);
      const activeSidebar = codex
        ? "var(--codex-sidebar)"
        : activeCoverPalette !== null
          ? isDark ? paletteSource.sidebarDark : paletteSource.sidebarLight
          : customModePalette?.surface ?? (isDark ? paletteSource.sidebarDark : paletteSource.sidebarLight);
      const primary = codex ? "var(--foreground)" : activePrimary;
      if (activeCoverPalette !== null) {
        root.style.setProperty("--cover-primary", activePrimary);
      } else {
        root.style.removeProperty("--cover-primary");
      }
      root.style.setProperty("--primary", primary);
      root.style.setProperty("--ring", primary);
      root.style.setProperty("--background", activeBg);
      // 表面层级（卡片 / 弹层 / 次级 / 描边…）跟随皮肤底色派生，让暖色、冷色皮肤的
      // 卡片与底色同族。Codex 有自己写死的一套中性令牌，这里必须让出（移除内联值），
      // 否则内联样式会盖过 :root[data-ui-theme="codex"] 里的定义。
      const surfaces = codex
        ? null
        : surfaceTokens(
            activeBg,
            activeSidebar,
            isDark,
            customModePalette
              ? {
                  "--card": customModePalette.surface,
                  "--popover": customModePalette.surface,
                  "--border": customModePalette.border,
                  "--input": customModePalette.border,
                }
              : undefined,
          );
      for (const key of SURFACE_TOKEN_KEYS) {
        if (surfaces) root.style.setProperty(key, surfaces[key]);
        else root.style.removeProperty(key);
      }
      for (const key of ["--foreground", "--card-foreground", "--popover-foreground", "--secondary-foreground", "--accent-foreground", "--sidebar-foreground"]) {
        if (customModePalette) root.style.setProperty(key, customModePalette.text);
        else root.style.removeProperty(key);
      }
      if (customModePalette) {
        root.style.setProperty("--muted-foreground", customModePalette.textMuted);
      } else {
        root.style.removeProperty("--muted-foreground");
      }
      root.style.setProperty("--sidebar-base", activeSidebar);
      root.style.setProperty("--sidebar", activeSidebar);
      // 标题栏 / 侧边栏的底色（消费方统一用 bg-[color:var(--sidebar-surface)]）。
      // 设了背景图时必须半透明：这两块原先是不透明底色，会把最底层那张壁纸整块挡住，
      // 于是壁纸只铺在内容区。无背景图时与 --sidebar 完全相同，外观零变化。
      root.style.setProperty(
        "--sidebar-surface",
        hasWallpaper
          ? `color-mix(in srgb, ${activeSidebar} ${SIDEBAR_BG_ALPHA}%, transparent)`
          : activeSidebar,
      );
      // 页头 hero 渐隐的收尾色（--page-fade）。无背景图时等同 --background，
      // 有背景图时留 20% 缝隙让壁纸连过页头 —— 与 --sidebar-surface 同一套思路。
      root.style.setProperty(
        "--page-fade",
        hasWallpaper
          ? `color-mix(in srgb, ${activeBg} ${PAGE_FADE_ALPHA}%, transparent)`
          : activeBg,
      );
      root.style.setProperty("--sidebar-primary", primary);
      const primaryRgb = codex ? null : hexToRgb(activePrimary);
      const primaryForeground = codex
        ? "var(--background)"
        : primaryRgb && isLightColor(primaryRgb[0], primaryRgb[1], primaryRgb[2])
          ? "#1a1a1a"
          : "#ffffff";
      root.style.setProperty("--primary-foreground", primaryForeground);
      root.style.setProperty("--sidebar-primary-foreground", primaryForeground);
      const previousSurface = previousSurfaceRef.current;
      if (
        previousSurface !== null &&
        (previousSurface.isDark !== isDark || previousSurface.codex !== codex)
      ) {
        flushThemeSurfaceSwitch();
      }
      previousSurfaceRef.current = { isDark, codex };
    };

    if (mode !== "system") {
      apply();
      return;
    }

    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    apply();
    mq.addEventListener("change", apply);
    return () => mq.removeEventListener("change", apply);
  }, [uiTheme, mode, skinId, followCoverColor, customColor, bgImage, cardStyle, accentStyle, customPalette, coverPalette]);

  // 背景图片
  useEffect(() => {
    document.documentElement.style.setProperty(
      "--bg-image",
      uiTheme === "codex" ? "" : bgImage || "",
    );
  }, [uiTheme, bgImage]);

  // 字体缩放：rAF 合并写入 + font-size 平滑过渡，避免拖动滑块时逐帧回流抖动
  useEffect(() => {
    const root = document.documentElement;
    const scale = Math.min(1.25, Math.max(0.85, fontScale || 1));
    root.style.transition = reduceMotion ? "" : "font-size 120ms ease-soft";
    const raf = requestAnimationFrame(() => {
      root.style.fontSize = `${16 * scale}px`;
    });
    return () => {
      cancelAnimationFrame(raf);
      root.style.fontSize = "";
      root.style.transition = "";
    };
  }, [fontScale, reduceMotion]);

  // 字体风格与自定义字体同步（主窗与迷你窗共用，默认 studio = 内置 QtStudioSans）
  useEffect(() => {
    const root = document.documentElement;
    const resolvedStyle = normalizeFontStyle(fontStyle);
    const hasCustomName = customFontName.trim().length > 0;
    let cancelled = false;

    const applyFont = (): void => {
      root.style.setProperty(
        "--app-font-family",
        resolveFontFamily(resolvedStyle, isCustomFontLoaded()),
      );
      root.dataset.fontStyle = resolvedStyle;
    };

    if (!hasCustomName && resolvedStyle !== "custom" && isCustomFontLoaded()) {
      unloadCustomFontFace();
    }

    applyFont();
    const unsubscribe = subscribeCustomFontState(applyFont);

    if ((resolvedStyle === "custom" || hasCustomName) && !isCustomFontLoaded()) {
      void readStoredCustomFontData().then(async (storedData) => {
        if (cancelled || !storedData) return;
        await loadCustomFontFace(storedData);
      });
    }

    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [fontStyle, customFontName]);

  // 减弱动效
  useEffect(() => {
    document.documentElement.classList.toggle("reduce-motion", reduceMotion);
  }, [reduceMotion]);

  // 皮肤系统 data 属性
  useEffect(() => {
    document.documentElement.dataset.skin = skinId;
    document.documentElement.dataset.followCover = uiTheme !== "codex" && followCoverColor ? "1" : "0";
    document.documentElement.dataset.cardStyle = cardStyle;
    document.documentElement.dataset.coverRadius = coverRadius;
    document.documentElement.dataset.wallpaperOpacity = wallpaperOpacity;
  }, [uiTheme, skinId, followCoverColor, cardStyle, coverRadius, wallpaperOpacity]);
}
