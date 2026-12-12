// @vitest-environment jsdom
// 音源平台管理页：优先级拖拽的键盘兜底。把手聚焦后 ↑/↓ 仍走 movePolicySource
// （在「已启用」子序列内与相邻源交换）。独立成文件：source-policy 模块的内存
// 快照跨用例残留，键盘断言需要从默认 order 起算。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

const state = vi.hoisted(() => ({
  savedPolicy: null as { version: number; enabled: string[] | null; order: string[] } | null,
  registry: {
    sources: [
      { id: "wyy", name: "网易云音乐", short: "网易", color: "#f00" },
      { id: "qq", name: "QQ 音乐", short: "QQ", color: "#0f0" },
      { id: "kw", name: "酷我音乐", short: "酷我", color: "#00f" },
    ] as Array<{
      id: string;
      name: string;
      short: string;
      color: string;
      auth?: { methods: string[]; qrHint?: string };
    }>,
    get catalog() { return this.sources; },
    policy: null,
    generation: 0,
    profiles: {},
    ready: true,
    ensure: () => Promise.resolve(),
  },
  toast: vi.fn(),
  qrPollResult: { status: "waiting" as "waiting" | "scanned" | "verification_required" | "expired" },
  qrPollError: null as string | null,
  qrPollCalls: 0,
  qrCreateCalls: 0,
  qrCreateError: null as string | null,
  qrVerificationCalls: 0,
  qrVerificationError: null as string | null,
  smsError: null as string | null,
}));

vi.mock("@/services/ipc", () => ({
  getSetting: async () => null,
  setSetting: async () => undefined,
}));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: async (command: string, args: Record<string, unknown> = {}) => {
    if (command === "source_policy_set") {
      state.savedPolicy = args.policy as typeof state.savedPolicy;
    }
    return null;
  },
}));

vi.mock("@/stores/sourceRegistry", () => ({
  useSourceRegistryStore: (selector: (s: typeof state.registry) => unknown) =>
    selector(state.registry),
  useSourceLabelFn: () => (id: string) => id,
  sourceQualityOptionsOf: () => [],
}));

vi.mock("@/stores/toast", () => ({
  toast: state.toast,
  toastError: vi.fn(),
  toastSuccess: vi.fn(),
}));

vi.mock("@/source-scripts", () => ({
  authCheckUser: () => Promise.resolve({ ok: true, credential: null, user: null, refreshToken: null }),
  authImportCookie: () =>
    Promise.resolve({ ok: true, user: { id: "1", nickname: "张三", avatar: "", vip: false, vipLabel: "" } }),
  authQrCreate: () => {
    state.qrCreateCalls++;
    return state.qrCreateError === null
      ? Promise.resolve({
          key: `qs-qr-key-${state.qrCreateCalls}`,
          image: `data:image/png;base64,${state.qrCreateCalls}A==`,
          expiresInSec: 300,
        })
      : Promise.reject(new Error(state.qrCreateError));
  },
  authQrPoll: () => {
    state.qrPollCalls++;
    return state.qrPollError === null
      ? Promise.resolve(state.qrPollResult)
      : Promise.reject(new Error(state.qrPollError));
  },
  authQrCompleteVerification: () => {
    state.qrVerificationCalls++;
    return state.qrVerificationError === null
      ? Promise.resolve()
      : Promise.reject(new Error(state.qrVerificationError));
  },
  authSendSms: () => state.smsError === null
    ? Promise.resolve({ key: "qs-sms-key", message: "汽水验证码已发送" })
    : Promise.reject(new Error(state.smsError)),
  authLoginByPhone: () => Promise.reject(new Error("not used here")),
  authLoginByPassword: () => Promise.reject(new Error("not used here")),
  authSetCredential: () => Promise.resolve(),
  authClearCredential: () => Promise.resolve(),
}));

vi.mock("@/source-engine/client", () => ({
  engineInvoke: async () => ({ ready: true, message: "" }),
  onEnginePhaseChange: () => () => undefined,
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: async () => () => undefined,
}));

vi.mock("@/lib/quality", () => ({
  qualityOptionsFromRegistry: () => [],
}));

vi.mock("@/lib/source-quality", () => ({
  SOURCE_QUALITIES_CHANGED_EVENT: "source-qualities-changed",
  loadSourceQualities: async () => undefined,
  setSourcePlayQuality: async () => undefined,
  setSourceDownloadQuality: async () => undefined,
  sourcePlayQualityOf: () => "standard",
  sourceDownloadQualityOf: () => "standard",
}));

vi.mock("@/lib/source-web-login", () => ({
  runWebLoginFlow: async () => "cancelled",
}));

import { SourceAccountsPage } from "@/components/mine/SourceAccountsPage";

function dragHandleOf(id: string): HTMLElement {
  const el = document.querySelector(`[data-drag-handle="${id}"]`);
  if (!el) throw new Error(`drag handle of ${id} not found`);
  return el as HTMLElement;
}

async function awaitSaved(): Promise<string[]> {
  await waitFor(() => expect(state.savedPolicy).not.toBeNull());
  return state.savedPolicy!.order;
}

beforeEach(() => {
  state.savedPolicy = null;
  state.toast.mockClear();
  state.qrPollResult = { status: "waiting" };
  state.qrPollError = null;
  state.qrPollCalls = 0;
  state.qrCreateCalls = 0;
  state.qrCreateError = null;
  state.qrVerificationCalls = 0;
  state.qrVerificationError = null;
  state.smsError = null;
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  state.registry.sources = state.registry.sources.filter((source) => source.id !== "qs");
});

describe("音源平台管理：优先级键盘排序（把手 ↑/↓ 兜底）", () => {
  it("↑ 把 qq 上移到第一；随后 ↓ 再把它降回第二", async () => {
    render(<SourceAccountsPage />);
    await screen.findByText("网易云音乐");

    // 默认 order [] → 渲染序 [wyy, qq, kw]；↑ 上移 qq 与 wyy 交换
    fireEvent.keyDown(dragHandleOf("qq"), { key: "ArrowUp" });
    expect(await awaitSaved()).toEqual(["qq", "wyy", "kw"]);

    // 等上一次保存 accept 后再操作，避免读到旧快照
    await new Promise((r) => setTimeout(r, 10));
    state.savedPolicy = null;
    fireEvent.keyDown(dragHandleOf("qq"), { key: "ArrowDown" });
    expect(await awaitSaved()).toEqual(["wyy", "qq", "kw"]);
  });

  it("汽水扫码状态保持已扫码并显示轮询错误", async () => {
    state.registry.sources.push({
      id: "qs",
      name: "汽水音乐",
      short: "汽水",
      color: "#0ff",
      auth: { methods: ["qrcode"], qrHint: "请使用抖音扫码" },
    });
    state.qrPollResult = { status: "scanned" };
    vi.useFakeTimers();
    render(<SourceAccountsPage />);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "扫码登录" }));
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByText("汽水音乐 · 扫码登录")).toBeTruthy();
    expect(screen.getByText("等待扫码…")).toBeTruthy();

    state.qrPollError = "汽水扫码查询失败（HTTP 503）";
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    expect(screen.getByText("平台状态查询异常，暂不能判断扫码状态")).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toContain("HTTP 503");

    state.qrPollError = null;
    state.qrPollResult = { status: "scanned" };
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    expect(screen.getByText("已扫码，请在手机上确认")).toBeTruthy();

    state.qrPollResult = { status: "waiting" };
    state.qrPollError = "汽水扫码查询失败（error_code 1049）";
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    expect(screen.getByText("已检测到扫码，平台确认状态暂不可用")).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toContain("error_code 1049");

    state.qrPollError = "汽水扫码风控未通过（error_code 2156）：系统繁忙";
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    expect(screen.getByText("已检测到扫码，平台确认状态暂不可用")).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toContain("error_code 2156");
    expect(screen.queryByRole("button", { name: "刷新二维码" })).toBeNull();
    const pollCallsAfterTransientError = state.qrPollCalls;
    state.qrPollError = null;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    expect(state.qrPollCalls).toBeGreaterThan(pollCallsAfterTransientError);
    expect(screen.getByText("已扫码，请在手机上确认")).toBeTruthy();

    state.qrPollError = "汽水扫码确认连续返回 error_code 2156，且本次没有收到可验证的新 sessionid；已停止自动重试";
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    expect(screen.getByText("平台状态异常，已暂停查询，可刷新二维码重试")).toBeTruthy();
    expect(screen.getByRole("button", { name: "刷新二维码" })).toBeTruthy();
    const pollCallsAfterTerminalError = state.qrPollCalls;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(state.qrPollCalls).toBe(pollCallsAfterTerminalError);
  });

  it("汽水扫码遇到二次验证时暂停轮询，继续按钮重提官方确认请求", async () => {
    state.registry.sources.push({
      id: "qs",
      name: "汽水音乐",
      short: "汽水",
      color: "#0ff",
      auth: { methods: ["qrcode", "sms"], qrHint: "请使用抖音扫码" },
    });
    vi.useFakeTimers();
    render(<SourceAccountsPage />);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "扫码登录" }));
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    state.qrPollResult = { status: "verification_required" };
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    expect(screen.getByText(/先在手机官方 App 完成/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "已完成验证，提交确认" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "改用短信登录" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "刷新二维码" })).toBeTruthy();

    const callsWhenPaused = state.qrPollCalls;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(state.qrPollCalls).toBe(callsWhenPaused);

    state.qrPollResult = { status: "scanned" };
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "已完成验证，提交确认" }));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(state.qrVerificationCalls).toBe(1);
    expect(screen.queryByRole("button", { name: "刷新二维码" })).toBeNull();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    expect(state.qrPollCalls).toBe(callsWhenPaused + 1);
    expect(screen.getByText("已扫码，请在手机上确认")).toBeTruthy();

    state.qrPollResult = { status: "verification_required" };
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    expect(screen.getByRole("button", { name: "已完成验证，提交确认" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "改用短信登录" }));
    expect(screen.getByText("汽水音乐 · 短信登录")).toBeTruthy();
  });

  it("汽水短信限流原因留在弹窗中，避免只显示易消失的 toast", async () => {
    state.registry.sources.push({
      id: "qs",
      name: "汽水音乐",
      short: "汽水",
      color: "#0ff",
      auth: { methods: ["qrcode", "sms"], qrHint: "请使用抖音扫码" },
    });
    state.smsError = "汽水 Passport 已限流（error_code 7）：访问太频繁；请等待平台解除限制";
    render(<SourceAccountsPage />);
    fireEvent.click(screen.getByRole("button", { name: "短信登录" }));
    fireEvent.change(screen.getByPlaceholderText("手机号"), { target: { value: "13800138000" } });
    fireEvent.click(screen.getByRole("button", { name: "发送验证码" }));

    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toContain("error_code 7");
    expect(screen.getByRole("alert").textContent).toContain("访问太频繁");
  });

  it("汽水二维码刷新失败显示原因，重试成功后替换旧二维码", async () => {
    state.registry.sources.push({
      id: "qs",
      name: "汽水音乐",
      short: "汽水",
      color: "#0ff",
      auth: { methods: ["qrcode"], qrHint: "请使用抖音扫码" },
    });
    vi.useFakeTimers();
    render(<SourceAccountsPage />);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "扫码登录" }));
      await Promise.resolve();
      await Promise.resolve();
    });
    const oldImage = screen.getByAltText("登录二维码").getAttribute("src");

    state.qrPollError = "汽水扫码风控未通过（error_code 7）：访问太频繁";
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    const refreshButton = screen.getByRole("button", { name: "刷新二维码" });
    state.qrCreateError = "汽水二维码创建失败（HTTP 429）";
    await act(async () => {
      fireEvent.click(refreshButton);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByRole("alert").textContent).toContain("HTTP 429");
    expect(screen.getByRole("alert").textContent).toContain("当前二维码未替换");
    expect(screen.getByAltText("登录二维码").getAttribute("src")).toBe(oldImage);

    state.qrCreateError = null;
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "刷新二维码" }));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(state.qrCreateCalls).toBe(3);
    expect(screen.getByAltText("登录二维码").getAttribute("src")).not.toBe(oldImage);
    expect(screen.getByText("等待扫码…")).toBeTruthy();
  });
});
