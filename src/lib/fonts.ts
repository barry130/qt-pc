import { getSetting, setSetting } from "@/services/ipc";
import { CUSTOM_FONT_DATA_KEY } from "@/lib/storageKeys";
import type { MessageKey } from "@/lib/i18n";
import type { FontStyleId } from "@/types";

export const BUILTIN_FONT_FAMILY = "QtStudioSans";
export const BUILTIN_FONT_SOURCE = "/static/fonts/qt-studio-sans.ttf";
export const CUSTOM_FONT_FAMILY = "QtCustomFont";
export const DEFAULT_FONT_STYLE: FontStyleId = "studio";
export const MAX_CUSTOM_FONT_BYTES = 20 * 1024 * 1024;
export const ALLOWED_FONT_EXTENSIONS = [".ttf", ".otf", ".woff2", ".woff"] as const;

export const SYSTEM_FONT_STACK =
  '"Segoe UI Variable Text", "Segoe UI", "MiSans", "HarmonyOS Sans SC", "Microsoft YaHei UI", "Microsoft YaHei", system-ui, sans-serif';

export const STUDIO_FONT_STACK = `"${BUILTIN_FONT_FAMILY}", ${SYSTEM_FONT_STACK}`;

export const LIGHT_FONT_STACK =
  '"QtLightLatin", "QtLightCjk", "Segoe UI Light", "Microsoft YaHei UI Light", "Microsoft YaHei Light", "DengXian Light", "PingFang SC", "Noto Sans CJK SC", "sans-serif-light", sans-serif';

export const SERIF_FONT_STACK =
  '"Noto Serif SC", "Noto Serif CJK SC", "Source Han Serif SC", "Songti SC", "STSong", "SimSun", "NSimSun", "Georgia", serif';

export const CUSTOM_FONT_STACK = `"${CUSTOM_FONT_FAMILY}", ${SYSTEM_FONT_STACK}`;

const CUSTOM_FONT_STYLE_ATTR = "data-qt-custom-font";
const FONT_MIME_BY_EXTENSION: Record<string, string> = {
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
};

export interface FontStylePreset {
  id: FontStyleId;
  nameKey: MessageKey;
  descriptionKey: MessageKey;
  hero?: boolean;
}

export const FONT_STYLES: readonly FontStylePreset[] = [
  {
    id: "studio",
    nameKey: "appearance.fontStyle.studio",
    descriptionKey: "appearance.fontStyle.studioDesc",
    hero: true,
  },
  {
    id: "system",
    nameKey: "appearance.fontStyle.system",
    descriptionKey: "appearance.fontStyle.systemDesc",
  },
  {
    id: "light",
    nameKey: "appearance.fontStyle.light",
    descriptionKey: "appearance.fontStyle.lightDesc",
  },
  {
    id: "serif",
    nameKey: "appearance.fontStyle.serif",
    descriptionKey: "appearance.fontStyle.serifDesc",
  },
  {
    id: "custom",
    nameKey: "appearance.fontStyle.custom",
    descriptionKey: "appearance.fontStyle.customDesc",
  },
];

let customFontLoaded = false;
let loadedCustomFontSource: string | null = null;
const listeners = new Set<() => void>();

function notifyListeners(): void {
  for (const listener of listeners) {
    listener();
  }
}

export function isCustomFontLoaded(): boolean {
  return customFontLoaded;
}

export function subscribeCustomFontState(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function normalizeFontStyle(value: unknown): FontStyleId {
  if (
    value === "studio" ||
    value === "system" ||
    value === "light" ||
    value === "serif" ||
    value === "custom"
  ) {
    return value;
  }
  return DEFAULT_FONT_STYLE;
}

export function resolveFontFamily(
  style: FontStyleId,
  hasLoadedCustomFont = customFontLoaded,
): string {
  switch (style) {
    case "studio":
      return STUDIO_FONT_STACK;
    case "system":
      return SYSTEM_FONT_STACK;
    case "light":
      return LIGHT_FONT_STACK;
    case "serif":
      return SERIF_FONT_STACK;
    case "custom":
      return hasLoadedCustomFont ? CUSTOM_FONT_STACK : STUDIO_FONT_STACK;
  }
}

export function resolveSampleFontFamily(
  style: FontStyleId,
  hasLoadedCustomFont = customFontLoaded,
): string {
  if (style === "custom" && !hasLoadedCustomFont) {
    return SYSTEM_FONT_STACK;
  }
  return resolveFontFamily(style, hasLoadedCustomFont);
}

export function getFontExtension(fileName: string): string {
  const clean = fileName.trim().toLowerCase();
  const dotIndex = clean.lastIndexOf(".");
  if (dotIndex < 0) return "";
  return clean.slice(dotIndex);
}

export function isAllowedFontFileName(fileName: string): boolean {
  const extension = getFontExtension(fileName);
  return (ALLOWED_FONT_EXTENSIONS as readonly string[]).includes(extension);
}

export function inferFontName(fileName: string): string {
  const clean = fileName.trim();
  const lastSlash = Math.max(clean.lastIndexOf("/"), clean.lastIndexOf("\\"));
  const baseName = lastSlash >= 0 ? clean.slice(lastSlash + 1) : clean;
  const dotIndex = baseName.lastIndexOf(".");
  const stripped = (dotIndex > 0 ? baseName.slice(0, dotIndex) : baseName).trim();
  if (stripped.length === 0) return "CustomFont";
  return stripped.length > 24 ? stripped.slice(0, 24) : stripped;
}

export function isValidFontDataUrl(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed.startsWith("data:")) return false;
  if (
    trimmed.includes("'") ||
    trimmed.includes('"') ||
    trimmed.includes(")") ||
    trimmed.includes("\n") ||
    trimmed.includes("\r")
  ) {
    return false;
  }
  const commaIndex = trimmed.indexOf(";base64,");
  if (commaIndex < 5) return false;
  return trimmed.length > commaIndex + 8;
}

export function normalizeFontDataUrl(dataUrl: string, fileName?: string): string {
  const trimmed = dataUrl.trim();
  const marker = ";base64,";
  const markerIndex = trimmed.indexOf(marker);
  if (markerIndex < 0) return trimmed;
  const payload = trimmed.slice(markerIndex + marker.length);
  const extension = fileName ? getFontExtension(fileName) : "";
  const mimeFromExt = extension ? FONT_MIME_BY_EXTENSION[extension] : undefined;
  const existingMime = trimmed.slice(5, markerIndex).toLowerCase();
  const resolvedMime =
    mimeFromExt ??
    (existingMime.startsWith("font/") ||
    existingMime.startsWith("application/font") ||
    existingMime.startsWith("application/x-font")
      ? existingMime
      : "font/ttf");
  return `data:${resolvedMime};base64,${payload}`;
}

export function readFontFileAsDataUrl(file: File): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === "string") {
        resolve(normalizeFontDataUrl(reader.result, file.name));
      } else {
        reject(new Error("Invalid font file result"));
      }
    };
    reader.onerror = () => {
      reject(reader.error ?? new Error("Failed to read font file"));
    };
    reader.readAsDataURL(file);
  });
}

function removeCustomFontFromDocumentFonts(): void {
  if (typeof document === "undefined" || !document.fonts) return;
  const matchedFaces: FontFace[] = [];
  document.fonts.forEach((face) => {
    const cleanFamily = face.family.replace(/^["']|["']$/g, "");
    if (cleanFamily === CUSTOM_FONT_FAMILY) {
      matchedFaces.push(face);
    }
  });
  for (const face of matchedFaces) {
    document.fonts.delete(face);
  }
}

function removeFallbackStyleTag(): void {
  if (typeof document === "undefined") return;
  const existing = document.head.querySelector(`style[${CUSTOM_FONT_STYLE_ATTR}="1"]`);
  if (existing) {
    existing.remove();
  }
}

export async function loadCustomFontFace(dataUrl: string): Promise<boolean> {
  const normalized = normalizeFontDataUrl(dataUrl);
  if (!isValidFontDataUrl(normalized)) return false;
  if (customFontLoaded && loadedCustomFontSource === normalized) return true;

  if (typeof FontFace === "function" && typeof document !== "undefined" && document.fonts) {
    try {
      const face = new FontFace(CUSTOM_FONT_FAMILY, `url("${normalized}")`, {
        style: "normal",
        weight: "normal",
        display: "swap",
      });
      await face.load();
      removeCustomFontFromDocumentFonts();
      removeFallbackStyleTag();
      document.fonts.add(face);
      customFontLoaded = true;
      loadedCustomFontSource = normalized;
      notifyListeners();
      return true;
    } catch {
      return false;
    }
  }

  if (typeof document !== "undefined" && document.head) {
    removeFallbackStyleTag();
    const styleTag = document.createElement("style");
    styleTag.setAttribute(CUSTOM_FONT_STYLE_ATTR, "1");
    styleTag.textContent = `@font-face { font-family: "${CUSTOM_FONT_FAMILY}"; src: url("${normalized}"); font-style: normal; font-weight: 400; font-display: swap; }`;
    document.head.appendChild(styleTag);
    customFontLoaded = true;
    loadedCustomFontSource = normalized;
    notifyListeners();
    return true;
  }

  return false;
}

export function unloadCustomFontFace(): void {
  removeCustomFontFromDocumentFonts();
  removeFallbackStyleTag();
  const changed = customFontLoaded || loadedCustomFontSource !== null;
  customFontLoaded = false;
  loadedCustomFontSource = null;
  if (changed) {
    notifyListeners();
  }
}

export async function readStoredCustomFontData(): Promise<string | null> {
  try {
    const raw = await getSetting(CUSTOM_FONT_DATA_KEY);
    if (!raw || raw.trim().length === 0) return null;
    return raw;
  } catch {
    return null;
  }
}

export async function saveStoredCustomFontData(dataUrl: string): Promise<void> {
  await setSetting(CUSTOM_FONT_DATA_KEY, dataUrl);
}

export async function clearStoredCustomFontData(): Promise<void> {
  await setSetting(CUSTOM_FONT_DATA_KEY, "");
}
