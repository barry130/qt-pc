/**
 * 皮肤系统（DESIGN §9.2 skinId / R7 followCoverColor）。
 * 内置 5 套皮肤（SKINS 表）+ 一套由 getSkin() 按自定义主色合成的 "custom"，每套定义：
 * - 主色（primary）：按钮/链接/激活态
 * - 背景色（bg）：主区域底色，带皮肤色相微调
 * - 侧边栏色（sidebar）：侧边栏底色，比背景深/浅一档
 * 支持从专辑封面提取主色，动态覆盖 --primary。
 */
import type { AppearanceColorSet, CustomAppearancePalette } from "@/types";

export interface SkinDef {
  id: string;
  name: string;
  /** 浅色模式主色 */
  primaryLight: string;
  /** 深色模式主色 */
  primaryDark: string;
  /** 浅色模式背景色 */
  bgLight: string;
  /** 深色模式背景色 */
  bgDark: string;
  /** 浅色模式侧边栏色 */
  sidebarLight: string;
  /** 深色模式侧边栏色 */
  sidebarDark: string;
}

export interface CoverThemePalette {
  primaryLight: string;
  primaryDark: string;
  bgLight: string;
  bgDark: string;
  sidebarLight: string;
  sidebarDark: string;
}

export const SKINS: SkinDef[] = [
  {
    // 默认皮肤（2026-12-01 简约化）：底色与侧栏改为近中性的石墨 / 浅灰，
    // 靛蓝只留在主色上。原先深底 #0F0F23、侧栏 #14142B 整片带蓝紫，
    // 与封面色、皮肤主色同时出现时画面颜色过多。
    id: "default",
    name: "默认",
    primaryLight: "#4f46e5",
    primaryDark: "#6366f1",
    bgLight: "#ffffff",
    bgDark: "#161618",
    sidebarLight: "#f7f7f8",
    sidebarDark: "#121214",
  },
  {
    id: "sakura",
    name: "樱花",
    primaryLight: "#ec4899",
    primaryDark: "#f472b6",
    bgLight: "#fff5f8",
    bgDark: "#1a1518",
    sidebarLight: "#fef0f5",
    sidebarDark: "#262024",
  },
  {
    id: "ocean",
    name: "深海",
    primaryLight: "#0ea5e9",
    primaryDark: "#38bdf8",
    bgLight: "#f0f9ff",
    bgDark: "#151a1f",
    sidebarLight: "#e0f2fe",
    sidebarDark: "#20262c",
  },
  {
    id: "forest",
    name: "森林",
    primaryLight: "#22c55e",
    primaryDark: "#4ade80",
    bgLight: "#f0fdf4",
    bgDark: "#151f1a",
    sidebarLight: "#dcfce7",
    sidebarDark: "#202c26",
  },
  {
    id: "sunset",
    name: "暖阳",
    primaryLight: "#f97316",
    primaryDark: "#fb923c",
    bgLight: "#fff7ed",
    bgDark: "#1f1a15",
    sidebarLight: "#ffedd5",
    sidebarDark: "#2c2620",
  },
  {
    id: "obsidian",
    name: "Obsidian",
    primaryLight: "#181715",
    primaryDark: "#f3f1ec",
    bgLight: "#f4f1ea",
    bgDark: "#0e0f12",
    sidebarLight: "#ece9e2",
    sidebarDark: "#17191f",
  },
  {
    id: "brass",
    name: "Brass",
    primaryLight: "#9b733e",
    primaryDark: "#d4a86a",
    bgLight: "#f3efe6",
    bgDark: "#100f0d",
    sidebarLight: "#eae5da",
    sidebarDark: "#1a1815",
  },
  {
    id: "celadon",
    name: "Celadon",
    primaryLight: "#38685f",
    primaryDark: "#72afa2",
    bgLight: "#eff3f0",
    bgDark: "#0e1413",
    sidebarLight: "#e5ece8",
    sidebarDark: "#151e1c",
  },
  {
    id: "slate",
    name: "Slate",
    primaryLight: "#466185",
    primaryDark: "#8ba9cc",
    bgLight: "#eef1f5",
    bgDark: "#0f1319",
    sidebarLight: "#e4e9f0",
    sidebarDark: "#161c26",
  },
  {
    id: "aurora",
    name: "Aurora",
    primaryLight: "#6456d6",
    primaryDark: "#9c90f2",
    bgLight: "#f0eff8",
    bgDark: "#131220",
    sidebarLight: "#e8e7f3",
    sidebarDark: "#19182b",
  },
  {
    id: "blossom",
    name: "Blossom",
    primaryLight: "#c44776",
    primaryDark: "#ec82aa",
    bgLight: "#f9f0f4",
    bgDark: "#181016",
    sidebarLight: "#f1e5eb",
    sidebarDark: "#21161e",
  },
];

export function getSkin(id: string, customColor?: string): SkinDef {
  if (id === "custom" && customColor) {
    return {
      id: "custom",
      name: "自定义",
      primaryLight: customColor,
      primaryDark: customColor,
      bgLight: "#ffffff",
      bgDark: "#171717",
      sidebarLight: "#f8f9fa",
      sidebarDark: "#1f1f1f",
    };
  }
  return SKINS.find((s) => s.id === id) ?? SKINS[0];
}

export function createCustomPalette(skinId: string, customColor: string): CustomAppearancePalette {
  const skin = getSkin(skinId, customColor);
  const createMode = (dark: boolean): AppearanceColorSet => {
    const background = dark ? skin.bgDark : skin.bgLight;
    const sidebar = dark ? skin.sidebarDark : skin.sidebarLight;
    const surfaces = surfaceTokens(background, sidebar, dark);
    return {
      accent: dark ? skin.primaryDark : skin.primaryLight,
      background,
      surface: surfaces?.["--card"] ?? background,
      text: dark ? "#f4f4f5" : "#18181b",
      textMuted: dark ? "#a1a1aa" : "#73737b",
      border: surfaces?.["--border"] ?? (dark ? "#343436" : "#e1e1e1"),
    };
  };
  return { light: createMode(false), dark: createMode(true) };
}

export function normalizeCustomPalette(
  value: unknown,
  fallback: CustomAppearancePalette,
): CustomAppearancePalette {
  const candidate = value as Partial<CustomAppearancePalette> | null;
  const normalizeMode = (mode: unknown, defaults: AppearanceColorSet): AppearanceColorSet => {
    const colors = mode as Partial<AppearanceColorSet> | null;
    const color = (key: keyof AppearanceColorSet): string =>
      typeof colors?.[key] === "string" && /^#[\da-f]{6}$/i.test(colors[key]!)
        ? colors[key]!
        : defaults[key];
    return {
      accent: color("accent"),
      background: color("background"),
      surface: color("surface"),
      text: color("text"),
      textMuted: color("textMuted"),
      border: color("border"),
    };
  };
  return {
    light: normalizeMode(candidate?.light, fallback.light),
    dark: normalizeMode(candidate?.dark, fallback.dark),
  };
}

/**
 * 由皮肤底色派生的表面层级（卡片 / 弹层 / 次级填充 / 描边 / 侧栏选中…）。
 *
 * 表面一律从「当前底色」出发混入少量墨色（浅色）或白色（深色），而不是写死一套
 * 中性灰：这样樱花、暖阳等皮肤的卡片与描边会跟着底色带一点同族色调，
 * 不会出现「暖色底 + 冷灰卡片」。输出是十六进制实色，canvas（分享卡片）与
 * parseCssColor 都能直接用。底色解析不出来（非常规自定义值）时返回 null，
 * 调用方回退 index.css 里的静态令牌。
 */
export const SURFACE_TOKEN_KEYS = [
  "--card",
  "--popover",
  "--secondary",
  "--muted",
  "--accent",
  "--border",
  "--input",
  "--sidebar-accent",
  "--sidebar-border",
] as const;

export type SurfaceTokens = Record<(typeof SURFACE_TOKEN_KEYS)[number], string>;

const LIGHT_INK: Rgb = [24, 24, 27];
const DARK_INK: Rgb = [255, 255, 255];

/** 混入墨色的占比：数值越大离底色越远（浅色向暗、深色向亮） */
const SURFACE_STEPS = {
  light: { card: 0, popover: 0, secondary: 0.045, muted: 0.04, accent: 0.065, border: 0.085, input: 0.13, sidebarAccent: 0.055, sidebarBorder: 0.075 },
  dark: { card: 0.045, popover: 0.07, secondary: 0.08, muted: 0.055, accent: 0.1, border: 0.09, input: 0.13, sidebarAccent: 0.07, sidebarBorder: 0.07 },
} as const;

function rgbToHex([r, g, b]: Rgb): string {
  return "#" + [r, g, b].map((c) => c.toString(16).padStart(2, "0")).join("");
}

export type SurfaceTokenOverrides = Partial<Pick<SurfaceTokens, "--card" | "--popover" | "--border" | "--input">>;

export function surfaceTokens(
  background: string,
  sidebar: string,
  dark: boolean,
  overrides?: SurfaceTokenOverrides,
): SurfaceTokens | null {
  const bg = hexToRgb(background);
  const side = hexToRgb(sidebar) ?? bg;
  if (!bg || !side) return null;
  const ink = dark ? DARK_INK : LIGHT_INK;
  const s = dark ? SURFACE_STEPS.dark : SURFACE_STEPS.light;
  const on = (base: Rgb, w: number): string => rgbToHex(mixRgb(ink, base, w));
  return {
    // 浅色卡片保持纯白：底色本身就接近白，卡片靠描边与阴影分层
    "--card": overrides?.["--card"] ?? (dark ? on(bg, s.card) : "#ffffff"),
    "--popover": overrides?.["--popover"] ?? (dark ? on(bg, s.popover) : "#ffffff"),
    "--secondary": on(bg, s.secondary),
    "--muted": on(bg, s.muted),
    "--accent": on(bg, s.accent),
    "--border": overrides?.["--border"] ?? on(bg, s.border),
    "--input": overrides?.["--input"] ?? on(bg, s.input),
    "--sidebar-accent": on(side, s.sidebarAccent),
    "--sidebar-border": on(side, s.sidebarBorder),
  };
}

/** 判断 RGB 颜色是否偏亮（需要暗色前景文本） */
export function isLightColor(r: number, g: number, b: number): boolean {
  const luminance = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
  return luminance > 0.6;
}

/**
 * 解析 `#rgb` / `#rrggbb` 为 [r, g, b]。
 * 解析失败（自定义色不是十六进制等）返回 null，由调用方回退默认前景色。
 */
export function hexToRgb(hex: string): [number, number, number] | null {
  const m = hex.trim().match(/^#?([0-9a-f]{3}|[0-9a-f]{6})$/i);
  if (!m) return null;
  let h = m[1];
  if (h.length === 3) h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
  return [
    parseInt(h.slice(0, 2), 16),
    parseInt(h.slice(2, 4), 16),
    parseInt(h.slice(4, 6), 16),
  ];
}

/**
 * 封面取色缓存容量上限。封面 URL 可能来自任意外链（切歌 / 换源都会带来新
 * 键），进程生命期内不设限会随播放历史无限增长。Map 保持插入序：超限淘汰
 * 最旧键、命中时重新插入刷新位置（近似 LRU）。
 */
const COVER_CACHE_MAX = 256;

function cacheGet<T>(cache: Map<string, T>, url: string): T | undefined {
  if (!cache.has(url)) return undefined;
  const value = cache.get(url)!;
  cache.delete(url);
  cache.set(url, value);
  return value;
}

function cacheSet<T>(cache: Map<string, T>, url: string, value: T): T {
  if (!cache.has(url) && cache.size >= COVER_CACHE_MAX) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(url, value);
  return value;
}

const coverColorCache = new Map<string, string | null>();

/**
 * 已解码封面的共享缓存 + 在飞去重。
 *
 * 主色与「醒目主色」都要同一张封面：原先两个函数各自 fetch + 解码一遍，播放页
 * 一进就白付一次网络往返 + 一次解码。这里把「下载并解码成 Image」收成一份，
 * 两个取色函数只负责各自的画布采样。
 */
const coverImageCache = new Map<string, HTMLImageElement | null>();
const coverImageInflight = new Map<string, Promise<HTMLImageElement | null>>();

async function loadCoverImage(url: string): Promise<HTMLImageElement | null> {
  const hit = cacheGet(coverImageCache, url);
  if (hit !== undefined) return hit;
  const pending = coverImageInflight.get(url);
  if (pending) return pending;

  const task = (async (): Promise<HTMLImageElement | null> => {
    try {
      const directUrl = /^(data:|blob:)/i.test(url);
      let imageSrc = url;
      let createdBlobUrl: string | null = null;
      if (!directUrl) {
        const response = await fetch(url);
        if (!response.ok) return null;
        const blob = await response.blob();
        createdBlobUrl = URL.createObjectURL(blob);
        imageSrc = createdBlobUrl;
      }
      const img = new Image();
      try {
        await new Promise<void>((resolve, reject) => {
          img.onload = () => resolve();
          img.onerror = () => reject(new Error("image load failed"));
          img.src = imageSrc;
        });
      } finally {
        // 解码完成即可释放 blob URL：Image 已持有位图，后续 drawImage 照常可用
        if (createdBlobUrl !== null) {
          URL.revokeObjectURL(createdBlobUrl);
        }
      }
      if (img.naturalWidth === 1 && img.naturalHeight === 1) {
        return null;
      }
      return img;
    } catch {
      return null;
    }
  })();

  coverImageInflight.set(url, task);
  try {
    const img = await task;
    if (img !== null) {
      cacheSet(coverImageCache, url, img);
    }
    return img;
  } finally {
    coverImageInflight.delete(url);
  }
}

const HUE_BUCKET_COUNT = 36;

function clampUnit(value: number, minValue: number, maxValue: number): number {
  return Math.min(maxValue, Math.max(minValue, value));
}

/**
 * 从 RGBA 采样数据中按色相桶聚类提取最具代表性的封面主色，
 * 避免暗底/人像封面按全图均值算成发灰发黑的暗褐色。
 * 纯黑白灰阶或全透明图返回 null。
 */
export function pickDominantCoverColor(rgba: Uint8ClampedArray): Rgb | null {
  const bucketWeight = new Float64Array(HUE_BUCKET_COUNT);
  const bucketRed = new Float64Array(HUE_BUCKET_COUNT);
  const bucketGreen = new Float64Array(HUE_BUCKET_COUNT);
  const bucketBlue = new Float64Array(HUE_BUCKET_COUNT);

  let opaqueCount = 0;
  let colorfulCount = 0;

  for (let offset = 0; offset + 3 < rgba.length; offset += 4) {
    if (rgba[offset + 3] < 128) continue;
    opaqueCount++;
    const red = rgba[offset];
    const green = rgba[offset + 1];
    const blue = rgba[offset + 2];
    const maxChannel = Math.max(red, green, blue);
    const minChannel = Math.min(red, green, blue);
    if (maxChannel - minChannel < 18) continue;

    const [hue, sat, light] = rgbToHsl(red, green, blue);
    if (sat < 0.12 || light < 0.06 || light > 0.95) continue;

    const lightWeight = Math.max(0.15, 1 - Math.abs(light - 0.5) * 1.35);
    const weight = Math.pow(sat, 1.35) * lightWeight;
    const bin = Math.floor(hue / 10) % HUE_BUCKET_COUNT;
    bucketWeight[bin] += weight;
    bucketRed[bin] += red * weight;
    bucketGreen[bin] += green * weight;
    bucketBlue[bin] += blue * weight;
    colorfulCount++;
  }

  if (opaqueCount === 0 || colorfulCount < Math.max(1, Math.ceil(opaqueCount * 0.015))) {
    return null;
  }

  let bestBin = -1;
  let bestScore = 0;
  for (let bin = 0; bin < HUE_BUCKET_COUNT; bin++) {
    const prevBin = (bin + HUE_BUCKET_COUNT - 1) % HUE_BUCKET_COUNT;
    const nextBin = (bin + 1) % HUE_BUCKET_COUNT;
    const score = bucketWeight[prevBin] * 0.25 + bucketWeight[bin] + bucketWeight[nextBin] * 0.25;
    if (score > bestScore) {
      bestScore = score;
      bestBin = bin;
    }
  }

  if (bestBin < 0) return null;

  const prevBin = (bestBin + HUE_BUCKET_COUNT - 1) % HUE_BUCKET_COUNT;
  const nextBin = (bestBin + 1) % HUE_BUCKET_COUNT;
  const neighborFactor = 0.35;
  const totalWeight =
    bucketWeight[bestBin] +
    bucketWeight[prevBin] * neighborFactor +
    bucketWeight[nextBin] * neighborFactor;
  if (totalWeight <= 0) return null;

  const sumRed =
    bucketRed[bestBin] +
    bucketRed[prevBin] * neighborFactor +
    bucketRed[nextBin] * neighborFactor;
  const sumGreen =
    bucketGreen[bestBin] +
    bucketGreen[prevBin] * neighborFactor +
    bucketGreen[nextBin] * neighborFactor;
  const sumBlue =
    bucketBlue[bestBin] +
    bucketBlue[prevBin] * neighborFactor +
    bucketBlue[nextBin] * neighborFactor;

  return [
    Math.round(sumRed / totalWeight),
    Math.round(sumGreen / totalWeight),
    Math.round(sumBlue / totalWeight),
  ];
}

/**
 * 由封面主色派生整套界面主题色板（浅/深模式主色 + 轻染背景与侧栏底色）。
 * 结构与 SkinDef 一致，可直接喂给 surfaceTokens() 生成成套表面层级。
 */
export function deriveCoverPalette(seed: Rgb): CoverThemePalette {
  const [hue, sat, light] = rgbToHsl(seed[0], seed[1], seed[2]);
  const lightSat = clampUnit(sat, 0.48, 0.78);
  const darkSat = clampUnit(sat, 0.52, 0.8);

  let lightLum = clampUnit(light, 0.38, 0.48);
  while (lightLum > 0.24 && contrastRatio(hslToRgb(hue, lightSat, lightLum), LIGHT_BACKDROP) < 3.2) {
    lightLum = Math.max(0.24, lightLum - 0.02);
  }

  let darkLum = clampUnit(light + 0.14, 0.58, 0.68);
  while (darkLum < 0.78 && contrastRatio(hslToRgb(hue, darkSat, darkLum), DARK_BACKDROP) < 4.5) {
    darkLum = Math.min(0.78, darkLum + 0.02);
  }

  const tintRgb = hslToRgb(hue, clampUnit(sat, 0.5, 0.78), 0.55);
  return {
    primaryLight: rgbToHex(hslToRgb(hue, lightSat, lightLum)),
    primaryDark: rgbToHex(hslToRgb(hue, darkSat, darkLum)),
    bgLight: rgbToHex(mixRgb(tintRgb, [255, 255, 255], 0.065)),
    bgDark: rgbToHex(mixRgb(tintRgb, [20, 20, 24], 0.09)),
    sidebarLight: rgbToHex(mixRgb(tintRgb, [255, 255, 255], 0.12)),
    sidebarDark: rgbToHex(mixRgb(tintRgb, [26, 26, 32], 0.14)),
  };
}

/**
 * 从封面 URL 提取主色。
 * 通过 fetch → blob → canvas 采样，避免 CORS 问题。
 * 按色相桶聚类挑选最具代表性的色彩，跳过灰阶和全透明图。
 * 结果缓存，同一 URL 不重复提取。
 */
export async function extractCoverColor(url: string): Promise<string | null> {
  const hit = cacheGet(coverColorCache, url);
  if (hit !== undefined) return hit;

  try {
    const img = await loadCoverImage(url);
    if (!img) {
      return null;
    }

    const size = 40;
    const canvas = document.createElement("canvas");
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      return cacheSet(coverColorCache, url, null);
    }

    ctx.drawImage(img, 0, 0, size, size);

    let data: Uint8ClampedArray;
    try {
      data = ctx.getImageData(0, 0, size, size).data;
    } catch {
      // 画布被跨源图污染时 getImageData 抛错：按取色失败处理，不拖垮调用方
      return cacheSet(coverColorCache, url, null);
    }
    const dominant = pickDominantCoverColor(data);
    if (!dominant) {
      return cacheSet(coverColorCache, url, null);
    }

    const color = `rgb(${dominant[0]}, ${dominant[1]}, ${dominant[2]})`;
    return cacheSet(coverColorCache, url, color);
  } catch {
    return null;
  }
}

const coverAccentCache = new Map<string, string | null>();

function rgbToHsl(r: number, g: number, b: number): [number, number, number] {
  r /= 255;
  g /= 255;
  b /= 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const d = max - min;
  let h = 0;
  if (d !== 0) {
    if (max === r) h = ((g - b) / d) % 6;
    else if (max === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
    h *= 60;
    if (h < 0) h += 360;
  }
  const l = (max + min) / 2;
  const s = d === 0 ? 0 : d / (1 - Math.abs(2 * l - 1));
  return [h, s, l];
}

/**
 * 提取封面「醒目主色」：不做平均，而是找饱和度最高的一簇像素，
 * 再归一到固定饱和度/亮度的 hsl()，保证每张封面都能得到一个干净的色调。
 *
 * 平均色在深色封面上会得出灰褐色（糊背景的来源），所以背景映射用它。
 * 返回 null 表示封面基本无彩色（灰阶/黑白封面），此时背景退回皮肤主色。
 */
export async function extractCoverAccent(url: string): Promise<string | null> {
  const hit = cacheGet(coverAccentCache, url);
  if (hit !== undefined) return hit;

  const record = (v: string | null): string | null => {
    cacheSet(coverAccentCache, url, v);
    return v;
  };

  try {
    const img = await loadCoverImage(url);
    if (!img) return record(null);

    const size = 48;
    const canvas = document.createElement("canvas");
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext("2d");
    if (!ctx) return record(null);

    ctx.drawImage(img, 0, 0, size, size);
    const data = ctx.getImageData(0, 0, size, size).data;

    let bestScore = -1;
    let bestHue = -1;
    for (let i = 0; i < data.length; i += 4) {
      if (data[i + 3] < 128) continue; // 跳过透明
      const r = data[i];
      const g = data[i + 1];
      const b = data[i + 2];
      const max = Math.max(r, g, b);
      const min = Math.min(r, g, b);
      const sat = (max - min) / 255;
      // 跳过灰阶、近黑与过曝白
      if (sat < 0.2 || min < 26) continue;
      const light = (max + min) / 510;
      // 优先中高亮度 + 高饱和度的像素
      const score = sat * (1 - Math.abs(light - 0.52) * 1.5);
      if (score > bestScore) {
        bestScore = score;
        bestHue = rgbToHsl(r, g, b)[0];
      }
    }

    if (bestHue < 0) return record(null);

    // 固定饱和度 72% / 亮度 50%：无论原图脏不脏，输出都是干净的色调
    const h = Math.round(bestHue);
    return record(`hsl(${h}, 72%, 50%)`);
  } catch {
    return record(null);
  }
}


/** sRGB 三元组（每个通道 0–255） */
export type Rgb = [number, number, number];

/**
 * 估算对比度用的参考底色：浅色主题取纯白、深色主题取比各皮肤深色底都更深的一档
 *（#0f0f23，旧默认深底；现行最深的是默认皮肤 #161618）。
 * 都取极端值 —— 底色越接近白/黑，算出来的补偿越保守（宁可深一点也别看不清）。
 */
export const LIGHT_BACKDROP: Rgb = [255, 255, 255];
export const DARK_BACKDROP: Rgb = [15, 15, 35];

/**
 * 解析 CSS 颜色串为 sRGB。
 * 先吃十六进制 / rgb() / rgba()：内部调用与单测都走这条，不依赖 DOM。
 * 其它写法（oklch() / color-mix() / var()）交给浏览器算 —— 临时元素设一次
 * background-color 再读计算值，这是唯一能把任意合法 CSS 颜色解析成 rgb 的口径。
 */
export function parseCssColor(value: string): Rgb | null {
  const text = value.trim();
  const hex = hexToRgb(text);
  if (hex) return hex;
  const direct = text.match(/^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)/i);
  if (direct) {
    return [
      Math.round(Number(direct[1])),
      Math.round(Number(direct[2])),
      Math.round(Number(direct[3])),
    ];
  }
  if (typeof document === "undefined") return null;
  const probe = document.createElement("div");
  probe.style.display = "none";
  probe.style.backgroundColor = text;
  document.body.appendChild(probe);
  const computed = getComputedStyle(probe).backgroundColor;
  probe.remove();
  const resolved = computed.match(/^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)/i);
  if (!resolved) return null;
  return [
    Math.round(Number(resolved[1])),
    Math.round(Number(resolved[2])),
    Math.round(Number(resolved[3])),
  ];
}

/** WCAG 2.1 单通道线性化 */
function channelLuminance(channel: number): number {
  const c = channel / 255;
  return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

/** WCAG 2.1 相对亮度（0–1） */
export function relativeLuminance([r, g, b]: Rgb): number {
  return (
    0.2126 * channelLuminance(r) +
    0.7152 * channelLuminance(g) +
    0.0722 * channelLuminance(b)
  );
}

/** WCAG 2.1 对比度（1–21），入参顺序无关 */
export function contrastRatio(a: Rgb, b: Rgb): number {
  const la = relativeLuminance(a);
  const lb = relativeLuminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

/** 两色线性混合：weight 是 a 的占比（0–1），用来估算「主色轻染过的底色」 */
export function mixRgb(a: Rgb, b: Rgb, weight: number): Rgb {
  const w = Math.min(1, Math.max(0, weight));
  return [
    Math.round(a[0] * w + b[0] * (1 - w)),
    Math.round(a[1] * w + b[1] * (1 - w)),
    Math.round(a[2] * w + b[2] * (1 - w)),
  ];
}

/** hsl（h 度、s/l 0–1）→ sRGB */
function hslToRgb(h: number, s: number, l: number): Rgb {
  const hue = ((h % 360) + 360) % 360;
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const x = c * (1 - Math.abs(((hue / 60) % 2) - 1));
  const m = l - c / 2;
  const seg: [number, number, number] =
    hue < 60
      ? [c, x, 0]
      : hue < 120
        ? [x, c, 0]
        : hue < 180
          ? [0, c, x]
          : hue < 240
            ? [0, x, c]
            : hue < 300
              ? [x, 0, c]
              : [c, 0, x];
  return [
    Math.round((seg[0] + m) * 255),
    Math.round((seg[1] + m) * 255),
    Math.round((seg[2] + m) * 255),
  ];
}

/**
 * 把封面「醒目主色」校正成在该底色上读得清的文字色。
 *
 * 只沿明度轴移动，色相与饱和度原样保留 —— 用户认的是「这首歌的颜色」，
 * 能改的只有深浅。底色亮就往暗处走、底色暗就往亮处走，取第一个达标的明度，
 * 所以本来就够对比度的颜色会原样返回（不会无谓地改变观感）。
 *
 * target 默认 5:1（WCAG AA 的白底正文 4.5 之上留一点余量）：当前行还有一条
 * 呼吸动画（opacity 最低 0.86），合成到背景上会把有效对比度再压掉一档。
 *
 * 解析不出 hsl() 时返回 null，调用方回退主题主色。
 */
export function readableOnBackdrop(accent: string, backdrop: Rgb, target = 5): string | null {
  const parsed = accent
    .trim()
    .match(/^hsla?\(\s*([\d.]+)(?:deg)?[,\s]+([\d.]+)%[,\s]+([\d.]+)%/i);
  if (!parsed) return null;
  const h = Math.min(360, Math.max(0, Number(parsed[1])));
  const s = Math.min(100, Math.max(0, Number(parsed[2])));
  const start = Math.min(100, Math.max(0, Number(parsed[3])));
  const step = relativeLuminance(backdrop) > 0.5 ? -1 : 1;
  for (let i = 0; i <= 100; i++) {
    const l = start + step * i;
    if (l < 0 || l > 100) break;
    if (contrastRatio(hslToRgb(h, s / 100, l / 100), backdrop) >= target) {
      return `hsl(${Math.round(h)}, ${Math.round(s)}%, ${Math.round(l)}%)`;
    }
  }
  // 明度轴走到头还是不够（纯白/纯黑底 + 极小 target 才会发生）：给绝对色
  return step < 0 ? "hsl(0, 0%, 0%)" : "hsl(0, 0%, 100%)";
}
