// @vitest-environment jsdom
import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { MiniPlayer } from "@/components/player/MiniPlayer";
import { usePlayerStore } from "@/stores/player";
import type { PlaybackState } from "@/types";

const controls = vi.hoisted(() => ({
  startDragging: vi.fn(async () => undefined),
  setSize: vi.fn(async () => undefined),
  seek: vi.fn(async () => true),
}));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => controls }));
vi.mock("@/hooks/usePlaybackEvents", () => ({ usePlaybackEvents: () => undefined }));
vi.mock("@/hooks/useAppearanceEffect", () => ({ useAppearanceEffect: () => undefined }));
vi.mock("@/hooks/useCoverColor", () => ({ useCoverColor: () => undefined }));
vi.mock("@/hooks/useNowPlayingLocalMedia", () => ({ useNowPlayingCover: () => null }));

beforeEach(() => {
  vi.clearAllMocks();
  usePlayerStore.setState({
    ...usePlayerStore.getInitialState(),
    durationMs: 299200,
    positionAnchorValue: 151000,
    seekTo: controls.seek,
  });
});

function renderSlider() {
  render(<MiniPlayer />);
  const slider = screen.getByRole("slider", { name: "播放进度" });
  vi.spyOn(slider, "getBoundingClientRect").mockReturnValue(new DOMRect(80, 60, 120, 12));
  return slider;
}

function press(element: Element, clientX: number, button = 0) {
  fireEvent(element, new MouseEvent("pointerdown", { button, clientX, bubbles: true }));
}

it("只用轨道宽度计算进度，点击填充条、时间文字或右键不会误拖动窗口", () => {
  const slider = renderSlider();
  expect(slider.contains(screen.getByText("2:31 / 4:59"))).toBe(false);
  press(slider, 110);
  press(slider.querySelector("div div")!, 140);
  press(slider, 170);
  press(screen.getByText("2:31 / 4:59"), 240);
  press(slider, 130, 2);
  expect(controls.seek.mock.calls).toEqual([[74800], [149600], [224400]]);
  expect(controls.startDragging).not.toHaveBeenCalled();
});

it("键盘可前后跳转、回到零点或末尾，轨道没有宽度时不响应点击", () => {
  const slider = renderSlider();
  vi.mocked(slider.getBoundingClientRect).mockReturnValue(new DOMRect());
  press(slider, 140);
  for (const key of ["ArrowLeft", "ArrowRight", "Home", "End", "Enter"]) fireEvent.keyDown(slider, { key });
  expect(controls.seek.mock.calls).toEqual([[146000], [156000], [0], [299200]]);
});

it.each(["时长未知", "投屏不支持定位"])("%s时禁用鼠标和键盘定位", (scenario) => {
  if (scenario === "时长未知") usePlayerStore.setState({ durationMs: 0 });
  else usePlayerStore.setState({ state: { cast: { capabilities: { seek: false } } } as PlaybackState });
  const slider = renderSlider();
  expect(slider.getAttribute("aria-disabled")).toBe("true");
  press(slider, 140);
  fireEvent.keyDown(slider, { key: "Home" });
  expect(controls.seek).not.toHaveBeenCalled();
});
