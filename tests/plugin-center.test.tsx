// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { PluginCenter } from "@/components/settings/sections/PluginCenter";
import * as source from "@/source-scripts/source-update";
import { useSourceUpdateStore } from "@/stores/source-update";
import { useSourceRegistryStore } from "@/stores/sourceRegistry";
import { useMusicSourceStore } from "@/stores/musicSource";
import { MissingPluginPrompt } from "@/components/PluginGuide";
import { usePlayerStore } from "@/stores/player";
import { packageContinuation, usePackageContinuation } from "@/stores/packageContinuation";

const navigate = vi.hoisted(() => vi.fn());
const site = vi.hoisted(() => ({ url: "" }));
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => navigate }));

vi.mock("@/hooks/useOfficialSiteUrl", () => ({ useOfficialSiteUrl: () => site.url }));
vi.mock("@/hooks/useTauriEvent", () => ({ useTauriEvent: () => {} }));
vi.mock("@/source-scripts/source-update", async (original) => ({
  ...await original<typeof source>(),
  getSourceState: vi.fn(),
  previewPlugin: vi.fn(),
  installPlugin: vi.fn(),
  changePlugin: vi.fn(),
  discoverPlugins: vi.fn(async (local: source.SourceStateVo) => ({ local, entries: [], offers: [], errors: [] })),
}));
vi.mock("@/source-engine/client", async (original) => ({
  ...await original<typeof import("@/source-engine/client")>(),
  engineInvoke: vi.fn(async () => ({ ok: true })),
}));
import { installed, pluginState, entry } from "./fixtures/plugins";
const preview = { ...installed("kw"), token: "preview", installed: false, size: 101 };

beforeEach(() => {
  vi.clearAllMocks();
  site.url = "";
  usePackageContinuation.setState({ pending: null });
  useMusicSourceStore.setState({ activeSourceId: "wyy" });
  useSourceRegistryStore.setState({ sources: [] });
  const local = pluginState();
  useSourceUpdateStore.setState({ local, offers: [], entries: [], errors: [] });
  vi.mocked(source.getSourceState).mockResolvedValue(local);
  vi.mocked(source.changePlugin).mockResolvedValue(13);
});

it("迟到的插件缺失响应不弹窗，补装后需用户确认目标歌曲才播放", async () => {
  const track = { platform: "wyy", id: "first", title: "夜曲", singer: "歌手", album: "", duration: 180, picUrl: "" };
  const original = usePlayerStore.getState();
  const play = vi.fn(async () => {});
  usePlayerStore.setState({ preparingTrack: track, play });
  const prompt = render(<MissingPluginPrompt />);
  try {
    act(() => { window.dispatchEvent(new CustomEvent("qt-plugin-missing", { detail: { ...track, id: "old" } })); });
    expect(screen.queryByText("去安装")).toBeNull();
    act(() => { window.dispatchEvent(new CustomEvent("qt-plugin-missing", { detail: track })); });
    fireEvent.click(screen.getByText("去安装"));
    expect(navigate).toHaveBeenCalledWith({ to: "/settings/$section", params: { section: "source-package" } });
    prompt.unmount();
    render(<PluginCenter />);
    const resume = await screen.findByText("播放《夜曲》");
    expect(play).not.toHaveBeenCalled();
    expect(resume.hasAttribute("disabled")).toBe(true);
    act(() => useSourceRegistryStore.setState({ sources: [{ id: "wyy", name: "网易云", short: "网易", color: "#000" }] }));
    fireEvent.click(resume);
    expect(play).toHaveBeenCalledExactlyOnceWith(track);
    expect(usePackageContinuation.getState().pending).toBeNull();
  } finally {
    act(() => {
      usePlayerStore.setState(original);
      usePackageContinuation.setState({ pending: null });
    });
  }
});

it.each(["文件选择", "安装预览"])("取消%s后不保留本次补装操作，也不修改已有插件", async (step) => {
  const local = useSourceUpdateStore.getState().local;
  usePackageContinuation.setState({ pending: packageContinuation({ q: "夜曲", type: "song" }) });
  vi.mocked(source.previewPlugin).mockResolvedValueOnce(step === "文件选择" ? null : preview);
  render(<PluginCenter />);
  fireEvent.click(screen.getByText("从文件安装"));
  if (step === "安装预览") {
    const preview = await screen.findByRole("dialog");
    fireEvent.click(within(preview).getByText("取消"));
  }
  await waitFor(() => expect(usePackageContinuation.getState().pending).toBeNull());
  expect(source.installPlugin).not.toHaveBeenCalled();
  expect(useSourceUpdateStore.getState().local).toEqual(local);
  expect(navigate).not.toHaveBeenCalled();
});

it("旧选择框的取消结果不会清除新搜索", async () => {
  let finish!: (preview: null) => void;
  vi.mocked(source.previewPlugin).mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
  usePackageContinuation.setState({ pending: packageContinuation({ q: "夜曲", type: "song" }) });
  render(<PluginCenter />);
  fireEvent.click(screen.getByText("从文件安装"));
  const next = packageContinuation({ q: "晴天", type: "song" });
  await act(async () => {
    usePackageContinuation.setState({ pending: next });
    finish(null);
  });
  expect(usePackageContinuation.getState().pending).toBe(next);
  expect(screen.getByText("继续搜索「晴天」")).toBeTruthy();
});

it("本地模式安装插件后允许主动选源，不自动切换或展示停用平台", async () => {
  useMusicSourceStore.setState({ activeSourceId: "local" });
  useSourceRegistryStore.setState({ sources: [{ id: "qq", name: "QQ音乐", short: "QQ", color: "#000" }] });
  render(<PluginCenter />);
  const select = await screen.findByRole("combobox", { name: "选择在线音源" });
  expect(useMusicSourceStore.getState().activeSourceId).toBe("local");
  expect(within(select).queryByRole("option", { name: "网易云" })).toBeNull();
  fireEvent.change(select, { target: { value: "qq" } });
  expect(useMusicSourceStore.getState().activeSourceId).toBe("qq");
  expect(screen.queryByRole("combobox", { name: "选择在线音源" })).toBeNull();
});

it("没有官网配置时隐藏安装说明，文件选择取消后保留直链草稿", async () => {
  vi.mocked(source.previewPlugin).mockResolvedValueOnce(null);
  render(<PluginCenter />);
  expect(screen.queryByText("安装说明")).toBeNull();
  const direct = screen.getByLabelText("插件直链") as HTMLInputElement;
  const url = "https://example.org/source.qtplugin";
  fireEvent.change(direct, { target: { value: url } });
  fireEvent.click(screen.getByText("从文件安装"));
  await waitFor(() => expect(source.previewPlugin).toHaveBeenCalledWith(null));
  expect(direct.value).toBe(url);
});

it("有官网配置时提供安装教程", () => {
  site.url = "https://example.org";
  render(<PluginCenter />);
  expect(screen.getByText("安装说明")).toBeTruthy();
});

it("可以独立停用并固定某一个平台，卸载必须经用户确认", async () => {
  render(<PluginCenter />);
  fireEvent.click(screen.getAllByText("停用")[1]!);
  await waitFor(() => expect(source.changePlugin).toHaveBeenCalledWith("quietmusic.qq", "disable", 12));
  await waitFor(() => expect(screen.getAllByText("固定版本")[0]?.hasAttribute("disabled")).toBe(false));
  fireEvent.click(screen.getAllByText("固定版本")[0]!);
  await waitFor(() => expect(source.changePlugin).toHaveBeenCalledWith("quietmusic.wyy", "pin", 12));
  await waitFor(() => expect(screen.getAllByText("卸载")[0]?.hasAttribute("disabled")).toBe(false));
  fireEvent.click(screen.getAllByText("卸载")[0]!);
  const dialog = await screen.findByRole("dialog");
  expect(source.changePlugin).toHaveBeenCalledTimes(2);
  fireEvent.click(within(dialog).getByText("卸载"));
  await waitFor(() => expect(source.changePlugin).toHaveBeenCalledWith("quietmusic.wyy", "uninstall", 12));
});

it("发现更新后先对下载内容预览授权，确认后仅提交原生令牌", async () => {
  const offer = entry();
  vi.mocked(source.discoverPlugins).mockResolvedValueOnce({ local: pluginState(), entries: [offer], errors: [], offers: [offer] });
  vi.mocked(source.previewPlugin).mockResolvedValueOnce({ ...preview, ...installed("wyy", 2) });
  render(<PluginCenter />);
  const update = await screen.findByRole("button", { name: /更新.*2/ });
  fireEvent.click(update);
  expect(source.previewPlugin).toHaveBeenCalledWith(offer);
  const dialog = await screen.findByRole("dialog");
  expect(dialog.textContent).toContain("SHA-256");
  expect(source.installPlugin).not.toHaveBeenCalled();
  fireEvent.click(within(dialog).getByText("确认安装"));
  await waitFor(() => expect(source.installPlugin).toHaveBeenCalledWith("preview"));
});
