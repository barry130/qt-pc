// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({
  whisperStatus: vi.fn(), pickWhisperFile: vi.fn(), whisperCatalog: vi.fn(), installWhisper: vi.fn(), whisperInstallProgress: vi.fn(), cancelWhisperInstall: vi.fn(),
  liveModelStatus: vi.fn(), liveModelInstall: vi.fn(), liveModelCancel: vi.fn(), liveModelPickEngine: vi.fn(), liveModelResetEngine: vi.fn(), liveModelUninstall: vi.fn(),
  getSetting: vi.fn(), setSetting: vi.fn(), subtitleModelDirectory: vi.fn(), chooseSubtitleModelDirectory: vi.fn(),
}));
vi.mock("@/services/podcastSubtitles", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/services/podcastSubtitles")>(),
  whisperStatus: api.whisperStatus, pickWhisperFile: api.pickWhisperFile,
  whisperCatalog: api.whisperCatalog, installWhisper: api.installWhisper,
  whisperInstallProgress: api.whisperInstallProgress, cancelWhisperInstall: api.cancelWhisperInstall,
}));
vi.mock("@/services/liveSubtitles", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/services/liveSubtitles")>(),
  liveModelStatus: api.liveModelStatus, liveModelInstall: api.liveModelInstall, liveModelCancel: api.liveModelCancel,
  liveModelPickEngine: api.liveModelPickEngine, liveModelResetEngine: api.liveModelResetEngine, liveModelUninstall: api.liveModelUninstall,
}));
vi.mock("@/services/ipc", () => ({
  getSetting: api.getSetting, setSetting: api.setSetting,
  subtitleModelDirectory: api.subtitleModelDirectory, chooseSubtitleModelDirectory: api.chooseSubtitleModelDirectory,
}));
import * as podcastApi from "@/services/podcastSubtitles";
import * as liveApi from "@/services/liveSubtitles";
import * as ipc from "@/services/ipc";
import { LocalSubtitleModelsSection } from "@/components/settings/sections/LocalSubtitleModelsSection";
import { useLiveCaptionStore } from "@/stores/liveSubtitles";

const liveReady = { installed: true, downloading: false, progressBytes: 0, totalBytes: null, modelPath: "D:/models/live-subtitles/model.int8.onnx", tokensPath: "D:/models/live-subtitles/tokens.txt", enginePath: "D:/models/live-subtitles/runtime/sherpa-onnx-c-api.dll", engineReady: true, error: null };
const liveMissing = { ...liveReady, installed: false, engineReady: false, modelPath: "", tokensPath: "" };
const liveMissingRuntime = { ...liveReady, engineReady: false };
let savedPreference: string | null;

beforeEach(() => {
  vi.resetAllMocks();
  useLiveCaptionStore.setState(useLiveCaptionStore.getInitialState(), true);
  savedPreference = null;
  api.getSetting.mockImplementation(async () => savedPreference);
  api.setSetting.mockImplementation(async (_key: string, value: string) => { savedPreference = value; });
  vi.mocked(podcastApi.whisperStatus).mockResolvedValue({ ready: false, enginePath: "", modelPath: "", problem: "请选择本地引擎" });
  vi.mocked(podcastApi.pickWhisperFile).mockResolvedValue({ ready: false, enginePath: "", modelPath: "", problem: "" });
  vi.mocked(podcastApi.whisperCatalog).mockResolvedValue({ supported: true, engineBytes: 8_000_000, models: [
    { id: "base", label: "base · 推荐", bytes: 147_000_000 },
  ] });
  vi.mocked(podcastApi.whisperInstallProgress).mockResolvedValue(null);
  vi.mocked(liveApi.liveModelStatus).mockResolvedValue(liveMissing);
  vi.mocked(liveApi.liveModelInstall).mockResolvedValue(liveReady);
  vi.mocked(liveApi.liveModelCancel).mockResolvedValue(undefined);
  vi.mocked(liveApi.liveModelPickEngine).mockResolvedValue(liveReady);
  vi.mocked(liveApi.liveModelResetEngine).mockResolvedValue(liveReady);
  vi.mocked(liveApi.liveModelUninstall).mockResolvedValue(liveMissing);
  vi.mocked(ipc.subtitleModelDirectory).mockResolvedValue("C:/Users/test/AppData/QuietMusic");
  vi.mocked(ipc.chooseSubtitleModelDirectory).mockResolvedValue("E:/SubtitleModels");
});

it("首次打开默认自动选择引擎，保留引擎选择但不提供模型下拉或自动安装", async () => {
  render(<LocalSubtitleModelsSection />);
  const engine = await screen.findByRole("combobox", { name: "实时字幕识别引擎" }) as HTMLSelectElement;
  await waitFor(() => expect(engine.disabled).toBe(false));
  expect(engine.value).toBe("auto");
  expect(Array.from(engine.options).map(option => option.value)).toEqual(["auto", "sensevoice", "whisper"]);
  expect(screen.getAllByRole("combobox")).toHaveLength(1);
  expect(screen.getByLabelText("推荐模型").textContent).toContain("base");
  expect(ipc.getSetting).toHaveBeenCalledWith("subtitle.liveEngine");
  expect(ipc.setSetting).not.toHaveBeenCalled();
  expect(podcastApi.installWhisper).not.toHaveBeenCalled();
  expect(liveApi.liveModelInstall).not.toHaveBeenCalled();
});

it.each([
  { initial: "whisper", preference: "auto" },
  { initial: null, preference: "sensevoice" },
  { initial: null, preference: "whisper" },
])("选择 $preference 保存后重新打开仍保留该引擎且不触发安装", async ({ initial, preference }) => {
  savedPreference = initial;
  const view = render(<LocalSubtitleModelsSection />);
  const engine = await screen.findByRole("combobox", { name: "实时字幕识别引擎" }) as HTMLSelectElement;
  await waitFor(() => expect(engine.disabled).toBe(false));
  fireEvent.change(engine, { target: { value: preference } });
  await waitFor(() => expect(engine.value).toBe(preference));
  expect(ipc.setSetting).toHaveBeenCalledWith("subtitle.liveEngine", preference);
  view.unmount();

  render(<LocalSubtitleModelsSection />);
  await waitFor(() => expect((screen.getByRole("combobox", { name: "实时字幕识别引擎" }) as HTMLSelectElement).value).toBe(preference));
  expect(podcastApi.installWhisper).not.toHaveBeenCalled();
  expect(liveApi.liveModelInstall).not.toHaveBeenCalled();
});

it("引擎保存失败显示错误并保留上次选择，重新打开后仍可重试保存", async () => {
  savedPreference = "sensevoice";
  const view = render(<LocalSubtitleModelsSection />);
  const engine = await screen.findByRole("combobox", { name: "实时字幕识别引擎" }) as HTMLSelectElement;
  await waitFor(() => expect(engine.disabled).toBe(false));
  expect(engine.value).toBe("sensevoice");
  api.setSetting.mockRejectedValueOnce(new Error("设置保存失败"));
  fireEvent.change(engine, { target: { value: "whisper" } });
  expect((await screen.findByRole("alert")).textContent).toContain("设置保存失败");
  expect(engine.value).toBe("sensevoice");
  expect(engine.disabled).toBe(false);
  view.unmount();

  render(<LocalSubtitleModelsSection />);
  const reopened = await screen.findByRole("combobox", { name: "实时字幕识别引擎" }) as HTMLSelectElement;
  await waitFor(() => expect(reopened.disabled).toBe(false));
  expect(reopened.value).toBe("sensevoice");
  fireEvent.change(reopened, { target: { value: "whisper" } });
  await waitFor(() => expect(reopened.value).toBe("whisper"));
  expect(screen.queryByRole("alert")).toBeNull();
});

it("锁定 Whisper 推荐型号并集中管理文件和共用目录", async () => {
  vi.mocked(liveApi.liveModelStatus).mockResolvedValueOnce(liveReady).mockResolvedValue(liveMissing);
  render(<LocalSubtitleModelsSection />);
  expect(await screen.findByText("SenseVoice 模型已安装。")).toBeTruthy();
  expect(await screen.findByText("C:/Users/test/AppData/QuietMusic")).toBeTruthy();
  expect((await screen.findByLabelText("推荐模型")).textContent).toContain("base");
  expect(screen.queryByLabelText("下载离线模型")).toBeNull();
  await waitFor(() => expect((screen.getByRole("button", { name: "更改位置" }) as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(screen.getByRole("button", { name: "更改位置" }));
  await waitFor(() => expect(ipc.chooseSubtitleModelDirectory).toHaveBeenCalledWith(false));
  expect(await screen.findByText("E:/SubtitleModels")).toBeTruthy();
  expect(await screen.findByRole("button", { name: "下载并安装 SenseVoice" })).toBeTruthy();

  vi.mocked(podcastApi.pickWhisperFile).mockResolvedValueOnce({ ready: false, enginePath: "E:/whisper-cli.exe", modelPath: "", problem: "请选择模型" });
  fireEvent.click(screen.getByRole("button", { name: "选择引擎" }));
  expect(await screen.findByDisplayValue("E:/whisper-cli.exe")).toBeTruthy();

  vi.mocked(ipc.chooseSubtitleModelDirectory).mockResolvedValue("C:/Users/test/AppData/QuietMusic");
  fireEvent.click(screen.getByRole("button", { name: "恢复默认" }));
  await waitFor(() => expect(ipc.chooseSubtitleModelDirectory).toHaveBeenCalledWith(true));
});

it("已安装模型的运行库不可用时仍可修复或卸载", async () => {
  vi.mocked(liveApi.liveModelStatus).mockResolvedValue(liveMissingRuntime);
  render(<LocalSubtitleModelsSection />);
  expect(await screen.findByText("SenseVoice 运行库不可用，请重新选择或恢复默认引擎。")).toBeTruthy();
  const repair = await screen.findByRole("button", { name: "重新下载并修复 SenseVoice" }) as HTMLButtonElement;
  expect(repair.disabled).toBe(false);
  expect(screen.getByRole("button", { name: "卸载 SenseVoice" })).toBeTruthy();
  fireEvent.click(repair);
  await waitFor(() => expect(liveApi.liveModelInstall).toHaveBeenCalledWith(true));
});

it("已安装后仍可重新下载修复、卸载，并自行选择或恢复 SenseVoice 引擎文件", async () => {
  vi.mocked(liveApi.liveModelStatus).mockResolvedValue(liveReady);
  const custom = { ...liveReady, enginePath: "E:/sherpa/sherpa-onnx-c-api.dll" };
  vi.mocked(liveApi.liveModelPickEngine).mockResolvedValue(custom);
  vi.mocked(liveApi.liveModelResetEngine).mockResolvedValue(liveReady);
  vi.mocked(liveApi.liveModelUninstall).mockResolvedValue(liveMissing);
  render(<LocalSubtitleModelsSection />);
  expect(await screen.findByDisplayValue(liveReady.enginePath)).toBeTruthy();
  const chooseEngine = await screen.findByRole("button", { name: "选择 SenseVoice 引擎" });
  await waitFor(() => expect(chooseEngine.hasAttribute("disabled")).toBe(false));
  fireEvent.click(chooseEngine);
  expect(await screen.findByDisplayValue(custom.enginePath)).toBeTruthy();
  expect(liveApi.liveModelPickEngine).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole("button", { name: "恢复默认引擎" }));
  await waitFor(() => expect(screen.getByDisplayValue(liveReady.enginePath)).toBeTruthy());
  fireEvent.click(screen.getByRole("button", { name: "重新下载并修复 SenseVoice" }));
  await waitFor(() => expect(liveApi.liveModelInstall).toHaveBeenCalledWith(true));
  fireEvent.click(screen.getByRole("button", { name: "卸载 SenseVoice" }));
  let confirm = await screen.findByRole("dialog", { name: "卸载 SenseVoice" });
  expect(liveApi.liveModelUninstall).not.toHaveBeenCalled();
  fireEvent.click(within(confirm).getByRole("button", { name: "取消" }));
  await waitFor(() => expect(screen.queryByRole("dialog", { name: "卸载 SenseVoice" })).toBeNull());
  expect(liveApi.liveModelUninstall).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "卸载 SenseVoice" }));
  confirm = await screen.findByRole("dialog", { name: "卸载 SenseVoice" });
  fireEvent.click(within(confirm).getByRole("button", { name: "确认卸载" }));
  await waitFor(() => expect(liveApi.liveModelUninstall).toHaveBeenCalledTimes(1));
  await screen.findByRole("button", { name: "下载并安装 SenseVoice" });
});

it("Whisper 已就绪时显示已安装状态和重新配置入口", async () => {
  vi.mocked(podcastApi.whisperStatus).mockResolvedValue({ ready: true, enginePath: "C:/engine/whisper-cli.exe", modelPath: "C:/models/ggml-base.bin", problem: "" });
  render(<LocalSubtitleModelsSection />);
  expect(await screen.findByRole("status", { name: "Whisper 引擎与 base 模型已安装并配置。" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "下载并自动配置" })).toBeNull();
  expect(screen.getByRole("button", { name: "重新下载并配置" })).toBeTruthy();
});

it("保留 Whisper 下载进度，并在同页提供 SenseVoice 安装入口", async () => {
  render(<LocalSubtitleModelsSection />);
  await screen.findByRole("button", { name: "下载并自动配置" });
  await screen.findByRole("button", { name: "下载并安装 SenseVoice" });
  await waitFor(() => expect((screen.getByRole("button", { name: "下载并自动配置" }) as HTMLButtonElement).disabled).toBe(false));
  vi.mocked(liveApi.liveModelStatus).mockResolvedValue(liveReady);
  fireEvent.click(screen.getByRole("button", { name: "下载并安装 SenseVoice" }));
  await waitFor(() => expect(liveApi.liveModelInstall).toHaveBeenCalledTimes(1));
  await screen.findByText("SenseVoice 模型已安装。");
  await waitFor(() => expect((screen.getByRole("button", { name: "下载并自动配置" }) as HTMLButtonElement).disabled).toBe(false));

  const task = { id: "download", modelId: "base", running: true, phase: "model", label: "正在下载语音模型…", downloadedBytes: 10_000_000, totalBytes: 147_000_000, error: "" };
  vi.mocked(podcastApi.installWhisper).mockResolvedValue(task);
  vi.mocked(podcastApi.whisperInstallProgress).mockResolvedValue(task);
  fireEvent.click(screen.getByRole("button", { name: "下载并自动配置" }));
  expect(await screen.findByRole("progressbar", { name: "离线模型下载进度" })).toBeTruthy();
  expect(podcastApi.installWhisper).toHaveBeenCalledWith("base");
});
