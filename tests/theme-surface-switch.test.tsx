// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import path from "node:path";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const routerBack = vi.hoisted(() => vi.fn());
const routerCanGoBack = vi.hoisted(() => vi.fn(() => true));
const routerNavigate = vi.hoisted(() => vi.fn(async () => undefined));
const routerPath = vi.hoisted(() => ({ current: "/" }));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async () => ({})),
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async () => vi.fn()),
}));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({
    isMaximized: vi.fn(async () => false),
    onResized: vi.fn(async () => vi.fn()),
    minimize: vi.fn(async () => undefined),
    toggleMaximize: vi.fn(async () => undefined),
    close: vi.fn(async () => undefined),
  }),
}));
vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => routerNavigate,
  useRouter: () => ({
    history: {
      canGoBack: routerCanGoBack,
      back: routerBack,
    },
  }),
  useRouterState: (opts?: { select?: (snapshot: { location: { pathname: string } }) => unknown }) => {
    const snapshot = { location: { pathname: routerPath.current } };
    return opts?.select ? opts.select(snapshot) : snapshot;
  },
}));

import { useAppearanceEffect } from "@/hooks/useAppearanceEffect";
import { useAppearanceStore } from "@/stores/appearance";
import { PlayerBar } from "@/components/PlayerBar";
import { PlayingPage } from "@/components/PlayingPage";
import { PLAYER_BAR_DEFAULT_VISIBLE } from "@/lib/player-bar";
import { usePlayerBarStore } from "@/stores/playerBar";
import { usePlayerStore } from "@/stores/player";
import { cancelPendingThemeSwitch } from "@/lib/theme-switch";

function AppearanceHarness(): null {
  useAppearanceEffect();
  return null;
}

beforeEach(() => {
  cleanup();
  cancelPendingThemeSwitch();
  document.documentElement.className = "";
  document.documentElement.style.cssText = "";
  routerPath.current = "/";
  routerBack.mockReset();
  routerCanGoBack.mockReset().mockReturnValue(true);
  routerNavigate.mockReset().mockResolvedValue(undefined);
  usePlayerStore.setState({ queueOpen: false });
  usePlayerBarStore.setState({ visible: [...PLAYER_BAR_DEFAULT_VISIBLE, "queue"], loaded: true });
  useAppearanceStore.setState((state) => ({
    ...state,
    loaded: true,
    preference: {
      ...state.preference,
      uiTheme: "default",
      mode: "light",
      bgImage: "",
    },
  }));
});

afterEach(() => {
  cancelPendingThemeSwitch();
  vi.unstubAllGlobals();
});

describe("theme and surface switching", () => {
  it("syncs colorScheme and suppresses transitions briefly on dark/light flips", () => {
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      frames.push(callback);
      return frames.length;
    });
    vi.stubGlobal("cancelAnimationFrame", () => {});

    render(<AppearanceHarness />);
    expect(document.documentElement.classList.contains("dark")).toBe(false);
    expect(document.documentElement.style.colorScheme).toBe("light");
    expect(document.documentElement.classList.contains("qt-theme-switching")).toBe(false);

    act(() => {
      useAppearanceStore.setState((state) => ({
        ...state,
        preference: { ...state.preference, mode: "dark" },
      }));
    });
    expect(document.documentElement.classList.contains("dark")).toBe(true);
    expect(document.documentElement.style.colorScheme).toBe("dark");
    expect(document.documentElement.classList.contains("qt-theme-switching")).toBe(true);

    act(() => {
      while (frames.length > 0) frames.shift()?.(0);
    });
    expect(document.documentElement.classList.contains("qt-theme-switching")).toBe(false);

    act(() => {
      useAppearanceStore.setState((state) => ({
        ...state,
        preference: { ...state.preference, mode: "light" },
      }));
    });
    expect(document.documentElement.classList.contains("dark")).toBe(false);
    expect(document.documentElement.style.colorScheme).toBe("light");
    expect(document.documentElement.classList.contains("qt-theme-switching")).toBe(true);
  });

  it("scopes dark playing styles to .qt-playing-dark and defines switching rules in CSS", () => {
    const playingCss = readFileSync(
      path.resolve(process.cwd(), "src/components/player/playing-style.css"),
      "utf8",
    );
    const indexCss = readFileSync(path.resolve(process.cwd(), "src/index.css"), "utf8");

    expect(playingCss).toContain(".qt-playing-dark {");
    expect(playingCss).not.toContain(":where(:not([data-playing-background=");
    expect(indexCss).toContain("color-scheme: light;");
    expect(indexCss).toContain("color-scheme: dark;");
    expect(indexCss).toContain('.cv-row[aria-current="true"]');
    expect(indexCss).toContain("html.qt-theme-switching *");
  });

  it("clears playing-page inline styles and avoids duplicate outer blur on PlayerBar", () => {
    routerPath.current = "/playing";
    const { container, rerender } = render(<PlayerBar />);
    const root = container.firstElementChild as HTMLElement;
    expect(root.style.background).toContain("linear-gradient");
    expect(root.className.split(/\s+/)).not.toContain("backdrop-blur-xl");

    routerPath.current = "/";
    rerender(<PlayerBar />);
    expect(root.style.background).toBe("");
    expect(root.style.borderColor).toBe("");
    expect(root.className.split(/\s+/)).not.toContain("backdrop-blur-xl");
  });

  it("navigates back from PlayingPage via router.history instead of window.history", () => {
    routerPath.current = "/playing";
    const windowBackSpy = vi.spyOn(window.history, "back").mockImplementation(() => {});
    render(<PlayingPage />);

    fireEvent.click(screen.getByRole("button", { name: "返回" }));
    expect(routerBack).toHaveBeenCalledTimes(1);
    expect(windowBackSpy).not.toHaveBeenCalled();

    routerCanGoBack.mockReturnValue(false);
    fireEvent.click(screen.getByRole("button", { name: "返回" }));
    expect(routerNavigate).toHaveBeenCalledWith({ to: "/" });
    windowBackSpy.mockRestore();
  });
});
