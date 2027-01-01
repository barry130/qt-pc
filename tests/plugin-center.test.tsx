// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { PluginCenter } from "@/components/settings/sections/PluginCenter";
import * as source from "@/source-scripts/source-update";
import { engineInvoke } from "@/source-engine/client";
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
  saveRoutes: vi.fn(),
  previewPlugin: vi.fn(),
  decryptPreview: vi.fn(),
  discardPreview: vi.fn(),
  unlockPlugin: vi.fn(),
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
  vi.mocked(engineInvoke).mockResolvedValue({ ok: true });
  site.url = "";
  usePackageContinuation.setState({ pending: null });
  useMusicSourceStore.setState({ activeSourceId: "wyy" });
  useSourceRegistryStore.setState({ sources: [] });
  const local = pluginState();
  useSourceUpdateStore.setState({ ...useSourceUpdateStore.getInitialState(), local }, true);
  vi.mocked(source.getSourceState).mockResolvedValue(local);
  vi.mocked(source.changePlugin).mockResolvedValue(13);
});

it("shows the catalog problem next to the recovery action without suggesting a reconnect", async () => {
  const local = { ...pluginState(), plugins: [], legacyDetected: true, migrated: false, legacyPending: ["qq"] };
  vi.mocked(source.getSourceState).mockResolvedValue(local);
  const reason = "此版本未配置官方插件服务";
  vi.mocked(source.discoverPlugins).mockResolvedValueOnce({ local, entries: [], offers: [], errors: [reason] });
  render(<PluginCenter />);
  const section = (await screen.findByText(reason)).closest("section")!;
  expect(within(section).getByRole("button", { name: "继续迁移" })).toBeTruthy();
  expect(screen.getAllByText(reason)).toHaveLength(1);
  expect(screen.queryByText(/联网后会重试/)).toBeNull();
});

// Use the engine's route validator and planner with in-memory plugins, including after a reload.
function renderWithRoutes(state = pluginState()) {
  const code = readFileSync("src-tauri/src/plugin_host.js", "utf8");
  const host = new Function("globalThis", code + "\nreturn globalThis.QuietMusicHost;")({});
  vi.mocked(source.getSourceState).mockImplementation(async () => state);
  vi.mocked(source.saveRoutes).mockImplementation(async (routes, revision) => {
    if (revision !== state.revision) throw new Error("stale revision");
    state = { ...state, routes: structuredClone(routes), revision: revision + 1 };
    return state.revision;
  });
  vi.mocked(engineInvoke).mockImplementation(async (entry, args) => {
    if (entry === "defaultPluginRoutes") return { fallback: host.defaultRoutes(args.platform) };
    if (entry === "validatePluginRoute") {
      host.validateRoute(args.route, args.manifest);
      return { ok: true };
    }
    if (entry !== "routePreview") throw new Error(entry);
    const runtime = host.create({
      ...state,
      load(id: string) {
        const manifest = state.plugins.find(slot => slot.manifest.id === id)!.manifest;
        return {
          describe: () => manifest,
          create: () => ({
            data: { setSourcePolicy() {} }, resolve() {}, tiers: (quality: string) => [[quality]],
          }),
        };
      },
    });
    try { return JSON.parse(await runtime.entries.routePreview(args)); }
    finally { runtime.close(); }
  });
  useSourceUpdateStore.setState({ local: state });
  render(<PluginCenter />);
  return async () => {
    fireEvent.click(screen.getAllByText("配置")[0]!);
    return within(await screen.findByRole("dialog"));
  };
}

it("旧官方登录线路只显示七个中文档位，普通线路保留自己的音质标识", async () => {
  const state = pluginState();
  const manifest = state.plugins[0]!.manifest;
  if (manifest.format !== "script") throw new Error("fixture");
  const ids = ["standard", "higher", "exhigh", "lossless", "hires", "jyeffect", "jymaster"];
  const labels = ["标准", "较高", "极高", "无损", "高解析度无损", "高清臻音", "超清母带"];
  manifest.auth = { officialQualities: ids.map((id, i) => ({ id, name: labels[i]! })) };
  manifest.lines.unshift({ id: "official:wyy", name: "官方登录线路", kind: "official", requiresLogin: true,
    qualities: [...ids, "128", "320", "flac", "flac24bit"] });
  const dialog = await renderWithRoutes(state)();
  expect(dialog.getByText(labels.join(" · "))).toBeTruthy();
  expect(dialog.queryByText(/standard · higher/)).toBeNull();
  expect(dialog.getAllByText("128 · 320")).toHaveLength(3);
  expect(manifest.lines[0]!.qualities).toHaveLength(11);
});

it("保存后重开时仅下载 320 改变顺序，只借用所选 QQ 线路，并保留数据开关", async () => {
  const open = renderWithRoutes();
  const dialog = await open();
  fireEvent.change(dialog.getByLabelText("所有用途"), { target: { value: "download" } });
  fireEvent.change(dialog.getByLabelText("所有音质"), { target: { value: "320" } });
  fireEvent.click(dialog.getByRole("button", { name: "下移 a" }));
  fireEvent.click(dialog.getByText("跨平台换源"));
  fireEvent.click(dialog.getByRole("checkbox", { name: /kw\/kw-core/ }));
  fireEvent.click(dialog.getByLabelText("qq · b"));
  fireEvent.click(dialog.getByText("数据源"));
  fireEvent.click(dialog.getByLabelText("搜索"));
  fireEvent.click(dialog.getByText("保存"));
  await waitFor(() => expect(source.saveRoutes).toHaveBeenCalledWith({
    wyy: { byPurpose: { "download:320": ["b", "a", "c"] },
      fallback: [{ platform: "qq", lineId: "b" }], disabledData: ["search"] },
  }, 12));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

  const reopened = await open();
  fireEvent.click(reopened.getByText("查看已生效的线路"));
  const active = () => reopened.getAllByRole("listitem").map(item => item.textContent);
  await waitFor(() => expect(active()).toEqual(["wyy · a · 320", "wyy · b · 320", "wyy · c · 320", "qq · b · 320"]));
  fireEvent.change(reopened.getByLabelText("所有用途"), { target: { value: "download" } });
  fireEvent.click(reopened.getByText("查看已生效的线路"));
  await waitFor(() => expect(active()).toEqual(["wyy · b · 320", "wyy · a · 320", "wyy · c · 320", "qq · b · 320"]));
  fireEvent.click(reopened.getByText("跨平台换源"));
  expect((reopened.getByLabelText("qq · b") as HTMLInputElement).checked).toBe(true);
  expect((reopened.getByLabelText("qq · a") as HTMLInputElement).checked).toBe(false);
  fireEvent.click(reopened.getByText("数据源"));
  expect((reopened.getByLabelText("搜索") as HTMLInputElement).checked).toBe(false);
});

it("隐藏其他系统专属线路，调序保留其位置，停用搜索后不再提供跨平台匹配", async () => {
  const state = pluginState();
  const qq = state.plugins[1]!.manifest;
  if (qq.format !== "script") throw new Error("missing script fixture");
  qq.features.search = false;
  state.plugins[0]!.manifest.lines[1]!.systems = [1101];
  const dialog = await renderWithRoutes(state)();
  expect(dialog.queryByLabelText("b")).toBeNull();
  fireEvent.click(dialog.getByRole("button", { name: "下移 a" }));
  fireEvent.click(dialog.getByText("跨平台换源"));
  expect(dialog.queryByLabelText("qq · a")).toBeNull();
  fireEvent.click(dialog.getByText("保存"));
  await waitFor(() => expect(source.saveRoutes).toHaveBeenCalledWith({ wyy: { order: ["c", "b", "a"] } }, 12));
});

it("同一线路的不同音质能分别排序和取消，保存后只保留选定档位", async () => {
  const state = pluginState();
  const high = { platform: "wyy", lineId: "a", quality: "320" };
  const low = { ...high, quality: "128" };
  state.routes.wyy = { strategy: "custom", fallback: [], customOrder: [high, low] };
  const open = renderWithRoutes(state);
  const dialog = await open();
  fireEvent.click(dialog.getByText("跨平台换源"));
  fireEvent.click(dialog.getByRole("button", { name: "上移 wyy · a · 128" }));
  fireEvent.click(dialog.getByLabelText("wyy · a · 320"));
  expect((dialog.getByLabelText("wyy · a · 128") as HTMLInputElement).checked).toBe(true);
  fireEvent.click(dialog.getByText("保存"));
  await waitFor(() => expect(source.saveRoutes).toHaveBeenCalledWith({
    wyy: { strategy: "custom", fallback: [], customOrder: [low] },
  }, 12));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  const reopened = await open();
  fireEvent.click(reopened.getByText("跨平台换源"));
  expect((reopened.getByLabelText("wyy · a · 128") as HTMLInputElement).checked).toBe(true);
});

it("线路配置和 HTTP 编辑器在窗口缩放后遵守公共弹窗限高", async () => {
  const dialog = await renderWithRoutes()();
  try {
    for (const height of [640, 760, 900]) {
      vi.stubGlobal("innerHeight", height);
      fireEvent.resize(window);
      expect(screen.getByRole("dialog").style.maxHeight).toBe(Math.floor(height * 0.6) + "px");
    }
    fireEvent.click(dialog.getByText("添加 HTTP 线路"));
    expect(screen.getByRole("dialog").style.maxHeight).toBe("540px");
    expect(document.activeElement).toBe(dialog.getByLabelText("名称"));
  } finally {
    vi.unstubAllGlobals();
  }
});

it("匿名 HTTP 线路保存前校验参数，编辑保留标识、排序和禁止借用设置", async () => {
  const open = renderWithRoutes();
  const dialog = await open();
  fireEvent.click(dialog.getByText("添加 HTTP 线路"));
  const fill = (name: string, value: string) => fireEvent.change(dialog.getByLabelText(name), { target: { value } });
  fill("名称", "自选线路");
  fill("请求地址", "https://example.org/play");
  fill("请求方式", "POST");
  fill("POST 参数（JSON 对象）", '{"id":"{id}","rate":"{cookie}"}');
  fireEvent.click(dialog.getByText("保存"));
  expect((await dialog.findByRole("alert")).textContent).toContain("未授权");
  expect(source.saveRoutes).not.toHaveBeenCalled();
  fill("POST 参数（JSON 对象）", '{"id":"{id}","rate":"{quality}"}');
  fill("音质参数映射（可选）", '{"320":"hq"}');
  fireEvent.click(dialog.getByText("保存"));
  fireEvent.click(await dialog.findByRole("button", { name: "上移 自选线路" }));
  fireEvent.click(dialog.getByText("编辑"));
  fill("名称", "改名线路");
  fireEvent.click(dialog.getByText("保存"));
  await dialog.findByLabelText("改名线路");
  fireEvent.click(dialog.getByText("保存"));
  await waitFor(() => expect(source.saveRoutes).toHaveBeenCalledOnce());
  const route = vi.mocked(source.saveRoutes).mock.calls[0]![0].wyy!;
  const line = route.customLines![0]!;
  expect(line.id).toMatch(/^user:/);
  expect(line).toMatchObject({ name: "改名线路", request: {
    method: "POST", url: "https://example.org/play", body: { id: "{id}", rate: "{quality}" }, qualityMap: { "320": "hq" },
  } });
  expect(route.order).toEqual(["a", "b", line.id, "c"]);
  expect(route.noBorrow).toEqual([line.id]);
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

it("预览 MusicFree 订阅只列出目录，选择时才加载对应脚本", async () => {
  const repository = "https://example.org/sub/main.json";
  const item = { name: "QQ音乐", versionName: "1.9.67", url: "https://example.org/qq.js", sha256: "e".repeat(64) };
  vi.mocked(source.previewPlugin).mockResolvedValueOnce({ pending: "subscription", repository, plugins: [item] })
    .mockResolvedValueOnce(null);
  render(<PluginCenter />);
  fireEvent.change(screen.getByLabelText("插件直链"), { target: { value: repository } });
  fireEvent.click(screen.getByText("预览"));
  const label = await screen.findByText("QQ音乐 · 1.9.67");
  expect(source.previewPlugin).toHaveBeenCalledTimes(1);
  expect(source.installPlugin).not.toHaveBeenCalled();
  fireEvent.click(within(label.parentElement!.parentElement!).getByText("预览"));
  expect(source.previewPlugin).toHaveBeenLastCalledWith(item);
  expect(source.installPlugin).not.toHaveBeenCalled();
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
  const rows = screen.getAllByRole("listitem");
  const more = within(rows[0]!).getByRole("button", { name: "wyy的更多操作" });
  fireEvent.click(within(rows[1]!).getByRole("button", { name: "停用" }));
  await waitFor(() => expect(source.changePlugin).toHaveBeenCalledWith("quietmusic.qq", "disable", 12));
  await waitFor(() => expect(more.hasAttribute("disabled")).toBe(false));
  fireEvent.click(more);
  const pin = screen.getByRole("menuitem", { name: "固定版本" });
  expect(document.activeElement).toBe(pin);
  fireEvent.keyDown(pin, { key: "Escape" });
  expect(screen.queryByRole("menu")).toBeNull();
  expect(document.activeElement).toBe(more);
  fireEvent.click(more);
  fireEvent.click(screen.getByRole("menuitem", { name: "固定版本" }));
  await waitFor(() => expect(source.changePlugin).toHaveBeenCalledWith("quietmusic.wyy", "pin", 12));
  await waitFor(() => expect(more.hasAttribute("disabled")).toBe(false));
  fireEvent.click(more);
  fireEvent.click(screen.getByRole("menuitem", { name: "卸载" }));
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

it("加密插件先解锁再授权，解锁码仅交给本次原生预览", async () => {
  const file = { token: "pending", pending: "unlock" as const };
  vi.mocked(source.previewPlugin).mockResolvedValueOnce(file);
  vi.mocked(source.decryptPreview).mockResolvedValueOnce({ ...preview, encrypted: true });
  render(<PluginCenter />);
  fireEvent.click(screen.getByText("从文件安装"));
  const field = await screen.findByLabelText("插件解锁码");
  expect(field.getAttribute("type")).toBe("password");
  fireEvent.change(field, {target: {value:"sample"}});
  fireEvent.click(screen.getByRole("button", {name:"解锁插件"}));
  expect(await screen.findByText("确认安装")).toBeTruthy();
  expect(source.decryptPreview).toHaveBeenCalledWith(file, "sample");
  expect(source.installPlugin).not.toHaveBeenCalled();
  expect(screen.queryByLabelText("插件解锁码")).toBeNull();
  fireEvent.click(screen.getByText("确认安装"));
  await waitFor(() => expect(source.installPlugin).toHaveBeenCalledWith("preview"));
});

it("LX 线路并入平台排序，锁定的线路隐藏", async () => {
  const state = pluginState();
  const make = (locked: boolean): source.PluginSlot => {
    const id = locked ? "inactive" : "active";
    return { ...installed(id), locked, manifest: {
      apiVersion: 2, format:"lx", permissions:["network"], name:id, id:"lx."+id, platform:"lx_"+id,
      systems:[1103], versionCode:1, versionName:"1", features:{}, lines:[{name:"LX · "+id,
        id:"lx:"+id+":wyy", targetPlatform:"wyy", kind:"lx", qualities:["320"]}],
    }};
  };
  state.plugins.push(make(false), make(true));
  const dialog = await renderWithRoutes(state)();
  expect(dialog.getByText("LX · active")).toBeTruthy();
  expect(dialog.queryByText("LX · inactive")).toBeNull();
});
