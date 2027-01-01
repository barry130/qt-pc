// @vitest-environment jsdom
/**
 * 设置页不再有「外观」页签（用户 2026-10-31：「把设置里面的外观删掉，
 * 改为这个按键进去」—— 外观已提为一级页 /appearance，入口在标题栏皮肤按钮）。
 *
 * 各分节组件全量替身：本用例只关心**页签清单**与「外观」这一支的去向，
 * 不关心任何一节自己的取数与交互（那些由各自测试覆盖）。
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";

const navigate = vi.hoisted(() => vi.fn());
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => navigate }));
vi.mock("@/components/settings/sections/GeneralSection", () => ({
  GeneralSection: () => <div>通用内容</div>,
}));
vi.mock("@/components/settings/sections/DesktopLyricSection", () => ({
  DesktopLyricSection: () => <div>桌面歌词内容</div>,
}));
vi.mock("@/components/settings/sections/PlaybackSection", () => ({
  PlaybackSection: () => <div>播放内容</div>,
}));
vi.mock("@/components/settings/sections/PlayerBarSection", () => ({
  PlayerBarSection: () => <div>播放条内容</div>,
}));
vi.mock("@/components/settings/sections/SoundSection", () => ({
  SoundSection: () => <div>音效内容</div>,
}));
vi.mock("@/components/settings/sections/DownloadSection", () => ({
  DownloadSection: () => <div>下载内容</div>,
}));
vi.mock("@/components/settings/sections/NetworkSection", () => ({
  NetworkSection: () => <div>网络内容</div>,
}));
vi.mock("@/components/settings/sections/AiSection", () => ({
  AiSection: () => <div>AI 内容</div>,
}));
vi.mock("@/components/settings/sections/DislikeSection", () => ({
  DislikeSection: () => <div>不喜欢内容</div>,
}));
vi.mock("@/components/settings/sections/PluginCenter", () => ({
  PluginCenter: () => <div>插件中心内容</div>,
}));
vi.mock("@/components/settings/sections/ShortcutSection", () => ({
  ShortcutSection: () => <div>快捷键内容</div>,
}));
vi.mock("@/components/settings/sections/AboutSection", () => ({
  AboutSection: () => <div>关于内容</div>,
}));
vi.mock("@/components/settings/sections/AppearanceSection", () => ({
  AppearanceSection: () => <div>外观内容</div>,
}));

import { SettingsPage } from "@/components/SettingsPage";

afterEach(() => {
  cleanup();
  navigate.mockClear();
});

function tabLabels(container: HTMLElement): string[] {
  return [...container.querySelectorAll("button")].map((b) => b.textContent?.trim() ?? "");
}

describe("设置页页签", () => {
  it("支持设置别名、多词、输入法和 Esc 清空，回车打开实际设置项", () => {
    const view = render(<SettingsPage section="general" />);
    const search = view.getByRole("searchbox", { name: "搜索设置" });
    fireEvent.change(search, { target: { value: "不存在的功能" } });
    expect(view.getByRole("status").textContent).toContain("没有匹配");
    fireEvent.keyDown(search, { key: "Escape" });
    expect(tabLabels(view.container)).toHaveLength(12);
    fireEvent.change(search, { target: { value: "缓存" } });
    expect(view.getByText("清理缓存")).toBeTruthy();
    fireEvent.change(search, { target: { value: "Discogs  曲风" } });
    expect(view.getByText("曲风识别")).toBeTruthy();
    fireEvent.keyDown(search, { key: "Enter", isComposing: true });
    expect(navigate).not.toHaveBeenCalled();
    fireEvent.keyDown(search, { key: "Enter" });
    expect(navigate).toHaveBeenCalledWith({ to: "/settings/$section", params: { section: "sound" }, search: { focus: "settings.sound.styleAnalysis.title" }, state: expect.any(Function) });
    expect(tabLabels(view.container)).toHaveLength(12);
  });

  it("切换分区只重置内容滚动，保留导航、搜索框和当前焦点", () => {
    const view = render(<SettingsPage section="general" />);
    const nav = view.getByRole("navigation");
    const search = view.getByRole("searchbox");
    const pane = view.getByText("通用内容").closest(".overflow-y-auto")!;
    pane.scrollTop = 200;
    const playback = view.getByRole("button", { name: "播放" });
    playback.focus();
    fireEvent.click(playback);
    view.rerender(<SettingsPage section="playback" />);
    expect(view.getByRole("navigation")).toBe(nav);
    expect(view.getByRole("searchbox")).toBe(search);
    expect(document.activeElement).toBe(playback);
    expect(playback.getAttribute("aria-current")).toBe("page");
    expect(view.getByText("播放内容").closest(".overflow-y-auto")).toBe(pane);
    expect(pane.scrollTop).toBe(0);
  });

  it("异步出现的设置项也能定位，切到别的分区后移除提示", async () => {
    const view = render(<SettingsPage section="playback" focus="settings.playback.outputDevice.title" />);
    const target = document.createElement("div");
    target.dataset.settingTitle = "音频输出设备";
    target.scrollIntoView = vi.fn();
    view.getByText("播放内容").append(target);
    await waitFor(() => expect(target.scrollIntoView).toHaveBeenCalledWith({ block: "center" }));
    expect(target.classList.contains("bg-primary/10")).toBe(true);
    view.rerender(<SettingsPage section="general" />);
    expect(target.classList.contains("bg-primary/10")).toBe(false);
  });

  it("页签里没有「外观」（已提为标题栏皮肤入口的一级页）", () => {
    const { container } = render(<SettingsPage section="general" />);
    const labels = tabLabels(container);
    expect(labels).not.toContain("外观");
    expect(labels).not.toContain("听歌上报");
    expect(labels).toEqual([
      "通用",
      "桌面歌词",
      "播放",
      "播放条",
      "音效",
      "下载",
      "网络",
      "AI 与模型",
      "不喜欢列表",
      "插件中心",
      "快捷键",
      "关于",
    ]);
  });

  it("即便有人用旧地址进来，也不会再渲染外观那一支（旧地址由路由跳到 /appearance）", () => {
    const { container } = render(<SettingsPage section="appearance" />);
    expect(container.textContent).not.toContain("外观内容");
  });
});
