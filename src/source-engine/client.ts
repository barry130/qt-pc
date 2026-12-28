/** RPC over the isolated source-engine window. Status describes the active plugin generation. */
import type { PlayPurpose, PreferredLine } from "@/source-scripts/source-update";
import { emitTo, listen } from "@tauri-apps/api/event";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import { stripErrorUrls } from "@/lib/utils";
import { log } from "@/lib/logger";
import { SOURCE_ENGINE_WINDOW_LABEL } from "@/lib/window-labels";
import { SOURCE_PLUGINS_CHANGED_EVENT } from "@/services/ipc";
import type { Quality } from "@/types";
import type { MusicInfo, Source } from "@/source-scripts/qt-contract/contract";

/** 引擎页生命周期：booting=启动中 ready=可用 error=失败 */
export type EnginePhase = "booting" | "ready" | "error";

interface EngineReply {
  url?: string;
  /** 本次取链命中的音源线路（bundle 的 getPlayUrl 应答里的 line） */
  line?: unknown;
  /** 宿主取这个地址的字节时要带的 Referer（包按源声明；空串/缺失 = 不发） */
  referer?: string;
  /** Range 预检实测的文件总字节数（null/缺失 = 这次没读到总长，按未知处理） */
  size?: number | null;
  /** 按实测码率重标后的档位（包侧 snapQualityToMeasured；空串/缺失 = 未重标） */
  actualQuality?: string;
  resolvedQuality?: string;
  /** 官方前置线路的尝试结论（诊断用；空串 = 官方命中或未参与） */
  officialNote?: string;
  phase?: EnginePhase;
  revision?: number;
  detail?: string | null;
  plugins?: unknown;
  result?: string | null;
  error?: string | null;
}

export interface EnginePluginSnapshot {
  id: string;
  platform: string;
  code: number;
  revision: number;
}

export interface ResolveOptions {
  purpose?: PlayPurpose;
  preferred?: PreferredLine;
  refresh?: boolean;
  ceiling?: string;
}

let plugins: EnginePluginSnapshot[] = [];
let revision = 0;
function readStatus(answer: EngineReply): void {
  revision = Number.isSafeInteger(answer.revision) ? answer.revision! : 0;
  engineDetail = answer.detail ?? null;
  plugins = Array.isArray(answer.plugins) ? answer.plugins.flatMap((item: unknown) => {
    if (!item || typeof item !== "object") return [];
    const { id, platform, code } = item as Partial<EnginePluginSnapshot>;
    if (!id || typeof id !== "string" || !platform || typeof platform !== "string" ||
      typeof code !== "number" || !Number.isSafeInteger(code) || code < 1) return [];
    return [{ id, platform, code, revision }];
  }) : [];
}

export async function queryEnginePlugin(platform: string): Promise<EnginePluginSnapshot | null> {
  await ensureBound();
  const queriedPhase = await queryPhaseOnce();
  if (queriedPhase) setPhase(queriedPhase);
  return queriedPhase === "ready" ? plugins.find(item => item.platform === platform) ?? null : null;
}

export interface PlayUrlLine {
  id: string;
  name: string;
  kind: string;
  platform?: string;
  lineId?: string;
  /** 仅跨源兜底命中时有值：目标平台上实际命中的那首歌（旧引擎页/缓存命中为 null） */
  targetSong: MusicInfo | null;
}

/** 取链结果：地址 + 命中线路（line null = 未知，不是失败）+ 失败死因（trace） */
export interface EngineResolved {
  url: string;
  line: PlayUrlLine | null;
  resolvedQuality?: string;
  /**
   * 取链失败时 bundle 抛出的逐线路 trace（`kg@320 kg-yuxi=超时未返回; …;
   * cross:kw=预算耗尽未跑`）；成功或引擎页较旧时为空串。
   * 用途：管理端面板显示「上次取链死因」+ 控制台告警——以前这条文本被吞掉，
   * 「酷狗失败却不换源」只能靠猜。
   */
  error: string;
  /**
   * 本次失败是**环境问题**（引擎未就绪 / 应答超时）而非「音源没这首」。
   *
   * 2026-10-03 弱网修复：弱网时 trace 里全是「超时未返回」，与「音源线路
   * 确实答不出地址」在 url 上都表现为空串。上面这个区分让调用方能把
   * 「等网络」与「换下一首」分开，不再把弱网当成歌坏从而打满熔断。
   */
  stalled: boolean;
  /**
   * 宿主拿着这个地址去 CDN 取字节时要带的 Referer；空串 = 不发。
   *
   * 由音源插件按源声明（qt-sources 的 SOURCE_REFERERS），不是宿主按域名猜出来的：
   * B 站实测部分 CDN 节点（cn-sh-cc-01-*.bilivideo.com）无 Referer 直接
   * 403 text/html，而播放（range_reader）与下载（download.rs）此前都不发
   * 这个头。包声明、宿主照做——新增源不必再改宿主。
   */
  referer: string;
  /**
   * Range 预检实测到的文件总字节数；null = 这次没读到总长（上游没回
   * Content-Range，或引擎页比宿主旧没有这个字段），一律按「未知」处理。
   *
   * 用途：下载前就知道这首到底多大，以及给 actualQuality 当依据。
   */
  size: number | null;
  /**
   * 按实测码率重标之后的档位（包侧 snapQualityToMeasured：**只降不升**）。
   *
   * 空串 = 未重标（请求档就是实测档，或这次没测出体积）。
   * 用途：下载命名与下载质量字段不再写请求档——请求 flac 拿到 320k 时，
   * 以前会把文件名写成 `.flac`，是虚标。
   */
  actualQuality: string;
  /**
   * 官方前置线路的尝试结论（诊断用；空串 = 官方命中或未参与，或引擎页较旧）。
   *
   * 官方失败会静默落回第三方链，UI 只看得到命中的线路名——把「为什么没走
   * 官方」（无 purl/需 VIP/播放面无凭据）随应答带出（2026-10-25 用户排查 QQ
   * 官方线路未生效时没法自查）。
   */
  officialNote: string;
}

/** Includes plugin loading and a 9.5s route budget. Below the native bridge's 14s deadline. */
const RESOLVE_TIMEOUT_MS = 11_500;
/**
 * 数据接口 RPC 超时：搜索/聚合类要打多平台 HTTP（单请求上限 15s），
 * 比取链宽松；超时按"引擎叫不动"处理（同样没有内置实现可回退）。
 */
export const INVOKE_TIMEOUT_MS = 20_000;
/** 状态查询单次超时 / 重试上限（引擎启动毫秒级，上限只为防呆） */
const STATUS_QUERY_TIMEOUT_MS = 2_500;
const STATUS_QUERY_MAX_FAILURES = 2;
/**
 * booting 轮询总时长上限。引擎页活着但卡死在 boot（某个 bundle init 的
 * await 永不落定）时，refreshPhase 会无限轮询，engineResolve/engineInvoke
 * 里的 `await ensureBound()` 永不返回 —— 点歌、搜索全部静默挂死且没有任何
 * 报错路径（Rust 桥 12s 兜底只覆盖取链应答路径，UI 直调的数据接口没有）。
 * 到上限置 error（挂后台重探），调用方立刻拿到明确的失败。
 */
const BOOTING_POLL_MAX_MS = 10_000;
const BOOTING_POLL_INTERVAL_MS = 400;

/**
 * 引擎置 error 后的后台重探间隔（指数退避，封顶 ERROR_REPROBE_MAX_MS）。
 *
 * 为什么需要它：`phase` 一旦变成 "error" 就是**终态** —— `ensureBound()` 只在
 * `phase === null` 时才重新查询，于是 `engineResolve` / `engineInvoke` 会一直
 * 短路返回空值，第三方源在本次会话里永久失效（唯一的复位是安装/回滚音源插件触发的
 * source-applied 事件）。
 *
 * 而引擎页是会被**临时冻住**的：音源脚本 init 走同步执行且没有超时
 * （bridge.ts 的 spec.run），脚本里一个同步忙循环就能让引擎页几十秒不响应；
 * 两次 status 查询超时（2×2.5s）之后 phase 就锁死在 error —— 脚本恢复正常了，
 * 音源也回不来了。2026091905 事故正是这个形状（脚本自校验退化成同步忙循环）。
 *
 * 所以置 error 时挂一个后台重探：**不占用户关键路径**（resolve/invoke 不会因此
 * 变慢，仍然走既有短路逻辑立刻回退），探到 ready 就自动恢复。退避是为了引擎
 * 确实不存在时（未装音源插件 / 窗口未创建）不做无意义的高频查询。
 */
const ERROR_REPROBE_BASE_MS = 15_000;
const ERROR_REPROBE_MAX_MS = 120_000;
let reprobeTimer: number | null = null;
let reprobeDelay = ERROR_REPROBE_BASE_MS;

/** 停掉后台重探并复位退避（引擎已恢复，或即将由 source-applied 重新查询） */
function cancelReprobe(): void {
  if (reprobeTimer !== null) {
    window.clearTimeout(reprobeTimer);
    reprobeTimer = null;
  }
  reprobeDelay = ERROR_REPROBE_BASE_MS;
}

/** 置 error 后安排一次后台重探；重复调用是安全的（已有计时器就直接返回） */
function scheduleReprobe(): void {
  if (reprobeTimer !== null) return;
  reprobeTimer = window.setTimeout(() => {
    reprobeTimer = null;
    // 期间可能已被 source-applied 复位成 null 或查询成 ready，那就不必再探
    if (phase !== "error") {
      reprobeDelay = ERROR_REPROBE_BASE_MS;
      return;
    }
    void refreshPhase().then(() => {
      if (phase === "error") {
        reprobeDelay = Math.min(reprobeDelay * 2, ERROR_REPROBE_MAX_MS);
        scheduleReprobe();
      } else {
        reprobeDelay = ERROR_REPROBE_BASE_MS;
      }
    });
  }, reprobeDelay);
}

let bound = false;
let binding: Promise<void> | null = null;
/** null = 尚未查询过（绑定后/resets 后由 refreshPhase 填充） */
let phase: EnginePhase | null = null;

/** 引擎相位变化订阅（组件/Store 用，返回取消函数）。引擎 error 后经后台重探
 *  自愈回 ready 不广播 source-plugins-changed——注册表 Store 等依赖方借此补取。 */
type PhaseListener = (phase: EnginePhase | null) => void;
const phaseListeners = new Set<PhaseListener>();

export function onEnginePhaseChange(fn: PhaseListener): () => void {
  phaseListeners.add(fn);
  return () => phaseListeners.delete(fn);
}

/** 相位唯一写入口：变化时通知订阅方（订阅方异常不拖垮引擎层） */
function setPhase(next: EnginePhase | null): void {
  if (phase === next) return;
  phase = next;
  for (const fn of phaseListeners) {
    try {
      fn(next);
    } catch {
      // ignore
    }
  }
}

let engineDetail: string | null = null;

let seq = 0;
// RPC 应答 2026-11-14 起是全窗口广播（引擎页原 emit_to 只回主窗口，桌面歌词
// 窗口等取词应答永远超时——恒显「间奏」）。广播后各窗口都按 requestId 对账：
// 每个窗口各自从 1 计数的纯数字 id 会跨窗口撞号（窗口 A 的 pending.get(5)
// 可能拿到窗口 B 的应答），所以 id 恒为 `<窗口label>#<序号>` 字符串。
let originCache: string | null = null;
function rpcOrigin(): string {
  if (originCache === null) {
    try {
      originCache = getCurrentWebviewWindow().label;
    } catch {
      originCache = "web"; // 浏览器预览 / 单测：无 Tauri 窗口
    }
  }
  return originCache;
}
function nextRequestId(): string {
  return `${rpcOrigin()}#${++seq}`;
}
const pending = new Map<string, (reply: EngineReply) => void>();

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = window.setTimeout(() => reject(new Error("engine timeout")), ms);
    p.then(
      (v) => {
        window.clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        window.clearTimeout(timer);
        reject(e);
      },
    );
  });
}

function onResponse(payload: EngineReply & { requestId?: unknown }): void {
  const requestId = payload?.requestId;
  if (typeof requestId !== "string") return;
  const resolve = pending.get(requestId);
  if (!resolve) return;
  pending.delete(requestId);
  resolve(payload);
}

async function emitRequest(payload: Record<string, unknown>): Promise<void> {
  await emitTo(SOURCE_ENGINE_WINDOW_LABEL, "source-engine-request", payload);
}

/** 查一次引擎生命周期；查不到（引擎窗口不在/超时）返回 null */
async function queryPhaseOnce(): Promise<EnginePhase | null> {
  const requestId = nextRequestId();
  const reply = new Promise<EngineReply>((resolve) => pending.set(requestId, resolve));
  try {
    await emitRequest({ requestId, kind: "status" });
  } catch {
    pending.delete(requestId);
    return null;
  }
  const answer = await withTimeout(reply, STATUS_QUERY_TIMEOUT_MS)
    .finally(() => pending.delete(requestId))
    .catch(() => null);
  if (!answer) return null;
  if (typeof answer.phase === "string") {
    readStatus(answer);
    return answer.phase;
  }
  return null;
}

/**
 * 刷新引擎生命周期：引擎启动中（booting）轮询直到终态（总时长封顶，见
 * BOOTING_POLL_MAX_MS）；引擎不可达时有限重试后置 error（避免每次取链都空等）。
 * 并发调用共享同一次轮询（refreshing 去重）：否则每个并发调用者各起一个
 * 轮询循环并持续叠加，引擎卡 boot 时循环数量随调用次数增长。
 */
let refreshing: Promise<void> | null = null;

async function refreshPhase(): Promise<void> {
  if (refreshing) return refreshing;
  refreshing = (async () => {
    let failures = 0;
    const startedAt = Date.now();
    for (;;) {
      const p = await queryPhaseOnce();
      if (p === "booting") {
        if (Date.now() - startedAt >= BOOTING_POLL_MAX_MS) {
          setPhase("error");
          // 终态会一直短路所有调用 → 挂后台重探，等引擎页就绪后自动恢复
          scheduleReprobe();
          return;
        }
        await new Promise((r) => window.setTimeout(r, BOOTING_POLL_INTERVAL_MS));
        continue;
      }
      if (p !== null) {
        setPhase(p);
        return;
      }
      failures += 1;
      if (failures >= STATUS_QUERY_MAX_FAILURES) {
        setPhase("error");
        // 终态会一直短路所有调用 → 挂后台重探，等引擎页解冻/就绪后自动恢复
        scheduleReprobe();
        return;
      }
      await new Promise((r) => window.setTimeout(r, 300));
    }
  })().finally(() => {
    refreshing = null;
  });
  return refreshing;
}

async function ensureBound(): Promise<void> {
  if (bound) {
    if (phase === null) await refreshPhase();
    return;
  }
  if (!binding) {
    binding = (async () => {
      await listen<EngineReply & { requestId?: string }>(
        "source-engine-response",
        (e) => onResponse(e.payload),
      );
      await listen(SOURCE_PLUGINS_CHANGED_EVENT, () => {
        setPhase(null);
        readStatus({});
        cancelReprobe();
      });
      await listen<EngineReply>("source-engine-status", event => {
        const status = event.payload;
        if (status?.phase === "ready" || status?.phase === "error") {
          readStatus(status);
          setPhase(status.phase);
          if (status.phase === "ready") cancelReprobe();
          else scheduleReprobe();
        }
      });
      bound = true;
    })().catch(() => {
      binding = null;
      setPhase("error");
      engineDetail = "event listen failed";
      scheduleReprobe();
    });
  }
  await binding;
  if (bound && phase === null) await refreshPhase();
}

/**
 * 应答里的 line 只信形状正确的：{id: string, name?: string, kind?: string}。
 * 引擎页可能比宿主旧（没有这个字段）、也可能是别的形状，一律按「未知」处理。
 */
function normalizeLine(raw: unknown): PlayUrlLine | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const id = typeof obj.id === "string" ? obj.id : "";
  if (id.length === 0) return null;
  return {
    id,
    name: typeof obj.name === "string" ? obj.name : "",
    kind: typeof obj.kind === "string" ? obj.kind : "",
    ...(typeof obj.platform === "string" ? { platform: obj.platform } : {}),
    ...(typeof obj.lineId === "string" ? { lineId: obj.lineId } : {}),
    targetSong: normalizeTargetSong(obj.targetSong),
  };
}

/** targetSong 只信形状正确的：跨源兜底在目标平台命中的那首歌（字段缺失按空串兜底） */
function normalizeTargetSong(raw: unknown): MusicInfo | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const id = typeof obj.id === "string" ? obj.id : "";
  if (id.length === 0) return null;
  return {
    id,
    name: typeof obj.name === "string" ? obj.name : "",
    singer: typeof obj.singer === "string" ? obj.singer : "",
    album: typeof obj.album === "string" ? obj.album : "",
    picUrl: typeof obj.picUrl === "string" ? obj.picUrl : "",
    interval: typeof obj.interval === "number" ? obj.interval : 0,
    musicId: typeof obj.musicId === "string" ? obj.musicId : null,
    ...(typeof obj.version === "string" ? { version: obj.version } : {}),
    ...(typeof obj.isrc === "string" ? { isrc: obj.isrc } : {}),
    ...(typeof obj.durationReliable === "boolean" ? { durationReliable: obj.durationReliable } : {}),
  };
}

/**
 * 经引擎窗口解析播放地址。
 * url "" = 引擎不可用/解析失败/超时（调用方按本次取链失败处理）；
 * line = 本次命中的音源线路（管理端「当前播放地址」显示走的是哪条源），
 * null = 未知（包内 10 分钟缓存命中，或引擎页比宿主旧没有这个字段）；
 * error = 失败时的逐线路 trace（成功为空串）；
 * stalled = 本次失败是环境问题（引擎未就绪/发不出去/超时）而非「音源没这首」。
 */
export async function engineResolve(
  source: Source,
  song: MusicInfo,
  quality: Quality,
  options: ResolveOptions = {},
): Promise<EngineResolved> {
  await ensureBound();
  // 引擎未就绪：环境问题（弱网下引擎页可能被冻住），不是这首歌没地址
  if (phase !== "ready") return failedResolve();
  const requestId = nextRequestId();
  const reply = new Promise<EngineReply>((resolve) => pending.set(requestId, resolve));
  try {
    await emitRequest({ requestId, kind: "resolve", source, song, quality, ...options });
  } catch {
    pending.delete(requestId);
    return failedResolve();
  }
  const answer = await withTimeout(reply, RESOLVE_TIMEOUT_MS)
    .finally(() => pending.delete(requestId))
    .catch(() => null);
  // 应答超时：链预算 5s 都烧光了还没回，判环境问题
  if (!answer) return failedResolve();
  const url = String(answer.url ?? "");
  const error = typeof answer.error === "string" ? answer.error : "";
  const referer = typeof answer.referer === "string" ? answer.referer : "";
  const size = typeof answer.size === "number" && Number.isFinite(answer.size) ? answer.size : null;
  const actualQuality = typeof answer.actualQuality === "string" ? answer.actualQuality : "";
  const officialNote = typeof answer.officialNote === "string" ? answer.officialNote : "";
  const stalled = !url && /\[网络\]|设置已变化|插件尚未就绪|请先安装|未安装或已关闭/.test(error);
  // 死因落日志：面板只在 qt_admin 打开时才看得到，日志是排障的第一现场。
  // 级别跟着 stalled 走：环境问题（弱网/引擎卡）是降级可自愈，记 warn；
  // 音源确实没这首才是需要有人看的错误，记 error。
  if (url.length === 0 && error.length > 0) {
    const detail = `[playurl] 取链失败 ${source}:${song.id}@${quality} — ${error}`;
    if (stalled) log.warn(detail);
    else log.error(detail);
  }
  return { url, line: normalizeLine(answer.line), error, stalled, referer, size, actualQuality, officialNote,
    ...(typeof answer.resolvedQuality === "string" ? { resolvedQuality: answer.resolvedQuality } : {}) };
}

/** 取链失败/未就绪的统一应答（没有地址，也就没有体积与实测档位） */
function failedResolve(): EngineResolved {
  return { url: "", line: null, error: "", stalled: true, referer: "", size: null, actualQuality: "", officialNote: "" };
}

/** 引擎当前状态快照（设置页展示用） */
export function engineSnapshot() {
  return { phase, detail: engineDetail, revision, plugins };
}

/**
 * 经引擎窗口调用内置音源插件接口（搜索/歌单/专辑/歌手/榜单/歌词/封面）。
 *
 * 入口名与参数对齐 meta-bundle 的 `__qtEntries`（meta-entries.ts），返回已
 * 解析的 JSON 对象（如 `{list}` / `{detail}` / `{url}`）。应用侧没有内置
 * 实现可回退，因此失败语义分两级：
 * - **null** = 引擎未就绪 / 发不出去 / 超时 / 返回结构不是对象（调用方按
 *   引擎生命周期给「引擎未启动」这类可操作报错）；
 * - **抛错** = 音源插件明确报错（入口不存在、入口内部失败），错误串已转成
 *   面向用户的话术（不含任何 URL），调用方原样带出即可。
 */
export async function engineInvoke(
  entry: string,
  args: Record<string, unknown>,
  timeoutMs: number = INVOKE_TIMEOUT_MS,
): Promise<Record<string, unknown> | null> {
  await ensureBound();
  if (phase !== "ready") return null;
  const requestId = nextRequestId();
  const reply = new Promise<EngineReply>((resolve) => pending.set(requestId, resolve));
  try {
    await emitRequest({ requestId, kind: "invoke", entry, args });
  } catch {
    pending.delete(requestId);
    return null;
  }
  const answer = await withTimeout(reply, timeoutMs)
    .finally(() => pending.delete(requestId))
    .catch(() => null);
  if (!answer) return null;
  if (answer.error) {
    // 入口不存在 = 当前生效的音源插件（meta 包，可独立于应用更新）缺少该入口，
    // 提示更新/重装音源插件——旧话术「升级应用」只适用于内置包时代，已失真
    if (answer.error.includes("入口不存在")) {
      throw new Error(`当前插件缺少「${entry}」接口，请到「设置 → 插件中心」检查更新`);
    }
    throw new Error(`音源接口执行失败：${stripErrorUrls(answer.error)}`);
  }
  if (typeof answer.result !== "string") return null;
  try {
    const parsed: unknown = JSON.parse(answer.result);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}
