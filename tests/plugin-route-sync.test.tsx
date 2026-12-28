// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { PluginRouteSync } from "@/components/settings/sections/PluginRouteSync";
import { engineInvoke } from "@/source-engine/client";
import { syncPluginRoutes } from "@/source-scripts/source-update";

const auth = vi.hoisted(() => ({ user: "42" }));
vi.mock("@/stores/auth", () => ({
  profileUid: () => auth.user,
  useAuthStore: { getState: () => ({ session: {}, profile: {}, loading: false }) },
}));
vi.mock("@/services/ipc", () => ({ likeSessionEpoch: async () => 7 }));
vi.mock("@/source-engine/client", () => ({ engineInvoke: vi.fn() }));
vi.mock("@/source-scripts/source-update", () => ({ syncPluginRoutes: vi.fn() }));

const sync = vi.mocked(syncPluginRoutes);
const engine = vi.mocked(engineInvoke);
const prefs = { order: ["official:wyy"], fallback: [] };
const context = { platform: "wyy", revision: 11, uid: "42", sessionEpoch: 7 };
const draft = { order: ["user:home", "official:wyy"] };
const onRead = vi.fn();

beforeEach(() => {
  vi.resetAllMocks();
  auth.user = "42";
  sync.mockResolvedValue({ schema: 1, revision: 3, routes: { wyy: prefs, qq: {} } });
  engine.mockResolvedValue({ routes: { wyy: prefs } });
  render(<PluginRouteSync name="网易云" platform="wyy" revision={11}
    draft={draft} onRead={onRead} busy={false} onBusy={() => {}} />);
});

it("上传需确认且只提交该平台的公开字段和读取时的版本", async () => {
  fireEvent.click(screen.getByText("上传设置"));
  await screen.findByText(/用当前草稿覆盖/);
  expect(sync).toHaveBeenCalledExactlyOnceWith(context);
  expect(engine).toHaveBeenCalledExactlyOnceWith("publicRoutes", { routes: { wyy: draft } });
  sync.mockResolvedValueOnce({ schema: 1, revision: 4, routes: { wyy: prefs } });
  fireEvent.click(screen.getAllByRole("button", { name: "上传设置" }).at(-1)!);
  await screen.findByText("已上传此平台的设置");
  expect(sync).toHaveBeenLastCalledWith(context, { revision: 3, route: prefs });
  expect(onRead).not.toHaveBeenCalled();
});

it("云端合并后只修改草稿，其他设备的新版本会阻止直接覆盖", async () => {
  const next = { ...draft, fallback: [] };
  engine.mockResolvedValueOnce({ routes: { wyy: next } }).mockResolvedValueOnce({ ok: true });
  fireEvent.click(screen.getByText("从云端读取"));
  await waitFor(() => expect(onRead).toHaveBeenCalledExactlyOnceWith(next));
  expect(engine).toHaveBeenNthCalledWith(1, "mergePublicRoutes", { routes: { wyy: draft }, incoming: { wyy: prefs } });
  expect(sync).toHaveBeenCalledTimes(1);
  sync.mockResolvedValueOnce({ schema: 1, revision: 4, routes: { wyy: prefs } });
  fireEvent.click(screen.getByText("上传设置"));
  await screen.findByText(/云端设置已更新/);
  expect(sync).toHaveBeenCalledTimes(2);
  expect(sync).toHaveBeenLastCalledWith(context);
});

it("换号后旧账号的设置不会进入草稿", async () => {
  sync.mockImplementationOnce(async () => {
    auth.user = "43";
    return { schema: 1, revision: 3, routes: { wyy: prefs } };
  });
  fireEvent.click(screen.getByText("从云端读取"));
  await screen.findByText(/请先登录轻听账号/);
  expect(engine).not.toHaveBeenCalled();
  expect(onRead).not.toHaveBeenCalled();
});

it("未登录时不发云端请求", async () => {
  auth.user = "";
  fireEvent.click(screen.getByText("从云端读取"));
  await screen.findByText(/请先登录轻听账号/);
  expect(sync).not.toHaveBeenCalled();
});
