import { useEffect } from "react";
import { useAppearanceStore } from "@/stores/appearance";
import { SURFACE_TOKEN_KEYS, getSkin, hexToRgb, isLightColor, surfaceTokens } from "@/lib/skins";
import {
  isCustomFontLoaded,
  loadCustomFontFace,
  normalizeFontStyle,
  readStoredCustomFontData,
  resolveFontFamily,
  subscribeCustomFontState,
  unloadCustomFontFace,
} from "@/lib/fonts";
import type { AppearancePreference } from "@/types";

/**
 * 外观偏好应用（DESIGN §9.2 / R7）：
 * - mode → html 上的 .dark 类；system 模式挂 matchMedia 监听实时跟随
 * - skinId → 根据皮肤定义设置 --primary / --ring / --background / --sidebar / --sidebar-primary
 * - customColor → skinId="custom" 时覆盖主色
 * - followCoverColor → --primary 优先使用 --cover-primary（由 useCoverColor 设置）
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

/**
 * 非跟随封面时按皮肤主色明度设置 --primary-foreground（亮主色配深色前景）。
 * useCoverColor 离开跟随态时也用它交还前景色管理权 —— 两处必须同一口径，
 * 否则将来改这里会漏掉离开跟随态的恢复路径。
 */
export function applySkinPrimaryForeground(preference: AppearancePreference): void {
  if (preference.uiTheme === "codex") {
    document.documentElement.style.setProperty("--primary-foreground", "var(--background)");
    return;
  }
  const skin = getSkin(preference.skinId, preference.customColor);
  const isDark =
    preference.mode === "dark" ||
    (preference.mode === "system" &&
      window.matchMedia("(prefers-color-scheme: dark)").matches);
  const skinPrimary = isDark ? skin.primaryDark : skin.primaryLight;
  const rgb = hexToRgb(skinPrimary);
  document.documentElement.style.setProperty(
    "--primary-foreground",
    rgb && isLightColor(rgb[0], rgb[1], rgb[2]) ? "#1a1a1a" : "#ffffff",
  );
}

export function useAppearanceEffect(): void {
  const preference = useAppearanceStore((s) => s.preference);
  const load = useAppearanceStore((s) => s.load);
  const loaded = useAppearanceStore((s) => s.loaded);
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
  } = preference;

  // 启动时从 SQLite 读一次
  useEffect(() => {
    if (!loaded) void load();
  }, [loaded, load]);

  // 亮暗模式 + 皮肤配色
  useEffect(() => {
    const root = document.documentElement;
    const skin = getSkin(skinId, customColor);
    const codex = uiTheme === "codex";
    const coverTintEnabled = !codex && followCoverColor;
    const hasWallpaper = !codex && bgImage.length > 0;

    const apply = (): void => {
      const isDark =
        mode === "dark" ||
        (mode === "system" &&
          window.matchMedia("(prefers-color-scheme: dark)").matches);
      root.classList.toggle("dark", isDark);
      root.dataset.uiTheme = codex ? "codex" : "default";

      const skinPrimary = isDark ? skin.primaryDark : skin.primaryLight;
      const skinBg = codex
        ? "var(--codex-background)"
        : isDark ? skin.bgDark : skin.bgLight;
      const skinSidebar = codex
        ? "var(--codex-sidebar)"
        : isDark ? skin.sidebarDark : skin.sidebarLight;
      const primary = codex
        ? "var(--foreground)"
        : coverTintEnabled ? `var(--cover-primary, ${skinPrimary})` : skinPrimary;
      root.style.setProperty("--primary", primary);
      root.style.setProperty("--ring", primary);
      root.style.setProperty("--background", skinBg);
      // 表面层级（卡片 / 弹层 / 次级 / 描边…）跟随皮肤底色派生，让暖色、冷色皮肤的
      // 卡片与底色同族。Codex 有自己写死的一套中性令牌，这里必须让出（移除内联值），
      // 否则内联样式会盖过 :root[data-ui-theme="codex"] 里的定义。
      const surfaces = codex
        ? null
        : surfaceTokens(skinBg, skinSidebar, isDark);
      for (const key of SURFACE_TOKEN_KEYS) {
        if (surfaces) root.style.setProperty(key, surfaces[key]);
        else root.style.removeProperty(key);
      }
      // --sidebar-base 始终是皮肤底色（不含封面色），作为 --sidebar 混合的基准。
      // 跟随封面时让侧栏底色也被封面色轻染：基准色是 CSS 变量而非 JS 计算值，
      // 所以深浅模式切换或换肤后 mix 会自动重算，不用等下一次切歌。
      // 注意：--sidebar 在此可能是 color-mix() 表达式，消费方不要再叠透明度修饰符
      // （Tailwind 的 bg-sidebar/60 会再包一层 color-mix）；需要半透明用 --sidebar-surface。
      root.style.setProperty("--sidebar-base", skinSidebar);
      const sidebarColor = coverTintEnabled
        ? `color-mix(in srgb, var(--cover-primary, var(--sidebar-base)) 6%, var(--sidebar-base))`
        : skinSidebar;
      root.style.setProperty("--sidebar", sidebarColor);
      // 标题栏 / 侧边栏的底色（消费方统一用 bg-[color:var(--sidebar-surface)]）。
      // 设了背景图时必须半透明：这两块原先是不透明底色，会把最底层那张壁纸整块挡住，
      // 于是壁纸只铺在内容区。无背景图时与 --sidebar 完全相同，外观零变化。
      root.style.setProperty(
        "--sidebar-surface",
        hasWallpaper
          ? `color-mix(in srgb, ${sidebarColor} ${SIDEBAR_BG_ALPHA}%, transparent)`
          : sidebarColor,
      );
      // 页头 hero 渐隐的收尾色（--page-fade）。无背景图时等同 --background，
      // 有背景图时留 20% 缝隙让壁纸连过页头 —— 与 --sidebar-surface 同一套思路。
      root.style.setProperty(
        "--page-fade",
        hasWallpaper
          ? `color-mix(in srgb, ${skinBg} ${PAGE_FADE_ALPHA}%, transparent)`
          : skinBg,
      );
      root.style.setProperty("--sidebar-primary", primary);
      root.style.setProperty("--sidebar-primary-foreground", codex ? "var(--background)" : "#ffffff");

      // 封面取色模式下由 useCoverColor 管理前景色，此处不覆盖。
      // 皮肤主色同样要按明度翻转前景色：森林 #4ade80 / 暖阳 #fb923c / 深海 #38bdf8 /
      // 樱花 #f472b6 这些亮主色配白字只有 1.7~2.3:1，主色实心按钮上的图标文字会糊掉，
      // 也让「已开启」态失去对比。解析不出十六进制（非常规自定义色）时回退白字。
      if (!coverTintEnabled || !root.style.getPropertyValue("--cover-primary")) {
        applySkinPrimaryForeground(preference);
      }
    };

    if (mode !== "system") {
      apply();
      return;
    }

    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    apply();
    mq.addEventListener("change", apply);
    return () => mq.removeEventListener("change", apply);
    // preference 只为 applySkinPrimaryForeground 读 mode/skinId/customColor，
    // 三者已在依赖里；对象身份会随 fontScale/reduceMotion 等无关字段变化，
    // 整体入依赖反而导致无关重跑，故刻意不列。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [uiTheme, mode, skinId, followCoverColor, customColor, bgImage]);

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
  }, [uiTheme, skinId, followCoverColor]);
}
