// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null) }));
import { invoke } from "@tauri-apps/api/core";
import { SleepTimerControls } from "@/components/player/SleepTimerControls";

const initial = { remainingMs: null, endAtMs: null, afterTrack: false, hasTrack: true, onClose: vi.fn() };
beforeEach(() => { vi.clearAllMocks(); vi.useFakeTimers(); vi.setSystemTime(1_000_000); });
afterEach(() => { cleanup(); vi.useRealTimers(); });
async function click(name: string): Promise<void> {
  await act(async () => { fireEvent.click(screen.getByRole("button", { name })); });
}

describe("sleep timer controls", () => {
  it("sends a literal ninety-minute duration and a separate after-track command", async () => {
    render(<SleepTimerControls {...initial} />);
    await click("90 分钟");
    expect(invoke).toHaveBeenLastCalledWith("set_sleep_timer", { remainingMs: 5_400_000, afterTrack: false });
    await click("播完当前歌曲后停止");
    expect(invoke).toHaveBeenLastCalledWith("set_sleep_timer", { remainingMs: null, afterTrack: true });
  });

  it("rejects invalid custom input without changing a live timer, supports Enter", async () => {
    render(<SleepTimerControls {...initial} remainingMs={60_000} endAtMs={1_060_000} />);
    const input = screen.getByLabelText("自定义分钟");
    for (const value of ["", "0", "-1", "1.5", "721", "abc", "1e2"]) {
      fireEvent.change(input, { target: { value } });
      await click("开始计时");
      expect(invoke).not.toHaveBeenCalled();
    }
    fireEvent.change(input, { target: { value: "47" } });
    await act(async () => { fireEvent.submit(input.closest("form")!); });
    expect(invoke).toHaveBeenCalledWith("set_sleep_timer", { remainingMs: 2_820_000, afterTrack: false });
  });

  it("counts down from the engine deadline across remount and same-duration rearm", async () => {
    const view = render(<SleepTimerControls {...initial} remainingMs={1_800_000} endAtMs={2_800_000} />);
    await act(async () => { vi.advanceTimersByTime(61_500); });
    expect(screen.getByText(/剩余 28:59/)).toBeTruthy();
    view.unmount();
    vi.advanceTimersByTime(58_500);
    const reopened = render(<SleepTimerControls {...initial} remainingMs={1_800_000} endAtMs={2_800_000} />);
    expect(screen.getByText(/剩余 28:00/)).toBeTruthy();
    reopened.rerender(<SleepTimerControls {...initial} remainingMs={1_800_000} endAtMs={2_920_000} />);
    expect(screen.getByText(/剩余 30:00/)).toBeTruthy();
    reopened.unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("extends the actual remaining milliseconds, cancels, and cannot extend an expired timer", async () => {
    const view = render(<SleepTimerControls {...initial} remainingMs={1_800_000} endAtMs={2_800_000} />);
    await act(async () => { vi.advanceTimersByTime(123_456); });
    await click("再加 10 分钟");
    expect(invoke).toHaveBeenLastCalledWith("set_sleep_timer", { remainingMs: 2_276_544, afterTrack: false });
    await click("关闭定时");
    expect(invoke).toHaveBeenLastCalledWith("set_sleep_timer", { remainingMs: null, afterTrack: false });
    view.rerender(<SleepTimerControls {...initial} remainingMs={1_000} endAtMs={1_000_000} />);
    vi.mocked(invoke).mockClear();
    await click("再加 10 分钟");
    expect(invoke).not.toHaveBeenCalled();
  });

  it("keeps failed commands reviewable and prevents duplicate pending submissions", async () => {
    let reject!: (e: Error) => void;
    vi.mocked(invoke).mockImplementationOnce(() => new Promise((_resolve, fail) => { reject = fail; }));
    render(<SleepTimerControls {...initial} />);
    await click("15 分钟");
    await click("30 分钟");
    expect(invoke).toHaveBeenCalledTimes(1);
    await act(async () => { reject(new Error("offline")); });
    expect(screen.getByRole("alert").textContent).toContain("offline");
    expect(initial.onClose).not.toHaveBeenCalled();
    await click("30 分钟");
    expect(initial.onClose).toHaveBeenCalledOnce();
  });

  it("does not arm end-of-track mode without a track", async () => {
    render(<SleepTimerControls {...initial} hasTrack={false} />);
    await click("播完当前歌曲后停止");
    expect(invoke).not.toHaveBeenCalled();
  });
});
