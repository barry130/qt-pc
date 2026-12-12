import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  settings: new Map<string, string>(),
  account: { cookie: "test-session", user: { id: "123", nickname: "波点测试" }, expired: false, savedAt: "session-1" },
  logged: true,
  enabled: true,
  supported: true,
  permitted: true,
  policy: 0,
  auth: 0,
  calls: 0,
  fail: false,
  prepareFail: false,
  prepareGate: null as Promise<void> | null,
  gate: null as Promise<void> | null,
}));

vi.mock("@/services/ipc", () => ({ getSetting: async (key: string) => state.settings.get(key) ?? null,
  setSetting: async (key: string, value: string) => { state.settings.set(key, value); } }));
vi.mock("@/source-scripts", () => ({ authDailyCheckIn: async () => {
  state.calls++;
  if (state.gate) await state.gate;
  if (state.fail) throw Error("network");
  return { status: "unavailable", message: "今日已检查，暂无权益" };
} }));
vi.mock("@/lib/source-policy", () => ({ waitSourcePolicy: async () => undefined, sourceEnabled: () => state.enabled, sourcePolicyRevision: () => state.policy }));
vi.mock("@/lib/source-auth", () => ({
  readSourceAuthAccounts: async () => state.logged ? { bodian: state.account } : {},
  readSourceAuthTogglesFor: async () => ({ useMeta: state.permitted }),
  sourceMetaAuthRevision: () => state.auth,
  prepareSourceMetaAuth: async () => { if (state.prepareGate) await state.prepareGate; if (state.prepareFail) throw Error("engine not ready"); },
  sourceMetaAuthSnapshotIsCurrent: (snapshot: { authRevision: number }) => state.logged && state.permitted && snapshot.authRevision === state.auth,
}));
vi.mock("@/stores/sourceRegistry", () => ({ useSourceRegistryStore: { getState: () => ({ catalog: [{ id: "bodian", auth: { dailyCheckIn: state.supported } }] }) } }));

let service: typeof import("@/lib/source-checkin");
beforeEach(async () => {
  vi.resetModules();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-08T02:00:00Z"));
  state.settings.clear();
  state.logged = state.enabled = state.supported = state.permitted = true;
  state.account.expired = false;
  state.account.user.id = "123";
  state.policy = state.auth = state.calls = 0;
  state.fail = false;
  state.prepareFail = false;
  state.prepareGate = null;
  state.gate = null;
  service = await import("@/lib/source-checkin");
});
afterEach(() => vi.useRealTimers());

describe("平台每日自动签到", () => {
  it("每天按中国时区检查一次，翌日会再次执行，持久记录不含凭据", async () => {
    await service.runAutoSourceCheckIns();
    await service.runAutoSourceCheckIns();
    expect(state.calls).toBe(1);
    expect(service.sourceCheckInState("bodian", "123").status).toBe("unavailable");
    expect([...state.settings.values()].join("")).not.toContain("test-session");
    vi.setSystemTime(new Date("2026-12-08T16:00:01Z"));
    expect(service.sourceCheckInDay()).toBe("2026-12-09");
    await service.runAutoSourceCheckIns();
    expect(state.calls).toBe(2);
  });

  it("重启后复用当天记录，另一个账号不会继承成功状态", async () => {
    await service.runAutoSourceCheckIns();
    vi.resetModules();
    service = await import("@/lib/source-checkin");
    await service.runAutoSourceCheckIns();
    expect(state.calls).toBe(1);
    expect(service.sourceCheckInState("bodian", "456").status).toBe("idle");
  });

  it("并发触发复用请求；失败不记完成并以半小时退避重试", async () => {
    state.fail = true;
    await Promise.all([service.runSourceCheckIn("bodian"), service.runSourceCheckIn("bodian")]);
    expect(state.calls).toBe(1);
    expect(service.sourceCheckInState("bodian", "123").status).toBe("failed");
    await service.runSourceCheckIn("bodian");
    expect(state.calls).toBe(1);
    vi.setSystemTime(Date.now() + 30 * 60 * 1000);
    state.fail = false;
    await service.runSourceCheckIn("bodian");
    expect(state.calls).toBe(2);
  });

  it("换号后的触发不会复用尚未结束的旧账号请求", async () => {
    let release!: () => void;
    state.gate = new Promise<void>((resolve) => { release = resolve; });
    const previous = service.runSourceCheckIn("bodian");
    for (let i = 0; i < 30; i++) await Promise.resolve();
    expect(state.calls).toBe(1);
    state.auth++;
    state.account.user.id = "456";
    state.gate = null;
    await service.runSourceCheckIn("bodian");
    expect(state.calls).toBe(2);
    expect(service.sourceCheckInState("bodian", "456").status).toBe("unavailable");
    release();
    await previous;
    expect(service.sourceCheckInState("bodian", "456").status).toBe("unavailable");
  });

  it("自动开关关闭时不运行，允许用户手动重试", async () => {
    await service.setSourceAutoCheckIn("bodian", false);
    await service.runAutoSourceCheckIns();
    expect(state.calls).toBe(0);
    await service.runSourceCheckIn("bodian", true);
    expect(state.calls).toBe(1);
    expect(service.sourceCheckInState("bodian", "123").enabled).toBe(false);
  });

  it("引擎授权失败也遵守退避，手动重试可以绕过等待", async () => {
    state.prepareFail = true;
    await service.runAutoSourceCheckIns();
    expect(service.sourceCheckInState("bodian", "123").status).toBe("failed");
    state.prepareFail = false;
    await service.runAutoSourceCheckIns();
    expect(state.calls).toBe(0);
    await service.runSourceCheckIn("bodian", true);
    expect(state.calls).toBe(1);
  });

  it.each(["logout", "replace", "policy", "toggle"])("授权等待期间 %s 不会以旧凭据发出签到", async (change) => {
    let release!: () => void;
    state.prepareGate = new Promise<void>((resolve) => { release = resolve; });
    const task = service.runSourceCheckIn("bodian");
    for (let index = 0; index < 30; index++) await Promise.resolve();
    if (change === "logout") state.logged = false;
    if (change === "replace") state.auth++;
    if (change === "policy") state.policy++;
    if (change === "toggle") await service.setSourceAutoCheckIn("bodian", false);
    release();
    await task;
    expect(state.calls).toBe(0);
    expect(service.sourceCheckInState("bodian", "123").status).toBe("idle");
  });

  it.each(["logged", "enabled", "supported", "permitted"] as const)("%s 关闭后不发送签到请求", async (field) => {
    state[field] = false;
    await service.runAutoSourceCheckIns();
    expect(state.calls).toBe(0);
  });

  it.each(["logout", "replace", "policy", "toggle"])("请求期间 %s 后，旧结果不能写入", async (change) => {
    let release!: () => void;
    state.gate = new Promise<void>((resolve) => { release = resolve; });
    const task = service.runSourceCheckIn("bodian");
    for (let index = 0; index < 30; index++) await Promise.resolve();
    expect(state.calls).toBe(1);
    if (change === "logout") state.logged = false;
    if (change === "replace") state.auth++;
    if (change === "policy") state.policy++;
    if (change === "toggle") await service.setSourceAutoCheckIn("bodian", false);
    release();
    await task;
    expect(service.sourceCheckInState("bodian", "123").status).toBe("idle");
  });
});
