// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

const ipcMocks = vi.hoisted(() => ({
  getAppearance: vi.fn(),
  setAppearance: vi.fn(),
  getSetting: vi.fn(),
  setSetting: vi.fn(),
}));

vi.mock("@/services/ipc", () => ipcMocks);

import { AppearanceSection } from "@/components/settings/sections/AppearanceSection";
import { useAppearanceEffect } from "@/hooks/useAppearanceEffect";
import {
  CUSTOM_FONT_FAMILY,
  CUSTOM_FONT_STACK,
  isCustomFontLoaded,
  LIGHT_FONT_STACK,
  loadCustomFontFace,
  SERIF_FONT_STACK,
  STUDIO_FONT_STACK,
  SYSTEM_FONT_STACK,
  unloadCustomFontFace,
} from "@/lib/fonts";
import { CUSTOM_FONT_DATA_KEY } from "@/lib/storageKeys";
import { useAppearanceStore } from "@/stores/appearance";
import { DEFAULT_APPEARANCE } from "@/types";

function AppearanceHost(): React.JSX.Element {
  useAppearanceEffect();
  return <AppearanceSection />;
}

beforeEach(() => {
  vi.clearAllMocks();
  unloadCustomFontFace();
  document.documentElement.removeAttribute("data-font-style");
  document.documentElement.style.removeProperty("--app-font-family");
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
  ipcMocks.getAppearance.mockResolvedValue({ ...DEFAULT_APPEARANCE });
  ipcMocks.setAppearance.mockResolvedValue(undefined);
  ipcMocks.getSetting.mockResolvedValue(null);
  ipcMocks.setSetting.mockResolvedValue(undefined);
  useAppearanceStore.setState({
    preference: { ...DEFAULT_APPEARANCE },
    loaded: true,
    loadOk: true,
    saveError: null,
  });
});

afterEach(() => {
  cleanup();
  unloadCustomFontFace();
});

describe("外观字体风格设置", () => {
  it("默认启用与移动端一致的内置字体 studio（QtStudioSans），且旧存档缺字段时回退 studio", async () => {
    expect(DEFAULT_APPEARANCE.fontStyle).toBe("studio");
    expect(DEFAULT_APPEARANCE.customFontName).toBe("");

    ipcMocks.getAppearance.mockResolvedValueOnce({
      uiTheme: "default",
      mode: "light",
      skinId: "default",
      customColor: "#6366f1",
      followCoverColor: false,
      reduceMotion: false,
      fontScale: 1,
      bgImage: "",
    });

    await useAppearanceStore.getState().load();
    expect(useAppearanceStore.getState().preference.fontStyle).toBe("studio");
    expect(useAppearanceStore.getState().preference.customFontName).toBe("");

    ipcMocks.getAppearance.mockResolvedValueOnce({
      ...DEFAULT_APPEARANCE,
      fontStyle: "unknown-font",
    });
    await useAppearanceStore.getState().load();
    expect(useAppearanceStore.getState().preference.fontStyle).toBe("studio");
  });

  it("渲染 5 档字体风格并可实时切换 --app-font-family（Codex 主题同样可用）", async () => {
    useAppearanceStore.setState({
      preference: { ...DEFAULT_APPEARANCE, uiTheme: "codex" },
      loaded: true,
      loadOk: true,
      saveError: null,
    });

    render(<AppearanceHost />);

    expect(document.documentElement.dataset.fontStyle).toBe("studio");
    expect(document.documentElement.style.getPropertyValue("--app-font-family")).toBe(STUDIO_FONT_STACK);

    const studioOption = screen.getByRole("radio", { name: /雅致新黑/ });
    const systemOption = screen.getByRole("radio", { name: /系统黑体/ });
    const lightOption = screen.getByRole("radio", { name: /轻盈细体/ });
    const serifOption = screen.getByRole("radio", { name: /雅致宋体/ });
    const customOption = screen.getByRole("radio", { name: /自定义字体/ });

    expect(studioOption.getAttribute("aria-checked")).toBe("true");
    expect(customOption).toBeTruthy();

    fireEvent.click(systemOption);
    await waitFor(() => {
      expect(document.documentElement.dataset.fontStyle).toBe("system");
      expect(document.documentElement.style.getPropertyValue("--app-font-family")).toBe(SYSTEM_FONT_STACK);
    });

    fireEvent.click(lightOption);
    await waitFor(() => {
      expect(document.documentElement.dataset.fontStyle).toBe("light");
      expect(document.documentElement.style.getPropertyValue("--app-font-family")).toBe(LIGHT_FONT_STACK);
    });

    fireEvent.click(serifOption);
    await waitFor(() => {
      expect(document.documentElement.dataset.fontStyle).toBe("serif");
      expect(document.documentElement.style.getPropertyValue("--app-font-family")).toBe(SERIF_FONT_STACK);
    });
  });

  it("支持导入本地 TTF 字体、校验异常文件、移除后恢复默认 studio", async () => {
    render(<AppearanceHost />);

    const fileInput = screen.getByLabelText("选择字体文件") as HTMLInputElement;

    const invalidFile = new File(["not-a-font"], "cover.png", { type: "image/png" });
    fireEvent.change(fileInput, { target: { files: [invalidFile] } });
    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toContain("仅支持 TTF、OTF、WOFF2 或 WOFF");
    });

    const validFile = new File(["dummy-ttf-binary-content"], "LXGWWenKai.ttf", {
      type: "font/ttf",
    });
    let finishImportSave!: () => void;
    ipcMocks.setAppearance.mockImplementationOnce(() => new Promise<void>((resolve) => {
      finishImportSave = resolve;
    }));
    fireEvent.change(fileInput, { target: { files: [validFile] } });

    await waitFor(() => {
      expect(useAppearanceStore.getState().preference.fontStyle).toBe("custom");
      expect(useAppearanceStore.getState().preference.customFontName).toBe("LXGWWenKai");
    });

    expect(ipcMocks.setSetting).toHaveBeenCalledWith(
      CUSTOM_FONT_DATA_KEY,
      expect.stringMatching(/^data:font\/ttf;base64,/),
    );
    expect(document.documentElement.dataset.fontStyle).toBe("custom");
    expect(document.documentElement.style.getPropertyValue("--app-font-family")).toBe(CUSTOM_FONT_STACK);
    expect(screen.getByText("已导入：LXGWWenKai")).toBeTruthy();

    const styleNode = document.head.querySelector('style[data-qt-custom-font="1"]');
    expect(styleNode?.textContent).toContain(CUSTOM_FONT_FAMILY);

    // The preference updates optimistically, while removal stays disabled until its save settles.
    const removeButton = screen.getByRole("button", { name: "移除字体" }) as HTMLButtonElement;
    expect(removeButton.disabled).toBe(true);
    await waitFor(() => expect(finishImportSave).toBeTypeOf("function"));
    await act(async () => { finishImportSave(); });
    expect(removeButton.disabled).toBe(false);
    fireEvent.click(removeButton);
    await waitFor(() => {
      expect(useAppearanceStore.getState().preference.fontStyle).toBe("studio");
      expect(useAppearanceStore.getState().preference.customFontName).toBe("");
    });
    expect(ipcMocks.setSetting).toHaveBeenCalledWith(CUSTOM_FONT_DATA_KEY, "");
    expect(document.documentElement.dataset.fontStyle).toBe("studio");
    expect(document.documentElement.style.getPropertyValue("--app-font-family")).toBe(STUDIO_FONT_STACK);
  });

  it("启动时自动从 KV 恢复已保存的自定义字体", async () => {
    const savedDataUrl = "data:font/ttf;base64,QUFBQUFBQUE=";
    ipcMocks.getSetting.mockResolvedValue(savedDataUrl);
    useAppearanceStore.setState({
      preference: {
        ...DEFAULT_APPEARANCE,
        fontStyle: "custom",
        customFontName: "MyCustomSans",
      },
      loaded: true,
      loadOk: true,
      saveError: null,
    });

    render(<AppearanceHost />);

    await waitFor(() => {
      expect(ipcMocks.getSetting).toHaveBeenCalledWith(CUSTOM_FONT_DATA_KEY);
      expect(document.documentElement.dataset.fontStyle).toBe("custom");
      expect(document.documentElement.style.getPropertyValue("--app-font-family")).toBe(CUSTOM_FONT_STACK);
    });
  });

  it("恢复所有外观默认值并清除自定义色板和字体数据", async () => {
    const customFontData = "data:font/ttf;base64,QUFBQUFBQUE=";
    const customPalette = {
      light: {
        accent: "#ab1234",
        background: "#fafafa",
        surface: "#ffffff",
        text: "#111111",
        textMuted: "#666666",
        border: "#dddddd",
      },
      dark: {
        accent: "#cd5678",
        background: "#101010",
        surface: "#202020",
        text: "#eeeeee",
        textMuted: "#aaaaaa",
        border: "#444444",
      },
    };
    await loadCustomFontFace(customFontData);
    useAppearanceStore.setState({
      preference: {
        ...DEFAULT_APPEARANCE,
        uiTheme: "codex",
        mode: "dark",
        skinId: "custom",
        customColor: "#ab1234",
        cardStyle: "flat",
        accentStyle: "crimson",
        coverRadius: "sharp",
        wallpaperOpacity: "strong",
        customPalette,
        followCoverColor: true,
        reduceMotion: true,
        fontScale: 1.2,
        fontStyle: "custom",
        customFontName: "MyCustomFont",
        bgImage: "data:image/png;base64,AAAA",
      },
      loaded: true,
      loadOk: true,
      saveError: null,
    });

    render(<AppearanceHost />);
    fireEvent.click(screen.getByRole("button", { name: "恢复默认" }));

    await waitFor(() => {
      expect(useAppearanceStore.getState().preference).toMatchObject(DEFAULT_APPEARANCE);
      expect(useAppearanceStore.getState().preference.customPalette).toBeUndefined();
      expect(ipcMocks.setAppearance).toHaveBeenCalledWith(expect.objectContaining(DEFAULT_APPEARANCE));
    });
    expect(ipcMocks.setSetting).toHaveBeenCalledWith(CUSTOM_FONT_DATA_KEY, "");
    expect(isCustomFontLoaded()).toBe(false);
    expect(document.documentElement.dataset.fontStyle).toBe("studio");
  });

  it("点击自定义文字会切换到自定义皮肤", async () => {
    render(<AppearanceHost />);
    const colorInput = screen.getByLabelText("自定义主色") as HTMLInputElement;
    const openColorPicker = vi.spyOn(colorInput, "click").mockImplementation(() => {});

    fireEvent.click(screen.getByText("自定义"));

    await waitFor(() => {
      expect(useAppearanceStore.getState().preference.skinId).toBe("custom");
      expect(useAppearanceStore.getState().preference.accentStyle).toBe("skin");
    });
    expect(openColorPicker).not.toHaveBeenCalled();
  });
});
