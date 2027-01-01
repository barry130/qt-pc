// 音源账号后台保活（refreshAllSourceAccounts）：核心要守住的是
// 1) 轮换持久化：包侧下发了新 credential 时，新 cookie + 应答随行的
//    refresh_token（并入 extras）一并落库；
// 2) 未轮换跳过不写库、失效（ok:false）持久标记并保留账号，引导重登；
// 3) 并发重入去重：进行中再调用复用同一轮 Promise，不并发两轮校验；
// 4) 空账号表直接返回（无账号谈不上保活）。
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  store: new Map<string, string>(),
  sets: [] as { scope: "meta" | "play"; source?: string; cookie?: string }[],
  clears: [] as { scope: "meta" | "play"; source?: string }[],
  checks: [] as { source: string; cookie: string; extras?: Record<string, string> }[],
  /** 每源的下一次 authCheckUser 应答（未设 = 凭据仍有效但未轮换） */
  checkResults: new Map<
    string,
    { ok: boolean; credential: string | null; refreshToken?: string } | Error
  >(),
  /** 并发测试用的闸门：置上后 authCheckUser 挂起直到放行 */
  gate: null as Promise<void> | null,
  notifyPluginChange: null as (() => void) | null,
}));

vi.mock("@/services/ipc", () => ({
  clearPlayUrlCache: vi.fn(async () => 0),
  getSetting: vi.fn((key: string) => Promise.resolve(state.store.get(key) ?? null)),
  setSetting: (key: string, value: string) => {
    state.store.set(key, value);
    return Promise.resolve();
  },
  SOURCE_PLUGINS_CHANGED_EVENT: "source-plugins-changed",
}));

vi.mock("@/source-scripts", () => ({
  authCheckUser: (source: string, cookie: string, extras?: Record<string, string>) => {
    state.checks.push({ source, cookie, extras });
    const scripted = state.checkResults.get(source);
    if (scripted instanceof Error) return Promise.reject(scripted);
    const result = scripted ?? { ok: true, user: null, credential: null };
    return state.gate === null
      ? Promise.resolve(result)
      : state.gate.then(() => result);
  },
  authSetCredential: (scope: "meta" | "play", source: string, cookie: string) => {
    state.sets.push({ scope, source, cookie });
    return Promise.resolve();
  },
  authClearCredential: (scope: "meta" | "play", source?: string) => {
    state.clears.push({ scope, source });
    return Promise.resolve();
  },
}));

vi.mock("@/source-engine/client", () => ({
  onEnginePhaseChange: () => () => undefined,
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: async (event: string, handler: () => void) => {
    if (event === "source-plugins-changed") state.notifyPluginChange = handler;
    return () => undefined;
  },
}));

import {
  ensureSourceAuthInjected,
  markSourceAuthAccountExpired,
  mergeCredentialExtras,
  readSourceAuthAccounts,
  prepareSourceMetaAuth,
  refreshAllSourceAccounts,
  resetSourceAuthCaches,
  saveSourceAuthAccount,
  sourcePlayLoginActiveSync,
  sourceVipTierOf,
} from "@/lib/source-auth";
import { isSourceAuthExpiredError } from "@/lib/source-auth-error";
import { getSetting } from "@/services/ipc";
import { SOURCE_AUTH_ACCOUNTS_KEY } from "@/lib/storageKeys";

const USER = {
  id: "1",
  nickname: "测试用户",
  avatar: "",
  vip: false,
  vipLabel: "",
} as const;

function seedAccount(source: string, extras?: Record<string, string>): void {
  const raw = JSON.parse(state.store.get(SOURCE_AUTH_ACCOUNTS_KEY) ?? "{}");
  raw[source] = {
    cookie: `${source}-cookie`,
    user: USER,
    savedAt: "2026-10-24T00:00:00.000Z",
    ...(extras !== undefined ? { extras } : {}),
  };
  state.store.set(SOURCE_AUTH_ACCOUNTS_KEY, JSON.stringify(raw));
}

function storedAccounts(): Record<string, Record<string, unknown>> {
  return JSON.parse(state.store.get(SOURCE_AUTH_ACCOUNTS_KEY) ?? "{}");
}

beforeEach(() => {
  state.store.clear();
  state.sets.length = 0;
  state.clears.length = 0;
  state.checks.length = 0;
  state.checkResults.clear();
  state.gate = null;
  resetSourceAuthCaches();
});

describe("refreshAllSourceAccounts", () => {
  it("冷启动时迟到的读取不能用旧快照覆盖新登录", async () => {
    seedAccount("bili");
    const snapshot = state.store.get(SOURCE_AUTH_ACCOUNTS_KEY)!;
    let finish!: (value: string) => void;
    vi.mocked(getSetting).mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    const pendingRead = readSourceAuthAccounts();
    await saveSourceAuthAccount("bili", "new-session", USER);
    const current = await readSourceAuthAccounts();
    finish(snapshot);
    expect(await pendingRead).toBe(current);
    await refreshAllSourceAccounts();
    expect(state.checks).toMatchObject([{ source: "bili", cookie: "new-session" }]);
  });

  it("①轮换持久化：新 cookie + 应答 refresh_token 并入 extras 落库", async () => {
    seedAccount("bili", { refresh_token: "rt-old" });
    state.checkResults.set("bili", { ok: true, credential: "bili-cookie-new", refreshToken: "rt-new" });

    await expect(refreshAllSourceAccounts("测试轮换")).resolves.toEqual({
      checked: 1,
      rotated: 1,
    });
    expect(state.checks).toEqual([
      { source: "bili", cookie: "bili-cookie", extras: { refresh_token: "rt-old" } },
    ]);
    const bili = storedAccounts().bili;
    expect(bili.cookie).toBe("bili-cookie-new");
    expect(bili.extras).toEqual({ refresh_token: "rt-new" });
    // 用户信息原样保留，savedAt 刷新为轮换时间
    expect(bili.user).toEqual(USER);
    expect(bili.savedAt).not.toBe("2026-10-24T00:00:00.000Z");
  });

  it("①b 旧 extras 的其他键在轮换时保留，refresh_token 覆盖", async () => {
    seedAccount("bili", { device_id: "dev-1", refresh_token: "rt-old" });
    state.checkResults.set("bili", { ok: true, credential: "bili-cookie-new", refreshToken: "rt-new" });

    await refreshAllSourceAccounts();
    expect(storedAccounts().bili.extras).toEqual({ device_id: "dev-1", refresh_token: "rt-new" });
  });

  it("②未轮换（credential 为空）跳过不写库", async () => {
    seedAccount("bili", { refresh_token: "rt-old" });

    await expect(refreshAllSourceAccounts()).resolves.toEqual({ checked: 1, rotated: 0 });
    expect(state.checks).toEqual([
      { source: "bili", cookie: "bili-cookie", extras: { refresh_token: "rt-old" } },
    ]);
    // 账号记录原样未动（savedAt 还是种下的旧值）
    expect(storedAccounts()).toEqual({
      bili: {
        cookie: "bili-cookie",
        user: USER,
        savedAt: "2026-10-24T00:00:00.000Z",
        extras: { refresh_token: "rt-old" },
      },
    });
    expect(state.sets).toEqual([]);
  });

  it("③失效持久标记并停用凭据，保留账号信息", async () => {
    seedAccount("bili");
    seedAccount("wyy");
    state.checkResults.set("bili", { ok: false, credential: null });

    await expect(refreshAllSourceAccounts()).resolves.toEqual({ checked: 2, rotated: 0 });
    expect(storedAccounts().bili.cookie).toBe("bili-cookie");
    expect(storedAccounts().wyy.cookie).toBe("wyy-cookie");
    expect(storedAccounts().bili.expired).toBe(true);
    expect(storedAccounts().wyy.expired).toBeUndefined();
    await ensureSourceAuthInjected();
    expect(state.clears).toContainEqual({ scope: "meta", source: "bili" });
    expect(state.clears).toContainEqual({ scope: "play", source: "bili" });
    resetSourceAuthCaches();
    expect((await readSourceAuthAccounts()).bili.expired).toBe(true);
    expect(sourcePlayLoginActiveSync("bili")).toBe(false);
    expect(sourceVipTierOf("bili")).toBeNull();
    expect(sourceVipTierOf("wyy")).toBe("none");
    await expect(prepareSourceMetaAuth("bili")).rejects.toThrow("ACCOUNT_AUTH_EXPIRED");
  });

  it("④并发重入去重：进行中再调用复用同一轮 Promise", async () => {
    seedAccount("bili");
    seedAccount("wyy");
    let release!: () => void;
    state.gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    state.checkResults.set("bili", { ok: true, credential: "bili-new", refreshToken: "rt-b" });
    state.checkResults.set("wyy", { ok: true, credential: "wyy-new", refreshToken: "rt-w" });

    const p1 = refreshAllSourceAccounts("并发1");
    const p2 = refreshAllSourceAccounts("并发2");
    // 模块锁：第二次调用拿到的就是进行中的同一个 Promise
    expect(p2).toBe(p1);
    release();
    await expect(p1).resolves.toEqual({ checked: 2, rotated: 2 });
    // 一轮只查一次/源，不是两轮四查
    expect(state.checks).toHaveLength(2);
    // 锁释放后可再次触发新一轮
    await expect(refreshAllSourceAccounts("并发3")).resolves.toEqual({ checked: 2, rotated: 2 });
    expect(state.checks).toHaveLength(4);
  });

  it("⑤空账号表直接返回", async () => {
    await expect(refreshAllSourceAccounts("空表")).resolves.toEqual({
      checked: 0,
      rotated: 0,
    });
    expect(state.checks).toEqual([]);
  });

  it.each([true, false])("插件更新后丢弃原实例迟到的保活结果（ok=%s）", async (ok) => {
    seedAccount("qq");
    let release!: () => void;
    state.gate = new Promise<void>((resolve) => { release = resolve; });
    state.checkResults.set("qq", { ok, credential: ok ? "late-cookie" : null });
    const checking = refreshAllSourceAccounts();
    await vi.waitFor(() => expect(state.checks).toHaveLength(1));
    expect(state.notifyPluginChange).not.toBeNull();
    state.notifyPluginChange?.();
    release();
    await expect(checking).resolves.toEqual({ checked: 1, rotated: 0 });
    expect(storedAccounts().qq.cookie).toBe("qq-cookie");
    expect(storedAccounts().qq.expired).toBeUndefined();
  });

  it("旧校验迟到时不能使新登录过期", async () => {
    seedAccount("qq");
    let release!: () => void;
    state.gate = new Promise<void>((resolve) => { release = resolve; });
    state.checkResults.set("qq", { ok: false, credential: null });
    const checking = refreshAllSourceAccounts();
    await vi.waitFor(() => expect(state.checks).toHaveLength(1));
    await saveSourceAuthAccount("qq", "new-login", USER);
    release();
    await checking;
    expect(storedAccounts().qq.cookie).toBe("new-login");
    expect(storedAccounts().qq.expired).toBeUndefined();
  });

  it("网络异常保留账号并继续检查下一平台", async () => {
    seedAccount("bd");
    seedAccount("wyy");
    state.checkResults.set("bd", new Error("音源连接失败，请检查网络或代理设置"));
    state.checkResults.set("wyy", { ok: true, credential: "rotated" });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      await expect(refreshAllSourceAccounts()).resolves.toEqual({ checked: 2, rotated: 1 });
      expect(storedAccounts().bd.expired).toBeUndefined();
      expect(storedAccounts().wyy.cookie).toBe("rotated");
    } finally {
      warn.mockRestore();
    }
  });

  it("保活等待期间切换的账号跳过旧凭据", async () => {
    seedAccount("bd");
    seedAccount("qq");
    let release!: () => void;
    state.gate = new Promise<void>((resolve) => { release = resolve; });
    const checking = refreshAllSourceAccounts();
    await vi.waitFor(() => expect(state.checks).toHaveLength(1));
    await saveSourceAuthAccount("qq", "new-login", USER);
    release();
    await expect(checking).resolves.toEqual({ checked: 1, rotated: 0 });
    expect(state.checks.map((check) => check.source)).toEqual(["bd"]);
  });

  it("已失效账号跳过后台轮换，重新登录后清除标记", async () => {
    seedAccount("qq");
    const account = (await readSourceAuthAccounts()).qq;
    await markSourceAuthAccountExpired("qq", account);
    state.checkResults.set("qq", { ok: true, credential: "stale" });
    await expect(refreshAllSourceAccounts()).resolves.toEqual({ checked: 0, rotated: 0 });
    expect(state.checks).toHaveLength(0);
    expect(storedAccounts().qq.expired).toBe(true);
    await saveSourceAuthAccount("qq", "new-login", USER);
    expect(storedAccounts().qq.expired).toBeUndefined();
    await expect(markSourceAuthAccountExpired("qq", account)).resolves.toBe(false);
  });

  it("同步确认失效后，进行中的旧凭据轮换不能恢复已撤销状态", async () => {
    seedAccount("qq");
    const account = (await readSourceAuthAccounts()).qq;
    let release!: () => void;
    state.gate = new Promise<void>((resolve) => { release = resolve; });
    state.checkResults.set("qq", { ok: true, credential: "late-cookie" });
    const checking = refreshAllSourceAccounts();
    await vi.waitFor(() => expect(state.checks).toHaveLength(1));
    await markSourceAuthAccountExpired("qq", account);
    release();
    await expect(checking).resolves.toEqual({ checked: 1, rotated: 0 });
    expect(storedAccounts().qq.expired).toBe(true);
    expect(storedAccounts().qq.cookie).toBe("qq-cookie");
    await ensureSourceAuthInjected();
  });
});

describe("明确登录失效的错误分类", () => {
  it.each([
    "ACCOUNT_AUTH_EXPIRED: 请重新登录",
    "qq 账户歌单同步失败：平台应答 code=4000（登录态可能已失效，请重新登录）",
    "登录态已失效",
  ])("识别明确的失效反馈：%s", (message) => {
    expect(isSourceAuthExpiredError("qq", new Error(message))).toBe(true);
  });

  it.each([
    "请求超时",
    "HTTP 503",
    "HTTP 403",
    "未登录",
    "ACCOUNT_AUTH_CHANGED",
    "qq 账户歌单同步失败：平台应答 code=500003（登录态可能已失效，请重新登录）",
    "当前数据包不支持账户歌单同步",
  ])("不误判网络、权限与能力错误：%s", (message) => {
    expect(isSourceAuthExpiredError("qq", new Error(message))).toBe(false);
  });
});

describe("mergeCredentialExtras", () => {
  it("旧键保留、refresh_token 覆盖、全空归 undefined", () => {
    expect(mergeCredentialExtras(undefined, "rt")).toEqual({ refresh_token: "rt" });
    expect(mergeCredentialExtras({ device_id: "d", refresh_token: "old" }, "new")).toEqual({
      device_id: "d",
      refresh_token: "new",
    });
    expect(mergeCredentialExtras({ device_id: "d" }, undefined)).toEqual({ device_id: "d" });
    expect(mergeCredentialExtras(undefined, undefined)).toBeUndefined();
    expect(mergeCredentialExtras({ refresh_token: "" }, undefined)).toBeUndefined();
  });
});
