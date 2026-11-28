// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({ invoke: vi.fn(), listen: vi.fn(), navigate: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: api.invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: api.listen, emitTo: vi.fn(async () => {}) }));
vi.mock("@/stores/player", () => ({ usePlayerStore: { subscribe: () => () => {} } }));
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => api.navigate }));
import { LiveCaptionsButton } from "@/components/player/LiveCaptionsButton";
import { useLiveCaptionStore } from "@/stores/liveSubtitles";
import type { LiveWindow } from "@/services/liveSubtitles";

beforeEach(() => {
  vi.clearAllMocks();
  api.listen.mockResolvedValue(() => {});
  useLiveCaptionStore.setState(useLiveCaptionStore.getInitialState(), true);
});
afterEach(cleanup);

function configure(sense: boolean, whisper: boolean, preference: string | null = null, engineReady = true) {
  api.invoke.mockImplementation(async (name: string) => {
    switch (name) {
      case "get_setting": return preference;
      case "live_subtitles_model_status": return { installed: sense, downloading: false, progressBytes: 0, totalBytes: null, modelPath: "", tokensPath: "", enginePath: "runtime/sherpa-onnx-c-api.dll", engineReady: sense && engineReady, error: null };
      case "podcast_whisper_status": return { ready: whisper, enginePath: "", modelPath: "", problem: "" };
      case "live_subtitles_status": return { active: false, sessionId: null };
      case "live_subtitles_start": return { active: true, sessionId: 21, windowMs: 6000 };
      case "live_subtitles_stop": return { active: false, sessionId: null };
      default: throw new Error("Unexpected command: " + name);
    }
  });
}

describe("播放器实时字幕引擎", () => {
  it.each([
    { preference: "auto", sense: false, whisper: false, ready: false, message: "SenseVoice 与推荐版 Whisper 都尚未就绪。" },
    { preference: "auto", sense: true, whisper: false, ready: true, message: null },
    { preference: "auto", sense: false, whisper: true, ready: true, message: null },
    { preference: "auto", sense: true, whisper: true, ready: true, message: null },
    { preference: "sensevoice", sense: false, whisper: false, ready: false, message: "所选的 SenseVoice 模型或运行库尚未就绪。" },
    { preference: "sensevoice", sense: false, whisper: true, ready: false, message: "所选的 SenseVoice 模型或运行库尚未就绪。" },
    { preference: "sensevoice", sense: true, whisper: false, ready: true, message: null },
    { preference: "sensevoice", sense: true, whisper: true, engineReady: false, ready: false, message: "所选的 SenseVoice 模型或运行库尚未就绪。" },
    { preference: "sensevoice", sense: true, whisper: true, ready: true, message: null },
    { preference: "whisper", sense: false, whisper: false, ready: false, message: "所选的 Whisper 引擎或推荐 base 模型尚未就绪。" },
    { preference: "whisper", sense: true, whisper: false, ready: false, message: "所选的 Whisper 引擎或推荐 base 模型尚未就绪。" },
    { preference: "whisper", sense: false, whisper: true, ready: true, message: null },
    { preference: "whisper", sense: true, whisper: true, ready: true, message: null },
  ])("选择 $preference，SenseVoice=$sense、Whisper=$whisper 时启动就绪=$ready", async ({ preference, sense, whisper, engineReady, ready, message }) => {
    configure(sense, whisper, preference, engineReady);
    render(<LiveCaptionsButton />);
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "实时字幕" })); });
    const start = screen.getByRole("button", { name: "开启实时字幕" }) as HTMLButtonElement;
    await waitFor(() => expect(start.disabled).toBe(!ready));
    expect(api.invoke).toHaveBeenCalledWith("get_setting", { key: "subtitle.liveEngine" });
    if (message) {
      expect(screen.getByText(message)).toBeTruthy();
      expect(screen.getByRole("button", { name: "管理本地字幕模型" })).toBeTruthy();
      fireEvent.click(start);
    } else {
      expect(screen.queryByRole("button", { name: "管理本地字幕模型" })).toBeNull();
    }
    expect(api.invoke.mock.calls.some(([command]) => command === "live_subtitles_start")).toBe(false);
    expect(api.invoke.mock.calls.some(([command]) => command === "live_subtitles_model_install" || command === "podcast_whisper_install")).toBe(false);
  });

  it("刷新引擎状态期间不会以旧的已安装状态允许启动", async () => {
    configure(true, false, "sensevoice");
    useLiveCaptionStore.setState({ ...useLiveCaptionStore.getInitialState(), model: { installed: true, downloading: false, progressBytes: 0, totalBytes: null, modelPath: "", tokensPath: "", enginePath: "runtime/sherpa-onnx-c-api.dll", engineReady: true, error: null }, enginePreference: "sensevoice" });
    let resolveModel!: (value: { installed: boolean; downloading: boolean; progressBytes: number; totalBytes: null; modelPath: string; tokensPath: string; enginePath: string; engineReady: boolean; error: null }) => void;
    api.invoke.mockImplementation(async (name: string, args?: { key?: string }) => {
      if (name === "live_subtitles_model_status") return await new Promise(resolve => { resolveModel = resolve; });
      if (name === "get_setting") return args?.key === "subtitle.liveEngine" ? "sensevoice" : null;
      if (name === "podcast_whisper_status") return { ready: false, enginePath: "", modelPath: "", problem: "" };
      if (name === "live_subtitles_status") return { active: false, sessionId: null };
      throw new Error("Unexpected command: " + name);
    });
    render(<LiveCaptionsButton />);
    fireEvent.click(screen.getByRole("button", { name: "实时字幕" }));
    const start = screen.getByRole("button", { name: "开启实时字幕" }) as HTMLButtonElement;
    expect(start.disabled).toBe(true);
    await act(async () => { resolveModel({ installed: false, downloading: false, progressBytes: 0, totalBytes: null, modelPath: "", tokensPath: "", enginePath: "", engineReady: false, error: null }); });
    await waitFor(() => expect(start.disabled).toBe(true));
    expect(screen.getByText("所选的 SenseVoice 模型或运行库尚未就绪。")).toBeTruthy();
  });

  it.each([null, "", "removed-engine"])("未保存或无效的引擎偏好 %s 默认自动，可使用已有 Whisper", async (preference) => {
    configure(false, true, preference);
    render(<LiveCaptionsButton />);
    fireEvent.click(screen.getByRole("button", { name: "实时字幕" }));
    await waitFor(() => expect((screen.getByRole("button", { name: "开启实时字幕" }) as HTMLButtonElement).disabled).toBe(false));
    expect(screen.queryByRole("button", { name: "管理本地字幕模型" })).toBeNull();
    expect(api.invoke.mock.calls.some(([command]) => command === "set_setting" || command === "live_subtitles_model_install")).toBe(false);
  });

  it("已有本地播客引擎时可直接启动，不下载 SenseVoice", async () => {
    configure(false, true);
    render(<LiveCaptionsButton />);
    fireEvent.click(screen.getByRole("button", { name: "实时字幕" }));
    const start = screen.getByRole("button", { name: "开启实时字幕" }) as HTMLButtonElement;
    await waitFor(() => expect(start.disabled).toBe(false));
    fireEvent.click(start);
    await screen.findByRole("button", { name: "停止字幕" });
    expect(api.invoke).toHaveBeenCalledWith("live_subtitles_start", { language: "", windowMs: 6000 });
    expect(api.invoke.mock.calls.some(([cmd]) => cmd === "live_subtitles_model_install")).toBe(false);
  });

  it("收起面板后更新播放字幕，展开仍能阅读之前的句子", async () => {
    configure(true, false);
    let onWindow: ((event: { payload: LiveWindow }) => void) | undefined;
    api.listen.mockImplementation(async (name: string, callback: (event: { payload: LiveWindow }) => void) => {
      if (name === "live-subtitles-window") onWindow = callback;
      return () => {};
    });
    render(<LiveCaptionsButton />);
    fireEvent.click(screen.getByRole("button", { name: "实时字幕" }));
    const start = screen.getByRole("button", { name: "开启实时字幕" }) as HTMLButtonElement;
    await waitFor(() => expect(start.disabled).toBe(false));
    fireEvent.click(start);
    await screen.findByRole("button", { name: "停止字幕" });
    fireEvent.click(screen.getByRole("button", { name: "收起面板" }));

    const emitWindow = (index: number, text: string) => {
      const startMs = index * 6000;
      const endMs = startMs + 6000;
      if (!onWindow) throw new Error("实时字幕事件尚未注册");
      onWindow({ payload: { sessionId: 21, windowIndex: index, startMs, endMs,
        audioMs: 6000, computeMs: 450, droppedMs: 0, cues: [{ startMs, endMs, text }] } });
    };
    const overlay = await screen.findByRole("button", { name: "展开字幕面板" });
    act(() => emitWindow(0, "欢迎收听"));
    expect(within(overlay).getByText("欢迎收听")).toBeTruthy();
    act(() => emitWindow(1, "现在播报天气"));
    expect(within(overlay).getByText("现在播报天气")).toBeTruthy();
    expect(within(overlay).queryByText("欢迎收听")).toBeNull();

    fireEvent.click(overlay);
    const history = screen.getByLabelText("实时字幕记录");
    expect(within(history).getByText("欢迎收听")).toBeTruthy();
    expect(within(history).getByText("现在播报天气")).toBeTruthy();
  });
});
