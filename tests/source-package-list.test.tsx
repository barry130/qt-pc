// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { SourcePackageSection } from "@/components/settings/sections/SourcePackageSection";
import * as source from "@/source-scripts/source-update";
import { useSourceUpdateStore } from "@/stores/source-update";
import { useSourceRegistryStore } from "@/stores/sourceRegistry";
import { useMusicSourceStore } from "@/stores/musicSource";
import { PlayPackPrompt } from "@/components/PlayPackPrompt";
import { usePlayerStore } from "@/stores/player";
import { packageContinuation, usePackageContinuation } from "@/stores/packageContinuation";

const navigate = vi.hoisted(() => vi.fn());
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => navigate }));

vi.mock("@/hooks/useOfficialSiteUrl", () => ({ useOfficialSiteUrl: () => "" }));
vi.mock("@/hooks/useTauriEvent", () => ({ useTauriEvent: () => {} }));
vi.mock("@/source-scripts/source-update", async (original) => ({
  ...await original<typeof source>(),
  getSourceState: vi.fn(),
  stageSourceFromFile: vi.fn(),
  installStagedSource: vi.fn(),
  activateSourcePack: vi.fn(),
  uninstallSourcePack: vi.fn(),
}));

function makePack(id: string, kind: source.SourcePackKind): source.SourcePackVo {
  return {
    id, kind, name: id, dir: id, versionCode: 7, versionName: "1.2", installSource: "file",
    installRef: "", installedAt: 0, updatedAt: 0, updateUrl: "", skipCodes: [],
    lastError: "", lastErrorAt: 0, lastProbeAt: 0,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  usePackageContinuation.setState({ pending: null });
  useMusicSourceStore.setState({ activeSourceId: "wyy" });
  useSourceRegistryStore.setState({ sources: [] });
  let local: source.SourceStateVo = {
    schema: 3, lastCheckAt: 0, activeMetaId: "meta-one", activeId: "play-one",
    packs: [makePack("meta-one", "meta"), makePack("meta-two", "meta"), makePack("play-one", "play")],
  };
  useSourceUpdateStore.setState({ local, offers: [], busy: false });
  vi.mocked(source.getSourceState).mockImplementation(async () => local);
  vi.mocked(source.activateSourcePack).mockImplementation(async (id, kind) => {
    local = { ...local, [kind === "meta" ? "activeMetaId" : "activeId"]: id || null };
  });
  vi.mocked(source.uninstallSourcePack).mockImplementation(async (id) => {
    local = { ...local, packs: local.packs.filter((pack) => pack.id !== id) };
  });
});

it("迟到的缺包响应不弹窗，补装后需用户确认目标歌曲才播放", async () => {
  const track = { platform: "wyy", id: "first", title: "夜曲", singer: "歌手", album: "", duration: 180, picUrl: "" };
  const original = usePlayerStore.getState();
  const play = vi.fn(async () => {});
  usePlayerStore.setState({ preparingTrack: track, play });
  const prompt = render(<PlayPackPrompt />);
  try {
    act(() => { window.dispatchEvent(new CustomEvent("qt-play-pack-missing", { detail: { ...track, id: "old" } })); });
    expect(screen.queryByText("去安装")).toBeNull();
    act(() => { window.dispatchEvent(new CustomEvent("qt-play-pack-missing", { detail: track })); });
    fireEvent.click(screen.getByText("去安装"));
    expect(navigate).toHaveBeenCalledWith({ to: "/settings/$section", params: { section: "source-package" } });
    prompt.unmount();
    render(<SourcePackageSection />);
    const resume = await screen.findByText("播放《夜曲》");
    expect(play).not.toHaveBeenCalled();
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

it.each(["文件选择", "安装预览"])("取消%s后不保留本次补装操作，也不修改已有音源包", async (step) => {
  const local = useSourceUpdateStore.getState().local;
  usePackageContinuation.setState({ pending: packageContinuation({ q: "夜曲", type: "song" }) });
  vi.mocked(source.stageSourceFromFile).mockResolvedValueOnce(step === "文件选择" ? null : {
    ...makePack("meta-new", "meta"), token: "preview", channel: "file", reference: "meta.js", signatureVerified: false, installedCode: 0,
  });
  render(<SourcePackageSection />);
  fireEvent.click(screen.getByText("从本地文件"));
  fireEvent.click(screen.getByText("选择文件…"));
  if (step === "安装预览") {
    const preview = await screen.findByRole("dialog");
    fireEvent.click(within(preview).getByText("取消"));
  }
  await waitFor(() => expect(usePackageContinuation.getState().pending).toBeNull());
  expect(source.installStagedSource).not.toHaveBeenCalled();
  expect(useSourceUpdateStore.getState().local).toEqual(local);
  expect(navigate).not.toHaveBeenCalled();
});

it("旧选择框的取消结果不会清除新搜索", async () => {
  let finish!: (preview: null) => void;
  vi.mocked(source.stageSourceFromFile).mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
  usePackageContinuation.setState({ pending: packageContinuation({ q: "夜曲", type: "song" }) });
  render(<SourcePackageSection />);
  fireEvent.click(screen.getByText("从本地文件"));
  fireEvent.click(screen.getByText("选择文件…"));
  const next = packageContinuation({ q: "晴天", type: "song" });
  await act(async () => {
    usePackageContinuation.setState({ pending: next });
    finish(null);
  });
  expect(usePackageContinuation.getState().pending).toBe(next);
  expect(screen.getByText("继续搜索「晴天」")).toBeTruthy();
});

it("本地模式安装数据包后允许主动选源，不自动切换或展示停用平台", async () => {
  useMusicSourceStore.setState({ activeSourceId: "local" });
  useSourceRegistryStore.setState({ sources: [{ id: "qq", name: "QQ音乐", short: "QQ", color: "#000" }] });
  render(<SourcePackageSection />);
  const select = await screen.findByRole("combobox", { name: "选择在线音源" });
  expect(useMusicSourceStore.getState().activeSourceId).toBe("local");
  expect(within(select).queryByRole("option", { name: "网易云" })).toBeNull();
  fireEvent.change(select, { target: { value: "qq" } });
  expect(useMusicSourceStore.getState().activeSourceId).toBe("qq");
  expect(screen.queryByRole("combobox", { name: "选择在线音源" })).toBeNull();
});

it("列表保留分组单选，停用只出现在生效数据包的更多操作里", async () => {
  render(<SourcePackageSection />);
  const meta = within(screen.getByRole("group", { name: "数据包" }));
  expect(meta.getAllByRole("radio")).toHaveLength(2);
  expect(screen.queryByRole("button", { name: /卸载|停用/ })).toBeNull();
  fireEvent.click(meta.getByRole("button", { name: "meta-one的更多操作" }));
  fireEvent.click(meta.getByRole("button", { name: /停用数据包/ }));
  await waitFor(() => expect(meta.queryByRole("radio", { checked: true })).toBeNull());
  expect(screen.getByText("已停用数据包（在线数据不可用）")).toBeTruthy();
  fireEvent.click(meta.getByRole("radio", { name: /启用 meta-two/ }));
  await waitFor(() => expect(meta.getByRole("radio", { checked: true }).getAttribute("aria-label")).toContain("meta-two"));
  expect(within(screen.getByRole("group", { name: "播放包" })).getByRole("radio", { checked: true })).toBeTruthy();
});

it("收起会取消卸载确认；卸载生效播放包前仍提示后果", async () => {
  render(<SourcePackageSection />);
  const more = screen.getByRole("button", { name: "play-one的更多操作" });
  fireEvent.click(more);
  expect(screen.queryByRole("button", { name: /停用数据包/ })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "卸载" }));
  const confirm = await screen.findByRole("button", { name: "确认卸载" });
  expect(screen.getByText(/在线播放将不可用/)).toBeTruthy();
  fireEvent.keyDown(confirm, { key: "Escape" });
  expect(document.activeElement).toBe(more);
  fireEvent.click(more);
  fireEvent.click(screen.getByRole("button", { name: "卸载" }));
  expect(source.uninstallSourcePack).not.toHaveBeenCalled();
  await waitFor(() => expect((screen.getByRole("button", { name: "确认卸载" }) as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(screen.getByRole("button", { name: "确认卸载" }));
  await waitFor(() => expect(screen.queryByRole("group", { name: "播放包" })).toBeNull());
  expect(source.uninstallSourcePack).toHaveBeenCalledWith("play-one");
});
