// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, waitFor } from "@testing-library/react";

const skinMocks = vi.hoisted(() => ({
  extractCoverColor: vi.fn<(_url: string) => Promise<string | null>>(),
}));

vi.mock("@/lib/skins", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/skins")>();
  return {
    ...actual,
    extractCoverColor: skinMocks.extractCoverColor,
  };
});

import { useAppearanceEffect } from "@/hooks/useAppearanceEffect";
import { resetCoverPalette, useCoverColor } from "@/hooks/useCoverColor";
import {
  DARK_BACKDROP,
  LIGHT_BACKDROP,
  contrastRatio,
  createCustomPalette,
  deriveCoverPalette,
  getSkin,
  hexToRgb,
  normalizeCustomPalette,
  pickDominantCoverColor,
  type Rgb,
} from "@/lib/skins";
import { useAppearanceStore } from "@/stores/appearance";
import { usePlayerStore } from "@/stores/player";
import { DEFAULT_APPEARANCE, type PlaybackState, type Track } from "@/types";

function buildRgbaPixels(entries: Array<{ rgb: Rgb; alpha?: number; count: number }>): Uint8ClampedArray {
  const totalPixels = entries.reduce((sum, entry) => sum + entry.count, 0);
  const buffer = new Uint8ClampedArray(totalPixels * 4);
  let cursor = 0;
  for (const entry of entries) {
    const alpha = entry.alpha ?? 255;
    for (let index = 0; index < entry.count; index++) {
      buffer[cursor] = entry.rgb[0];
      buffer[cursor + 1] = entry.rgb[1];
      buffer[cursor + 2] = entry.rgb[2];
      buffer[cursor + 3] = alpha;
      cursor += 4;
    }
  }
  return buffer;
}

function makeTrack(id: string, picUrl: string): Track {
  return {
    id,
    title: `Song ${id}`,
    singer: "Artist",
    album: "Album",
    duration: 200,
    picUrl,
    platform: "qq",
  };
}

function makePlaybackState(track: Track | null): PlaybackState {
  return {
    trackId: track?.id ?? null,
    sourceId: track?.platform ?? null,
    status: track ? "playing" : "stopped",
    track,
    positionMs: 0,
    durationMs: 200000,
    bufferedMs: 0,
    volume: 1,
    muted: false,
    speed: 1,
    playMode: "listLoop",
    quality: "320k",
    queueIndex: track ? 0 : null,
    queueLen: track ? 1 : 0,
    urlFetchedAt: null,
    playUrl: null,
    error: null,
    sleepTimerMs: null,
    sleepAfterTrack: false,
    outputDevice: "",
    bitrateKbps: 320,
    isLocal: false,
  };
}

function ThemeHost(): React.JSX.Element {
  useAppearanceEffect();
  useCoverColor();
  return <div data-testid="theme-host" />;
}

beforeEach(() => {
  vi.clearAllMocks();
  resetCoverPalette();
  document.documentElement.removeAttribute("style");
  document.documentElement.classList.remove("dark");
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    configurable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })),
  });
  useAppearanceStore.setState({
    preference: { ...DEFAULT_APPEARANCE, skinId: "forest", followCoverColor: true },
    loaded: true,
    loadOk: true,
    saveError: null,
  });
  usePlayerStore.setState({
    state: makePlaybackState(null),
    embeddedCover: "",
    embeddedCoverTrack: "",
  });
});

afterEach(() => {
  cleanup();
  resetCoverPalette();
});

describe("封面主色提取与色板派生", () => {
  it("暗底人像封面能按色相聚类识别彩色主题，不退化成暗灰或 null", () => {
    const pixels = buildRgbaPixels([
      { rgb: [18, 16, 20], count: 800 },
      { rgb: [195, 52, 74], count: 200 },
    ]);

    const dominant = pickDominantCoverColor(pixels);
    expect(dominant).not.toBeNull();
    expect(dominant![0]).toBeGreaterThan(160);
    expect(dominant![0] - dominant![1]).toBeGreaterThan(100);
  });

  it("纯黑白灰阶封面与全透明图返回 null", () => {
    const grayscale = buildRgbaPixels([
      { rgb: [24, 24, 24], count: 300 },
      { rgb: [128, 130, 129], count: 400 },
      { rgb: [235, 235, 235], count: 300 },
    ]);
    const transparent = buildRgbaPixels([{ rgb: [220, 40, 60], alpha: 0, count: 100 }]);

    expect(pickDominantCoverColor(grayscale)).toBeNull();
    expect(pickDominantCoverColor(transparent)).toBeNull();
  });

  it("deriveCoverPalette 生成可读的浅/深主色与带封面色调的底色和侧栏色", () => {
    const yellowPalette = deriveCoverPalette([250, 230, 60]);
    const navyPalette = deriveCoverPalette([20, 40, 120]);

    const yellowLightRgb = hexToRgb(yellowPalette.primaryLight);
    const navyDarkRgb = hexToRgb(navyPalette.primaryDark);
    const navyBgLightRgb = hexToRgb(navyPalette.bgLight);

    expect(yellowLightRgb).not.toBeNull();
    expect(navyDarkRgb).not.toBeNull();
    expect(navyBgLightRgb).not.toBeNull();
    expect(contrastRatio(yellowLightRgb!, LIGHT_BACKDROP)).toBeGreaterThanOrEqual(3.2);
    expect(contrastRatio(navyDarkRgb!, DARK_BACKDROP)).toBeGreaterThanOrEqual(4.5);
    expect(navyBgLightRgb![2]).toBeGreaterThan(navyBgLightRgb![0]);
  });
});

describe("跟随封面取色联动主题令牌", () => {
  it("开启跟随封面取色时覆盖旧皮肤底色、侧栏和主色，关闭或切到灰阶封面时恢复皮肤", async () => {
    const crimsonRgb: Rgb = [196, 48, 72];
    const expectedPalette = deriveCoverPalette(crimsonRgb);
    const forestSkin = getSkin("forest");

    skinMocks.extractCoverColor.mockResolvedValue("rgb(196, 48, 72)");
    usePlayerStore.setState({
      state: makePlaybackState(makeTrack("t1", "https://img.example.com/crimson.jpg")),
    });

    render(<ThemeHost />);

    await waitFor(() => {
      expect(document.documentElement.style.getPropertyValue("--primary")).toBe(
        expectedPalette.primaryLight,
      );
      expect(document.documentElement.style.getPropertyValue("--background")).toBe(
        expectedPalette.bgLight,
      );
      expect(document.documentElement.style.getPropertyValue("--sidebar")).toBe(
        expectedPalette.sidebarLight,
      );
    });
    expect(document.documentElement.style.getPropertyValue("--background")).not.toBe(
      forestSkin.bgLight,
    );

    act(() => {
      useAppearanceStore.setState({
        preference: {
          ...useAppearanceStore.getState().preference,
          mode: "dark",
        },
      });
    });

    await waitFor(() => {
      expect(document.documentElement.style.getPropertyValue("--primary")).toBe(
        expectedPalette.primaryDark,
      );
      expect(document.documentElement.style.getPropertyValue("--background")).toBe(
        expectedPalette.bgDark,
      );
      expect(document.documentElement.style.getPropertyValue("--sidebar")).toBe(
        expectedPalette.sidebarDark,
      );
    });

    skinMocks.extractCoverColor.mockResolvedValueOnce(null);
    act(() => {
      usePlayerStore.setState({
        state: makePlaybackState(makeTrack("t2", "https://img.example.com/mono.jpg")),
      });
    });

    await waitFor(() => {
      expect(document.documentElement.style.getPropertyValue("--primary")).toBe(
        forestSkin.primaryDark,
      );
      expect(document.documentElement.style.getPropertyValue("--background")).toBe(
        forestSkin.bgDark,
      );
      expect(document.documentElement.style.getPropertyValue("--cover-primary")).toBe("");
    });

    skinMocks.extractCoverColor.mockResolvedValueOnce("rgb(196, 48, 72)");
    act(() => {
      usePlayerStore.setState({
        state: makePlaybackState(makeTrack("t3", "https://img.example.com/crimson-2.jpg")),
      });
    });

    await waitFor(() => {
      expect(document.documentElement.style.getPropertyValue("--primary")).toBe(
        expectedPalette.primaryDark,
      );
    });

    act(() => {
      useAppearanceStore.setState({
        preference: {
          ...useAppearanceStore.getState().preference,
          mode: "light",
          followCoverColor: false,
        },
      });
    });

    await waitFor(() => {
      expect(document.documentElement.style.getPropertyValue("--primary")).toBe(
        forestSkin.primaryLight,
      );
      expect(document.documentElement.style.getPropertyValue("--background")).toBe(
        forestSkin.bgLight,
      );
      expect(document.documentElement.style.getPropertyValue("--sidebar")).toBe(
        forestSkin.sidebarLight,
      );
    });
  });
});

describe("跨模式自定义皮肤", () => {
  it("将自定义色值写入浅深色主题令牌并同步外观选项", () => {
    const fallback = createCustomPalette("default", "#6366f1");
    const customPalette = {
      light: {
        accent: "#185abc",
        background: "#fbf7ef",
        surface: "#fffdfa",
        text: "#231f1a",
        textMuted: "#68635a",
        border: "#d7cbbc",
      },
      dark: {
        accent: "#a6c8ff",
        background: "#141821",
        surface: "#202631",
        text: "#f1f3f7",
        textMuted: "#a5adbb",
        border: "#3c4655",
      },
    };

    expect(normalizeCustomPalette({ light: { accent: "not-a-color" } }, fallback).light.accent)
      .toBe(fallback.light.accent);

    useAppearanceStore.setState({
      preference: {
        ...DEFAULT_APPEARANCE,
        mode: "light",
        skinId: "custom",
        customPalette,
        cardStyle: "flat",
        coverRadius: "sharp",
        wallpaperOpacity: "strong",
      },
      loaded: true,
      loadOk: true,
      saveError: null,
    });

    render(<ThemeHost />);

    expect(document.documentElement.style.getPropertyValue("--primary")).toBe("#185abc");
    expect(document.documentElement.style.getPropertyValue("--background")).toBe("#fbf7ef");
    expect(document.documentElement.style.getPropertyValue("--card")).toBe("#fffdfa");
    expect(document.documentElement.style.getPropertyValue("--foreground")).toBe("#231f1a");
    expect(document.documentElement.style.getPropertyValue("--muted-foreground")).toBe("#68635a");
    expect(document.documentElement.dataset.cardStyle).toBe("flat");
    expect(document.documentElement.dataset.coverRadius).toBe("sharp");
    expect(document.documentElement.dataset.wallpaperOpacity).toBe("strong");

    act(() => {
      useAppearanceStore.setState((state) => ({
        ...state,
        preference: { ...state.preference, mode: "dark" },
      }));
    });

    expect(document.documentElement.style.getPropertyValue("--primary")).toBe("#a6c8ff");
    expect(document.documentElement.style.getPropertyValue("--background")).toBe("#141821");
    expect(document.documentElement.style.getPropertyValue("--card")).toBe("#202631");
    expect(document.documentElement.style.getPropertyValue("--foreground")).toBe("#f1f3f7");
    expect(document.documentElement.style.getPropertyValue("--muted-foreground")).toBe("#a5adbb");
  });
});
