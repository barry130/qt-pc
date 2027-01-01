// @vitest-environment jsdom
/**
 * 更新弹窗的「更新说明」支持富文本（用户 m10847：「qt-pc 的升级通知也要支持富文本格式」）。
 *
 * 后端 `versionInfo` 与移动端一致按 HTML 下发（qt-uniappx 的 qt-upgrade-popup 就是
 * `:html="info.versionInfo"`），PC 之前整段 `<p className="whitespace-pre-wrap">` 当纯文本
 * 渲染，标签会原样露出来。这里覆盖四条：
 * 1. HTML 真的被解析成元素（<b> → STRONG，标签串本身不出现在正文里）；
 * 2. 危险片段（<script>）被剔除，不会当正文显示；
 * 3. 纯文本照旧按段落渲染（含换行的老公告不能变成一坨）；
 * 4. 说明为空时仍显示「暂无更新说明」。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";

vi.mock("@/services/ipc", () => ({
  astralAppUpdate: vi.fn(),
  getAppVersion: vi.fn(async () => ({ versionCode: 312, versionName: "3.1.2" })),
  onUpdateDownloadProgress: vi.fn(async () => () => undefined),
  resolveUpdateUrl: vi.fn(async () => ({ downloadUrl: "https://example.com/app.exe" })),
  downloadUpdateFile: vi.fn(async () => "C:/tmp/app.exe"),
  runUpdateInstaller: vi.fn(async () => undefined),
  runUpdateBrowser: vi.fn(async () => undefined),
}));

import { runCheck } from "@/hooks/useUpdateCheck";
import { astralAppUpdate, runUpdateBrowser } from "@/services/ipc";
import { UpdateDialog } from "@/components/update/UpdateDialog";
import { useUpdateStore } from "@/stores/update";
import type { AppUpdateInfo } from "@/types";

function info(over: Partial<AppUpdateInfo> = {}): AppUpdateInfo {
  return {
    versionCode: 260101,
    versionName: "v3.2.0",
    versionInfo: "",
    updateType: "1",
    downloadUrl: "https://example.com/app.exe",
    browserUrl: "https://example.com/download",
    isGithub: 0,
    channel: "official",
    isForce: 0,
    fileSize: 0,
    md5: "",
    ...over,
  };
}

function show(versionInfo: string): void {
  useUpdateStore.setState({ info: info({ versionInfo }), dismissed: false });
  render(<UpdateDialog />);
}

describe("更新弹窗的富文本更新说明", () => {
  beforeEach(() => {
    useUpdateStore.setState({ info: null, dismissed: false });
  });
  afterEach(() => {
    cleanup();
  });

  it("HTML 说明被解析成元素，标签不会原样露出", () => {
    show("<p>本次修复了<b>卡顿</b>问题</p><p>新增歌词逐字高亮</p>");
    const bold = screen.getByText("卡顿");
    expect(bold.tagName).toBe("STRONG");
    expect(screen.getByText("新增歌词逐字高亮")).toBeTruthy();
    // 标签串本身不该作为文本出现（纯文本渲染时会出现「<b>卡顿</b>」）
    expect(document.body.textContent).not.toContain("<b>");
    expect(document.body.textContent).not.toContain("</p>");
  });

  it("列表与链接：结构保留，链接可点", () => {
    show(
      '<ul><li>支持分享图片二维码</li><li>更新说明支持富文本</li></ul>' +
        '<p>详见 <a href="https://example.com/download">下载页</a></p>',
    );
    expect(document.querySelectorAll("li").length).toBe(2);
    const link = screen.getByText("下载页").closest("a");
    expect(link?.getAttribute("href")).toBe("https://example.com/download");
  });

  it("script 等危险片段被剔除，不进正文", () => {
    show("<p>正常说明</p><script>alert('xss')</script>");
    expect(screen.getByText("正常说明")).toBeTruthy();
    expect(document.body.textContent).not.toContain("alert('xss')");
  });

  it("纯文本说明仍按段落渲染（换行 / 链接可点）", () => {
    show("第一行：修复闪退\n第二行：见 https://example.com/download");
    expect(screen.getByText(/第一行：修复闪退/)).toBeTruthy();
    expect(screen.getByText(/第二行：见/)).toBeTruthy();
    const link = screen.getByText("https://example.com/download").closest("a");
    expect(link?.getAttribute("href")).toBe("https://example.com/download");
  });

  it("说明为空：仍然显示「暂无更新说明」", () => {
    show("   ");
    expect(screen.getByText("暂无更新说明")).toBeTruthy();
  });
});

describe("更新提醒策略", () => {
  const request = vi.mocked(astralAppUpdate);
  const { setUpdate, dismiss } = useUpdateStore.getState();
  beforeEach(() => {
    request.mockReset();
    useUpdateStore.setState({ info: null, dismissed: false, deferredAt: 0, skippedVersion: null });
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    localStorage.removeItem("qt-app-update-deferred-at");
    localStorage.removeItem("qt-app-update-skipped-version");
  });

  it("明确选择暂不后跨版本延后七天，手动检查仍可打开，时间回拨时忽略未来记录", async () => {
    const at = 1800000000000;
    const now = vi.spyOn(Date, "now").mockReturnValue(at);
    show("旧公告");
    fireEvent.click(screen.getByText("暂不更新"));
    expect(screen.queryByText("旧公告")).toBeNull();
    expect(localStorage.getItem("qt-app-update-deferred-at")).toBe(String(at));
    cleanup();
    const later = info({ versionCode: 260102, versionInfo: "新公告" });
    request.mockResolvedValue(later);
    now.mockReturnValue(at + 7 * 86400000 - 1);
    await runCheck(setUpdate, true);
    expect(useUpdateStore.getState().dismissed).toBe(true);
    await runCheck(setUpdate);
    render(<UpdateDialog />);
    expect(screen.getByText("新公告")).toBeTruthy();
    cleanup();
    now.mockReturnValue(at + 7 * 86400000);
    setUpdate(later, true);
    expect(useUpdateStore.getState().dismissed).toBe(false);
    now.mockReturnValue(at - 1);
    setUpdate(later, true);
    expect(useUpdateStore.getState().dismissed).toBe(false);
  });

  it("跳过仅对同渠道同一版本的自动提醒生效，重启后仍可手动检查或强制升级", async () => {
    show("本次公告");
    fireEvent.click(screen.getByRole("button", { name: "跳过此版本" }));
    expect(screen.queryByText("本次公告")).toBeNull();
    expect(localStorage.getItem("qt-app-update-deferred-at")).toBeNull();
    cleanup();
    vi.resetModules();
    const { useUpdateStore: restarted } = await import("@/stores/update");
    const update = restarted.getState().setUpdate;
    update(info(), true);
    expect(restarted.getState()).toMatchObject({ dismissed: true, info: null });
    update(info({ versionCode: 260102 }), true);
    expect(restarted.getState().dismissed).toBe(false);
    update(info({ channel: "preview" }), true);
    expect(restarted.getState().dismissed).toBe(false);
    update(info());
    expect(restarted.getState().dismissed).toBe(false);
    const forced = info({ isForce: 1 });
    update(forced, true);
    restarted.getState().dismiss("skip");
    expect(restarted.getState()).toMatchObject({ dismissed: false, info: forced });
    setUpdate(forced, true);
    render(<UpdateDialog />);
    expect(screen.queryByText("跳过此版本")).toBeNull();
    expect(screen.queryByText("暂不更新")).toBeNull();
  });

  it("自动检查尊重提醒类型，强制更新始终显示，网络异常保留当前结果", async () => {
    for (const updateType of ["2", "3"]) {
      setUpdate(info({ updateType }), true);
      expect(useUpdateStore.getState().dismissed).toBe(true);
    }
    const forced = info({ updateType: "3", isForce: 1 });
    useUpdateStore.setState({ deferredAt: Date.now() });
    setUpdate(forced, true);
    dismiss("later");
    expect(useUpdateStore.getState().dismissed).toBe(false);
    request.mockRejectedValueOnce(new Error("offline"));
    await expect(runCheck(setUpdate)).rejects.toThrow("offline");
    expect(useUpdateStore.getState().info).toEqual(forced);
  });

  it("Windows 仅有下载页时只显示浏览器入口，空链接不启动安装", async () => {
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Windows NT 10.0");
    request.mockResolvedValueOnce({ ...info(), downloadUrl: null, browserUrl: " https://example.com/download " });
    await runCheck(setUpdate);
    render(<UpdateDialog />);
    expect(screen.queryByText("立即更新")).toBeNull();
    fireEvent.click(screen.getByText("浏览器下载"));
    expect(runUpdateBrowser).toHaveBeenCalledWith("https://example.com/download");
    cleanup();

    request.mockResolvedValueOnce({ ...info(), downloadUrl: "  ", browserUrl: null });
    await runCheck(setUpdate);
    render(<UpdateDialog />);
    expect(screen.queryByText("立即更新")).toBeNull();
    expect(screen.queryByText("浏览器下载")).toBeNull();
    expect(screen.getByText(/未提供本平台的下载地址/)).toBeTruthy();
  });

  it("Windows 仅有安装包时可直接更新，浏览器也使用当前架构直链", async () => {
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Windows NT 10.0");
    request.mockResolvedValueOnce({ ...info(), browserUrl: null });
    await runCheck(setUpdate);
    render(<UpdateDialog />);
    expect(screen.getByText("立即更新")).toBeTruthy();
    fireEvent.click(screen.getByText("浏览器下载"));
    expect(runUpdateBrowser).toHaveBeenCalledWith("https://example.com/app.exe");
  });

  it("同版与旧版不升级，手动检查与启动检查重叠时总是展示一次", async () => {
    for (const versionCode of [311, 312]) {
      request.mockResolvedValueOnce(info({ versionCode }));
      expect(await runCheck(setUpdate)).toBeNull();
    }
    request.mockClear().mockResolvedValueOnce(info({ updateType: "2" }));
    await Promise.all([runCheck(setUpdate, true), runCheck(setUpdate)]);
    expect(request).toHaveBeenCalledTimes(1);
    expect(useUpdateStore.getState().dismissed).toBe(false);
    dismiss("installed");
    expect(useUpdateStore.getState().deferredAt).toBe(0);
  });
});
