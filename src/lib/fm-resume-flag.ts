import type { DailyTaste } from "@/lib/recommend-types";
import type { PlaybackState } from "@/types";

/**
 * FM 重启续播标记：跨模块共享的纯 localStorage 读写，不引任何 store，
 * 保证启动钩子可以静态引用而不拖进 radio 状态机（后者在模块加载期就注册
 * 音源账号推荐的环境监听，测试里 mock 的 ipc 常因此缺导出而炸）。
 *
 * FM 会话成功接管队列时置位；停止/让位/新一轮开始前清除。进程在 FM 中
 * 被杀时它仍存活——下次启动仅在用户开启启动自动播放时重新开始 FM，取全新
 * 批次继续播放；默认关闭时归还进入 FM 前的普通队列并保持暂停。
 */
export const RESUME_ON_RESTART_KEY = "quietmusic.fm.resumeOnRestart";
/**
 * 进 FM 前的原播放列表（RadioStash 的 JSON 快照）。FM 期间引擎持久化的是 FM 队列，
 * 重启后 restoreLastSession 恢复出来的也是它；续播时必须用这里记下的原列表当 stash，
 * 否则退出 FM 会把上一轮的 FM 队列当成「原列表」还回去。
 */
export const RESUME_STASH_KEY = "quietmusic.fm.resumeStash";
const LIVE_SESSION_KEY = `${RESUME_ON_RESTART_KEY}.live`;

export interface LiveFmSession {
  usedKeys: string[];
  queueRevision: number | null;
  taste: DailyTaste;
  exhausted: boolean;
  restorePlayMode: PlaybackState["playMode"] | null;
  account: {
    sourceId: string;
    accountId: string;
    accountSession: string;
    packVersion: string;
    cursor?: string;
    receivedCount: number;
  } | null;
}

export function writeLiveFmSession(session: LiveFmSession | null): void {
  try {
    if (session) window.sessionStorage.setItem(LIVE_SESSION_KEY, JSON.stringify(session));
    else window.sessionStorage.removeItem(LIVE_SESSION_KEY);
  } catch {
    try { window.sessionStorage.removeItem(LIVE_SESSION_KEY); } catch { /* Storage unavailable. */ }
  }
}

export function readLiveFmSession(): LiveFmSession | null {
  try {
    const saved: LiveFmSession | null = JSON.parse(window.sessionStorage.getItem(LIVE_SESSION_KEY) ?? "null");
    if (!saved || !Array.isArray(saved.usedKeys) || !saved.usedKeys.every(key => typeof key === "string")
      || (saved.queueRevision !== null && (!Number.isSafeInteger(saved.queueRevision) || saved.queueRevision < 1))
      || !["heart", "familiar", "explore"].includes(saved.taste) || typeof saved.exhausted !== "boolean"
      || (saved.restorePlayMode !== null && !["random", "listLoop", "oneLoop"].includes(saved.restorePlayMode))) return null;
    const account = saved.account;
    if (account !== null && (!account || saved.queueRevision === null
      || !Number.isSafeInteger(account.receivedCount) || account.receivedCount < 0
      || (account.cursor !== undefined && typeof account.cursor !== "string")
      || ![account.sourceId, account.accountId, account.accountSession, account.packVersion].every(value => typeof value === "string"))) return null;
    return saved;
  } catch {
    return null;
  }
}

export function readResumeFlag(): boolean {
  try {
    return window.localStorage.getItem(RESUME_ON_RESTART_KEY) === "1";
  } catch {
    // 读不出来（隐私模式 / 已被清掉）就当没有：只是少一次自动续播，不是错误
    return false;
  }
}

export function writeResumeFlag(on: boolean): void {
  if (!on) writeLiveFmSession(null);
  try {
    if (on) window.localStorage.setItem(RESUME_ON_RESTART_KEY, "1");
    else {
      window.localStorage.removeItem(RESUME_ON_RESTART_KEY);
      window.localStorage.removeItem(RESUME_STASH_KEY);
    }
  } catch {
    // 写不进去也无碍：最多是下次启动不自动续播，不影响 FM 本身
  }
}

/** FM 接管队列时记下进入前的原列表；null 表示进 FM 前队列是空的。 */
export function writeResumeStash(stash: unknown): void {
  try {
    window.localStorage.setItem(RESUME_STASH_KEY, JSON.stringify({ v: 1, stash: stash ?? null }));
  } catch {
    // 超配额等写入失败：删掉旧快照。续播后退出 FM 不还原，总好过还原成上一轮的 FM 队列
    try {
      window.localStorage.removeItem(RESUME_STASH_KEY);
    } catch {
      // 同上，忽略
    }
  }
}

export function readResumeStash(): unknown {
  try {
    const parsed = JSON.parse(window.localStorage.getItem(RESUME_STASH_KEY) ?? "null");
    return parsed?.v === 1 ? parsed.stash ?? null : null;
  } catch {
    return null;
  }
}

/** 冷启动用：一次性消费续播标记；界面重载只读，不消费。 */
export function consumeResumeOnRestart(): { stash: unknown } | null {
  if (!readResumeFlag()) return null;
  const stash = readResumeStash();
  writeResumeFlag(false);
  return { stash };
}
