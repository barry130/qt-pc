// @vitest-environment jsdom
/**
 * 标题栏的搜索入口：点一下打开**独立的搜索页**（/search 的落地页 = 历史 +
 * 热门搜索 + 热门歌单），而不是在标题栏里就地输入。
 *
 * 为什么改：标题栏里的输入框和搜索页输入框重复，且落地内容（历史 / 热搜）
 * 在标题栏那个小框里根本放不下 —— 用户点开搜索却只能盲打一个词。
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render } from "@testing-library/react";

const nav = vi.hoisted(() => ({ navigate: vi.fn(async () => {}) }));
vi.mock("@tanstack/react-router", () => ({
  Link: (props: { children?: React.ReactNode }) => <a>{props.children}</a>,
  useNavigate: () => nav.navigate,
  useRouter: () => ({ history: { back: vi.fn(), canGoBack: () => true } }),
}));
vi.mock("@/hooks/useFramelessWindow", () => ({
  useTitleBarDrag: () => ({ ref: { current: null }, onDoubleClick: vi.fn() }),
}));
vi.mock("@/components/WindowControls", () => ({ WindowControls: () => null }));
vi.mock("@/components/music-source/MusicSourceSwitcher", () => ({
  MusicSourceSwitcher: () => null,
}));
vi.mock("@/components/mine/MessagesPopover", () => ({ MessagesPopover: () => null }));

import { TitleBar } from "@/components/TitleBar";
import { CommandPalette } from "@/components/common/CommandPalette";
import { useMusicSourceStore } from "@/stores/musicSource";
import { usePlayerStore } from "@/stores/player";

afterEach(() => {
  nav.navigate.mockClear();
  useMusicSourceStore.setState({ activeSourceId: "wyy" });
});

describe("标题栏搜索入口", () => {
  it("本地模式下两个入口均将搜索交给曲库，保留原始关键词", () => {
    useMusicSourceStore.setState({ activeSourceId: "local" });
    const view = render(<><TitleBar /><CommandPalette /></>);
    fireEvent.click(view.getByRole("button", { name: "搜索" }));
    expect(nav.navigate).toHaveBeenCalledWith({ to: "/library", search: { q: "" }, state: expect.any(Function) });
    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    const input = view.getByRole("combobox");
    fireEvent.change(input, { target: { value: "  Demo 试录.flac " } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(nav.navigate).toHaveBeenLastCalledWith({ to: "/library", search: { q: "Demo 试录.flac" }, state: expect.any(Function) });
  });

  it("命令面板用耳机定位音频输出，暂停命令不会恢复暂停的歌曲", () => {
    const view = render(<CommandPalette />);
    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    const input = view.getByRole("combobox");
    fireEvent.change(input, { target: { value: "耳机" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(nav.navigate).toHaveBeenCalledWith({ to: "/settings/$section", params: { section: "playback" }, search: { focus: "settings.playback.outputDevice.title" }, state: expect.any(Function) });
    const previous = usePlayerStore.getState();
    const toggle = vi.fn();
    usePlayerStore.setState({ toggle, state: { ...previous.state!, status: "paused" } });
    try {
      fireEvent.keyDown(window, { key: "k", ctrlKey: true });
      const reopened = view.getByRole("combobox");
      fireEvent.change(reopened, { target: { value: "暂停" } });
      fireEvent.keyDown(reopened, { key: "Enter" });
      expect(toggle).not.toHaveBeenCalled();
    } finally {
      usePlayerStore.setState(previous);
    }
  });

  it("点搜索框跳到搜索页（不带关键词，落在历史 / 热搜那一屏）", () => {
    const { getByRole } = render(<TitleBar />);
    fireEvent.click(getByRole("button", { name: "搜索" }));
    expect(nav.navigate).toHaveBeenCalledWith({
      to: "/search",
      search: { q: "", type: "song" },
    });
  });

  it("不再内嵌可输入框：只有一个入口按钮，文案是提示语", () => {
    const { getByRole, queryByRole } = render(<TitleBar />);
    expect(getByRole("button", { name: "搜索" }).textContent).toContain(
      "搜索歌曲 / 歌手 / 专辑 / 歌单",
    );
    // 标题栏里不该再有文本框（输入统一在搜索页）
    expect(queryByRole("textbox")).toBeNull();
  });
});
