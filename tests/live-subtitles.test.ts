import { beforeEach, describe, expect, it, vi } from "vitest";
const api = vi.hoisted(() => ({ liveStart: vi.fn(), liveStop: vi.fn(), liveStatus: vi.fn(), liveModelStatus: vi.fn(), liveModelInstall: vi.fn(), liveModelCancel: vi.fn(), liveSubtitleEnginePreference: vi.fn(), setLiveSubtitleEnginePreference: vi.fn() }));
vi.mock("@/services/liveSubtitles", () => api);
import { useLiveCaptionStore as store } from "@/stores/liveSubtitles";
const status = (id: number) => ({ active: true, sessionId: id, language: "", windowMs: 6000, windowsDone: 0, windowsFailed: 0, lastComputeMs: null });
const model = { installed: true, downloading: false, progressBytes: 1, totalBytes: 1, modelPath: "model.onnx", tokensPath: "tokens.txt", enginePath: "runtime/sherpa-onnx-c-api.dll", engineReady: true, error: null };
const window = (sessionId: number, index: number) => ({ sessionId, windowIndex: index, startMs: index * 6000, endMs: index * 6000 + 6000, cues: [{ startMs: 0, endMs: 6000, text: "文字" + index }], audioMs: 6000, computeMs: 250, droppedMs: 0 });
beforeEach(async () => {
  api.liveStop.mockResolvedValue({ active: false, sessionId: null });
  await store.getState().stop();
  vi.clearAllMocks();
  store.setState({ model, enginePreference: "auto", session: null, starting: false, installing: false, language: "", error: "", captions: [], lastWindow: -1, computeMs: null, droppedMs: 0 });
  api.liveModelInstall.mockResolvedValue(model);
  api.liveModelStatus.mockResolvedValue(model);
  api.liveStatus.mockResolvedValue({ active: false, sessionId: null });
  api.liveSubtitleEnginePreference.mockResolvedValue("auto");
  api.setLiveSubtitleEnginePreference.mockResolvedValue(undefined);
});
describe("实时字幕会话与音频事件", () => {
  it.each(["auto", "sensevoice", "whisper"])("重新加载会话保留已保存的 %s 引擎偏好，不发起安装", async (preference) => {
    api.liveSubtitleEnginePreference.mockResolvedValue(preference);
    api.liveModelStatus.mockResolvedValue({ ...model, installed: false });
    await store.getState().load();
    expect(store.getState().enginePreference).toBe(preference);
    expect(api.liveModelInstall).not.toHaveBeenCalled();
    expect(api.liveStart).not.toHaveBeenCalled();
  });
  it("SenseVoice 状态刷新失败时清除旧的已安装快照", async () => {
    api.liveModelStatus.mockRejectedValueOnce(new Error("模型状态不可用"));
    await store.getState().load();
    expect(store.getState().model).toBeNull();
    expect(store.getState().installing).toBe(false);
    expect(store.getState().error).toContain("模型状态不可用");
  });

  it("引擎设置保存失败保留上次成功值，之后可重试", async () => {
    await store.getState().setEnginePreference("sensevoice");
    api.setLiveSubtitleEnginePreference.mockRejectedValueOnce(new Error("设置保存失败"));
    await expect(store.getState().setEnginePreference("whisper")).rejects.toThrow("设置保存失败");
    expect(store.getState().enginePreference).toBe("sensevoice");
    await store.getState().setEnginePreference("whisper");
    expect(store.getState().enginePreference).toBe("whisper");
  });

  it("后发的状态刷新优先，较早返回的旧状态不会覆盖新状态", async () => {
    let resolveFirst!: (value: typeof model) => void;
    api.liveModelStatus.mockImplementationOnce(() => new Promise(resolve => { resolveFirst = resolve; }));
    const firstLoad = store.getState().load();
    api.liveModelStatus.mockResolvedValue({ ...model, installed: false });
    await store.getState().load();
    resolveFirst({ ...model, installed: true });
    await firstLoad;
    expect(store.getState().model?.installed).toBe(false);
  });

  it("加载期间停止，晚到的新会话也会被原生停止", async () => {
    let resolve!: (s: ReturnType<typeof status>) => void;
    api.liveStart.mockImplementation(() => new Promise(r => { resolve = r; }));
    const start = store.getState().start();
    expect(store.getState().starting).toBe(true);
    await store.getState().stop();
    resolve(status(41)); await start;
    expect(api.liveStop).toHaveBeenCalledWith(41);
    expect(store.getState().session).toBeNull();
    expect(store.getState().starting).toBe(false);
  });
  it("迟到的旧会话事件、重复窗和停止后的字幕均被丢弃", async () => {
    api.liveStart.mockResolvedValue(status(42)); await store.getState().start();
    store.getState().window(window(41, 0));
    store.getState().state({ sessionId: 41, active: false });
    store.getState().window(window(42, 1)); store.getState().window(window(42, 1));
    expect(store.getState().captions.map(c => c.text)).toEqual(["文字1"]);
    expect(store.getState().session?.active).toBe(true);
    await store.getState().stop(); store.getState().window(window(42, 2));
    expect(store.getState().captions).toHaveLength(1);
  });
  it("长时间播放只保留120条历史，识别错误允许后续窗继续", async () => {
    api.liveStart.mockResolvedValue(status(43)); await store.getState().start();
    for (let i = 0; i < 150; i++) store.getState().window(window(43, i));
    store.getState().failure({ sessionId: 43, windowIndex: 150, message: "暂时失败" });
    store.getState().window(window(43, 151));
    expect(store.getState().captions).toHaveLength(120);
    expect(store.getState().captions.at(-1)?.text).toBe("文字151");
    expect(store.getState().session?.active).toBe(true);
    expect(store.getState().error).toBe("");
  });
  it("静音窗口清掉浮层旧文字，历史仍可阅读", async () => {
    api.liveStart.mockResolvedValue(status(81)); await store.getState().start();
    store.getState().window(window(81, 0));
    expect(store.getState().latestText).toBe("文字0");
    store.getState().window({ ...window(81, 1), cues: [] });
    expect(store.getState().latestText).toBe("");
    expect(store.getState().captions).toHaveLength(1);
  });
  it("旧会话停止失败不能覆盖新会话", async () => {
    api.liveStart.mockResolvedValueOnce(status(82)); await store.getState().start();
    let reject!: (reason: Error) => void;
    api.liveStop.mockImplementationOnce(() => new Promise((_, fail) => { reject = fail; }));
    const stopped = store.getState().stop();
    api.liveStart.mockResolvedValueOnce(status(83)); await store.getState().start();
    reject(new Error("old session error"));
    await stopped;
    expect(store.getState().session?.sessionId).toBe(83);
    expect(store.getState().error).toBe("");
  });
  it("开始时保留语言自动检测，并防止重复启动", async () => {
    let resolve!: (s: ReturnType<typeof status>) => void;
    api.liveStart.mockImplementation(() => new Promise(r => { resolve = r; }));
    const start = store.getState().start(); await store.getState().start();
    expect(api.liveStart).toHaveBeenCalledTimes(1);
    expect(api.liveStart).toHaveBeenCalledWith("");
    resolve(status(44)); await start;
  });
  it("开始后晚到的初始状态查询不会清掉活跃会话", async () => {
    let resolve!: (s: { active: boolean; sessionId: null }) => void;
    api.liveStatus.mockImplementation(() => new Promise(r => { resolve = r; }));
    const load = store.getState().load();
    api.liveStart.mockResolvedValue(status(45)); await store.getState().start();
    resolve({ active: false, sessionId: null }); await load;
    expect(store.getState().session?.sessionId).toBe(45);
  });
});
