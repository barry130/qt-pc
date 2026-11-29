// @vitest-environment jsdom
/**
 * 私人 FM 页面（A7，路由 /radio）。
 *
 * 这里不测选曲算法（纯函数另见 `tests/radio-queue.test.ts`），只测**接线**：
 * 按钮打到哪个 store 动作、当前曲目/接下来几首读的是不是播放器队列、
 * 口味切换有没有落回 store。store 都是真 zustand，只把动作替换成 spy ——
 * 这样断言的是"页面调用了这个动作"，而不是"页面长得像某个快照"。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import type { Track } from "@/types";
const navigation = vi.hoisted(() => ({ navigate: vi.fn() }));
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => navigation.navigate }));

vi.mock("@/components/layout/keepAliveActive", () => ({
  useKeepAliveActive: () => true,
}));

import { useRadioStore } from "@/stores/radio";
import { usePlayerStore } from "@/stores/player";
import { RadioPage } from "@/components/mine/RadioPage";
import { qtresImageSrc } from "@/lib/lrc";

function track(id: string, title: string, singer: string): Track {
  return { id, platform: "local", title, singer, album: "专辑", picUrl: "", duration: 240 };
}

const now = track("a1", "正在放的歌", "歌手甲");
const next1 = track("a2", "下一首", "歌手乙");
const next2 = track("a3", "再下一首", "歌手丙");

beforeEach(() => {
  usePlayerStore.setState({ queue: [], queueIndex: null });
  useRadioStore.setState({
    active: false,
    queueClaimed: false,
    restoring: false,
    loading: false,
    error: null,
    taste: "heart",
    seed: null,
    usedKeys: new Set<string>(),
    pool: [],
    disliked: [],
    profile: null,
    quality: undefined,
    savedKeys: new Set<string>(),
    playedKeys: new Set<string>(),
    exhausted: false,
    start: vi.fn(async () => {}),
    stop: vi.fn(),
    setTaste: vi.fn(),
    refill: vi.fn(async () => {}),
    dislike: vi.fn(async () => {}),
    ensure: vi.fn(async () => {}),
  });
});

describe("私人 FM 页面", () => {
  it("没开始时给空态与「开始收听」，点击调 start", () => {
    render(<RadioPage />);
    expect(screen.getByText("私人 FM 尚未开始")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /开始收听/ }));
    expect(useRadioStore.getState().start).toHaveBeenCalledTimes(1);
    expect(navigation.navigate).toHaveBeenCalledWith({ to: "/radio/playing" });
  });

  it("播放中显示当前曲目与「接下来」的 5 首（读播放器队列）", () => {
    usePlayerStore.setState({ queue: [now, next1, next2], queueIndex: 0 });
    useRadioStore.setState({ active: true, queueClaimed: true });
    render(<RadioPage />);
    expect(screen.getByTestId("radio-current").textContent).toContain("正在放的歌");
    const upcoming = screen.getByTestId("radio-upcoming").textContent ?? "";
    expect(upcoming).toContain("下一首");
    expect(upcoming).toContain("再下一首");
    // 当前曲目不在「接下来」里重复出现
    expect(upcoming).not.toContain("正在放的歌");
  });

  it("点「不喜欢」把当前曲目交给 store.dislike", () => {
    usePlayerStore.setState({ queue: [now, next1], queueIndex: 0 });
    useRadioStore.setState({ active: true, queueClaimed: true });
    render(<RadioPage />);
    fireEvent.click(screen.getByRole("button", { name: /不喜欢/ }));
    expect(useRadioStore.getState().dislike).toHaveBeenCalledWith(now);
  });

  it("当前歌曲和接下来列表的在线封面都走应用内图片代理", () => {
    const current = { ...now, picUrl: "https://cdn.example/current.jpg" };
    const upcoming = { ...next1, picUrl: "http://cdn.example/next.jpg" };
    usePlayerStore.setState({ queue: [current, upcoming, next2], queueIndex: 0 });
    useRadioStore.setState({ active: true, queueClaimed: true });
    render(<RadioPage />);
    expect(screen.getByTestId("radio-current").querySelector("img")?.getAttribute("src")).toBe(qtresImageSrc(current.picUrl));
    expect(Array.from(screen.getByTestId("radio-upcoming").querySelectorAll("img"), image => image.getAttribute("src")))
      .toEqual([qtresImageSrc(upcoming.picUrl)]);
  });

  it("「补充推荐」调 refill，退出按钮调 stop", () => {
    usePlayerStore.setState({ queue: [now], queueIndex: 0 });
    useRadioStore.setState({ active: true, queueClaimed: true });
    render(<RadioPage />);
    fireEvent.click(screen.getByRole("button", { name: /补充推荐/ }));
    expect(useRadioStore.getState().refill).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: /退出 FM/ }));
    expect(useRadioStore.getState().stop).toHaveBeenCalledTimes(1);
  });

  it("口味分段器切换调 setTaste（三档都在）", () => {
    render(<RadioPage />);
    const group = screen.getByRole("radiogroup", { name: "推荐口味" });
    expect(group.textContent).toContain("心动");
    fireEvent.click(screen.getByRole("radio", { name: "探索" }));
    expect(useRadioStore.getState().setTaste).toHaveBeenCalledWith("explore");
  });

  it("错误与排空提示都会显示出来", () => {
    useRadioStore.setState({ active: true, queueClaimed: true, error: "曲库里的歌都被筛掉了", exhausted: true });
    usePlayerStore.setState({ queue: [now], queueIndex: 0 });
    render(<RadioPage />);
    expect(screen.getByRole("alert").textContent).toContain("曲库里的歌都被筛掉了");
    expect(screen.getByRole("button", { name: /重新开始收听/ })).toBeTruthy();
  });

  it("恢复中的旧队列不会提前显示为 FM，归属确认后两页入口一致", () => {
    usePlayerStore.setState({ queue: [now, next1], queueIndex: 0 });
    useRadioStore.setState({ active: true, queueClaimed: false, restoring: true });
    render(<RadioPage />);
    expect(screen.getAllByText("正在恢复私人 FM…").length).toBeGreaterThan(0);
    expect(screen.queryByTestId("radio-current")).toBeNull();
    expect(screen.queryByRole("button", { name: "打开 FM 播放页" })).toBeNull();
    act(() => useRadioStore.setState({ queueClaimed: true, restoring: false }));
    expect(screen.getByTestId("radio-current").textContent).toContain(now.title);
    expect(screen.getByRole("button", { name: "打开 FM 播放页" })).toBeTruthy();
    expect(useRadioStore.getState().start).not.toHaveBeenCalled();
  });

  it("FM 开关尚在但队列已让出时，不把普通歌曲显示为 FM", () => {
    usePlayerStore.setState({ queue: [now], queueIndex: 0 });
    useRadioStore.setState({ active: true, queueClaimed: false });
    render(<RadioPage />);
    expect(screen.getByText("私人 FM 尚未开始")).toBeTruthy();
    expect(screen.queryByTestId("radio-current")).toBeNull();
    expect(screen.queryByRole("button", { name: "打开 FM 播放页" })).toBeNull();
  });

  it("可以取消恢复且不归还旧队列，结束后可以重新开始收听", () => {
    usePlayerStore.setState({ queue: [now], queueIndex: 0 });
    useRadioStore.setState({ restoring: true });
    render(<RadioPage />);
    fireEvent.click(screen.getByRole("button", { name: "取消恢复" }));
    expect(useRadioStore.getState().stop).toHaveBeenCalledWith(false);
    expect(useRadioStore.getState().start).not.toHaveBeenCalled();
    expect(usePlayerStore.getState().queue).toEqual([now]);
    act(() => useRadioStore.setState({ restoring: false, error: "恢复超时，请重新开始收听。" }));
    expect(screen.getByRole("alert").textContent).toBe("恢复超时，请重新开始收听。");
    expect(screen.queryByText("正在恢复私人 FM…")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "开始收听" }));
    expect(useRadioStore.getState().start).toHaveBeenCalledWith(null);
  });
});
