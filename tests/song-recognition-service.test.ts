import { beforeEach, describe, expect, it, vi } from "vitest";
const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
import { cancelRecognition, PlaybackAudioUnavailableError, recognizeSong } from "@/services/songRecognition";

beforeEach(() => { vi.resetAllMocks(); });

describe("识曲音频来源错误边界", () => {
  it.each([
    "PLAYBACK_AUDIO_UNAVAILABLE:没有采集到播放声音",
    new Error("PLAYBACK_AUDIO_UNAVAILABLE:没有采集到播放声音"),
  ])("原生采音不可用错误可用于自动回退且移除内部标记", async (nativeError) => {
    invoke.mockRejectedValueOnce(nativeError);
    const failure = await recognizeSong("playback-session", "playback").catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(PlaybackAudioUnavailableError);
    expect(failure).toHaveProperty("message", "没有采集到播放声音");
    expect((failure as Error).cause).toBe(nativeError);
    expect(invoke).toHaveBeenCalledWith("recognize_song", {
      requestId: "playback-session", source: "playback", samples: null,
    });
  });

  it.each([
    "识曲连接失败",
    "识曲已取消",
    "播放内容已改变，请重新识别",
    new Error("播放音频采样已停止"),
    "远端响应包含 PLAYBACK_AUDIO_UNAVAILABLE:，不属于原生采音失败",
  ])("网络、取消、换曲等错误不能触发麦克风回退", async (nativeError) => {
    invoke.mockRejectedValueOnce(nativeError);
    const failure = await recognizeSong("playback-session", "playback").catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(Error);
    expect(failure).not.toBeInstanceOf(PlaybackAudioUnavailableError);
    expect(failure).toHaveProperty("message", nativeError instanceof Error ? nativeError.message : nativeError);
    expect((failure as Error).cause).toBe(nativeError);
  });

  it("无匹配保持空结果，取消操作使用传入的会话标识", async () => {
    invoke.mockResolvedValueOnce(null).mockResolvedValueOnce(undefined);
    expect(await recognizeSong("playback-session", "playback")).toBeNull();
    await cancelRecognition("microphone-session");
    expect(invoke).toHaveBeenLastCalledWith("recognition_cancel", { requestId: "microphone-session" });
  });
});
