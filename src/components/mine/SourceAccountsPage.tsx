import { useEffect, useRef, useState } from "react";
import { ChevronDown, ChevronsDownUp, ChevronsUpDown, GripVertical } from "lucide-react";
import { useT } from "@/lib/i18n";
import { stripErrorUrls } from "@/lib/utils";
import { qtresImageSrc } from "@/lib/lrc";
import {
  mergeCredentialExtras,
  readSourceAuthAccounts,
  readSourceAuthAccountsSync,
  readSourceAuthTogglesFor,
  refreshAllSourceAccounts,
  removeSourceAuthAccount,
  saveSourceAuthAccount,
  setSourceAuthToggle,
  SOURCE_AUTH_ACCOUNTS_CHANGED_EVENT,
  type SourceAuthAccount,
  type SourceAuthToggles,
} from "@/lib/source-auth";
import {
  authImportCookie,
  authLoginByPassword,
  authLoginByPhone,
  authQrCreate,
  authQrPoll,
  authQrCompleteVerification,
  authSendSms,
  type SourceAuthUser,
} from "@/source-scripts";
import { runWebLoginFlow } from "@/lib/source-web-login";
import { autoSyncMissingAfterLogin } from "@/lib/source-playlist-sync";
import { SourcePlaylistSyncDialog } from "./SourcePlaylistSyncDialog";
import { SourceCheckInControls } from "./SourceCheckInControls";
import { toast, toastError } from "@/stores/toast";
import { sourceQualityOptionsOf, useSourceRegistryStore } from "@/stores/sourceRegistry";
import { qualityOptionsFromRegistry } from "@/lib/quality";
import {
  SOURCE_QUALITIES_CHANGED_EVENT,
  loadSourceQualities,
  setSourceDownloadQuality,
  setSourcePlayQuality,
  sourceDownloadQualityOf,
  sourcePlayQualityOf,
} from "@/lib/source-quality";
import type { Quality } from "@/types";
import { Button, buttonClass, ConfirmDialog, Modal, PageHeader, Select, Switch } from "@/components/ui";
import {
  movePolicySource,
  policyOrder,
  saveSourcePolicy,
  sourceEnabled,
  sourcePolicyError,
  sourcePolicySnapshot,
  togglePolicySource,
  waitSourcePolicy,
} from "@/lib/source-policy";
import { defaultSourcePolicy, dragPolicySource, policySourceEnabled } from "@/lib/source-policy-model";
import { readAggregateSources, saveAggregateSources } from "@/lib/aggregate-sources";
import { engineInvoke } from "@/source-engine/client";

/**
 * 音源平台管理（路由 /source-accounts，侧边栏「我的」组、我的歌单下方）。
 *
 * 2026-11-14 用户需求「合三为一」：原先「设置→音源插件」里的音乐源启用/优先级、
 * 聚合搜索音源两块与独立的音源账号页合并成本页，页面更名音源平台管理，
 * 版式参照 qt-uniappx pages/source-auth/index.uvue——每个音源一张卡片，
 * 展开后依次：启用平台 → 参与聚合搜索 → 数据/播放登录态 → 播放/下载音质；
 * 登录入口在卡片头行。设置页的音源插件分区只留安装/更新/卸载（用户裁定）。
 *
 * 每个音源一张卡片，独立管理：
 * - 登录本身：扫码 / 导入 Cookie（入口按音源插件注册表的 auth.methods 显隐；
 *   旧包不声明 = 不显示登录按钮，只保留已存账号的退出）；
 * - 启用平台与优先级：本机 source-policy 是唯一真源，保存走 saveSourcePolicy
 *   （内部读回引擎，sourcePolicyStatus refresh）；关闭平台不影响凭据与收藏；
 * - 参与聚合搜索：null/空 = 全部音源，显式数组 = 只查这几个；平台关闭时
 *   开关置灰但原设置保留（与 uniappx 同口径）；
 * - 「数据请求使用登录态」（meta 面）与「播放请求使用登录态」（play 面）
 *   两个开关——**按源独立**，与设置页时期的全局一对开关不同：关掉 B 站的
 *   播放登录态不影响网易的任何一面；
 * - 播放音质 / 下载音质（2026-10-25 需求：各平台独立，设置页不再有全局音质）。
 *
 * 卡片清单 = 注册表全部源（顺序与展示一致；2026-10-25 用户需求「全平台写入
 * 音源账号」）——没有声明 auth 的源也有音质卡，只是不渲染登录行。
 * 登录能力完全跟随当前音源插件声明；注册表里已经没有、但库里还存着凭据
 * 的源补一张「残留卡」（2026-10-27 用户需求）：标题旁标出「音源插件已卸载」，
 * 否则用户只看到一个内部 id（如 netease）不知道这是什么。残留卡没有
 * 启用平台/聚合搜索行（不在注册表里）。
 *
 * 播放面登录态生效时，该源官方前置线路启用，音质选择整体切换到官方档位
 * 清单（注册表 auth.officialQualities，v10/v11）——下拉选项经
 * stores/sourceRegistry.sourceQualityOptionsOf 自动跟随。
 *
 * 登录动作全部走音源插件的官方端点入口（authQrCreate/authQrPoll/authImportCookie/
 * authUser）；二维码 PNG 由音源插件渲染成 data URI，凭据不出本机。
 */

/** 一张卡片要展示的源：methods 空数组 = 当前音源插件不再声明该源可登录
 *  （只剩已存账号的展示与退出，不给登录入口）；例外是 webLogin（v17 契约）：
 *  音源插件声明了网页登录时，methods 为空也显示「网页登录」入口 */
type SourceCard = {
  dailyCheckIn?: boolean;
  id: string;
  name: string;
  methods: string[];
  /** 音源插件 auth.webLogin 声明（存在 = 显示网页登录按钮；note 作悬浮提示） */
  webLogin?: { url: string; cookieMarkers: string[]; note?: string; captureUrls?: string[] };
  /** 该源 auth.domains：旧包未下发 captureUrls 时回退拼接捕获地址用 */
  domains: string[];
  /** 残留卡：注册表里已经没有这个源（包下掉/换了源 id），只剩库里凭据。
   *  name 直接是原始 id，渲染时标出「音源插件已卸载」解释它为什么叫这个名字 */
  orphan?: boolean;
};

export function SourceAccountsPage(): React.JSX.Element {
  const sources = useSourceRegistryStore((s) => s.catalog);
  const ensure = useSourceRegistryStore((s) => s.ensure);
  /** 注册表是否真的取到过：区分「包已卸载」与「引擎还没就绪」——残留卡的
   *  标签文案靠它选词，不能把「还没取到」误说成「已卸载」 */
  const registryReady = useSourceRegistryStore((s) => s.ready);
  const tr = useT();
  /** 已登录账号（source → 凭据+用户信息）；loaded 区分「还没读」与「没有」 */
  const [accounts, setAccounts] = useState<Record<string, SourceAuthAccount>>({});
  const [loaded, setLoaded] = useState(false);
  /** 每源生效开关（source → { useMeta, usePlay }） */
  const [toggles, setToggles] = useState<Record<string, SourceAuthToggles>>({});
  /** 扫码弹窗：非 null = 开着（含会话 key、二维码图与当前轮询状态） */
  const [qr, setQr] = useState<{
    source: string;
    sourceName: string;
    hint: string;
    key: string;
    image: string;
    status: "waiting" | "scanned" | "verification_required" | "expired";
    error?: string;
    refreshError?: string;
    terminal?: boolean;
    resuming?: boolean;
  } | null>(null);
  const [qrBusy, setQrBusy] = useState(false);
  /** Cookie 导入弹窗正在为哪个源开 */
  const [cookieSource, setCookieSource] = useState<string | null>(null);
  const [cookieText, setCookieText] = useState("");
  const [importing, setImporting] = useState(false);
  /** 短信登录（v14，酷我）：stage phone 输手机号 → sendSms → stage code 输验证码 */
  const [sms, setSms] = useState<{
    source: string;
    sourceName: string;
    stage: "phone" | "code";
    key: string;
    message: string;
    error?: string;
  } | null>(null);
  const [phoneText, setPhoneText] = useState("");
  const [codeText, setCodeText] = useState("");
  const [smsBusy, setSmsBusy] = useState(false);
  /** 密码登录（v14，酷我官方客户端形制） */
  const [pwd, setPwd] = useState<{ source: string; sourceName: string } | null>(null);
  const [accountText, setAccountText] = useState("");
  const [pwdText, setPwdText] = useState("");
  const [pwdBusy, setPwdBusy] = useState(false);
  /** 等待确认退出登录的音源（防止误点清掉凭据） */
  const [logoutTarget, setLogoutTarget] = useState<{ id: string; name: string; clearOnly: boolean } | null>(null);
  const [logoutBusy, setLogoutBusy] = useState(false);
  /** 网页登录进行中的源（v17 契约）：期间禁用全部网页登录按钮（登录窗互斥） */
  const [webLoginBusy, setWebLoginBusy] = useState<string | null>(null);
  /** 卡片折叠（2026-10-27 用户需求）：点标题行收起下面的开关/音质行。
   *  默认全部折叠，页面右上角「全部折叠/展开」一键统一切换；单卡手动展开只
   *  覆盖到下一次一键切换（清空覆盖表）。只存内存，重进页面回到默认折叠态。 */
  const [allCollapsed, setAllCollapsed] = useState(true);
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});

  // ── 音乐源启用/优先级 + 聚合搜索（2026-11-14 用户需求「音源平台管理」）──
  // 原先这两块在 设置→音源插件 里，账号在独立的「音源账号」页；用户要求把
  // 「音源插件的音乐源」与「聚合搜索音源」并进音源账号页，改名音源平台管理，
  // 且是**合三为一**（一个平台一张卡），不是三份并列。参照 qt-uniappx
  // pages/source-auth/index.uvue 的单卡内顺序：登录 → 启用平台 → 聚合搜索
  // → 登录权限 → 音质。设置页那边只保留音源插件安装/更新（用户明确要求）。
  const catalog = useSourceRegistryStore((s) => s.catalog);
  const registryPolicy = useSourceRegistryStore((s) => s.policy);
  /** 注册表世代：policy 变化会推进它，用它重拉引擎侧的音乐源设置状态 */
  const registryGeneration = useSourceRegistryStore((s) => s.generation);
  const [policySaving, setPolicySaving] = useState(false);
  const [policyMessage, setPolicyMessage] = useState("");
  /** 聚合搜索白名单：null = 全部音源（没配置过或点回全选） */
  const [aggregate, setAggregate] = useState<string[] | null>(null);
  const [aggregateLoaded, setAggregateLoaded] = useState(false);
  /** 写入串行队列：连点开关时按钮立刻响应，但落库顺序不会乱 */
  const aggregateQueue = useRef<Promise<void>>(Promise.resolve());
  const aggregateRevision = useRef(0);

  /** 卡片清单（2026-10-25 用户需求「全平台写入音源账号」）：注册表全部源按
   *  **策略顺序**渲染（policyOrder：拖拽/排序保存的就是这份 order，落库后
   *  accept→store 刷新→这里立即重排；否则拖拽存了也不显示=看起来没生效，
   *  2026-11-14 实测踩过）——登录行仍按当前音源插件的 auth.methods 门控，
   *  播放/下载音质行全源都有；注册表之外残留账号的源排后面（只展示账号与
   *  退出——凭据还在库里，不能让用户找不到退出口）。 */
  const cards: SourceCard[] = [
    ...policyOrder(registryPolicy ?? defaultSourcePolicy(), sources).map((s) => ({
      id: s.id,
      name: s.name,
      methods: s.auth?.methods ?? [],
      webLogin: s.auth?.webLogin,
      domains: s.auth?.domains ?? [],
      dailyCheckIn: s.auth?.dailyCheckIn === true,
    })),
    ...Object.keys(accounts)
      .filter((id) => !sources.some((s) => s.id === id))
      .map((id) => ({ id, name: id, methods: [], domains: [], orphan: true })),
  ];

  useEffect(() => {
    let cancelled = false;
    const updateAccounts = (): void => setAccounts({ ...readSourceAuthAccountsSync() });
    window.addEventListener(SOURCE_AUTH_ACCOUNTS_CHANGED_EVENT, updateAccounts);
    void ensure();
    void (async () => {
      await waitSourcePolicy();
      const acc = await readSourceAuthAccounts();
      if (cancelled) return;
      updateAccounts();
      setLoaded(true);
      // 每源读生效开关（未物化的源走解析链：旧全局键 → 数据开/播放关）
      const entries = await Promise.all(
        [...sources.map((s) => s.id), ...Object.keys(acc)].map(async (id) => [id, await readSourceAuthTogglesFor(id)] as const),
      );
      if (cancelled) return;
      setToggles(Object.fromEntries(entries));
      // 各平台独立音质：先确保缓存装好（AppShell 启动也拉，这里幂等兜底）
      await loadSourceQualities();
      if (cancelled) return;
      setQualityTick((t) => t + 1);
      void refreshAllSourceAccounts("音源平台管理").catch(() => undefined);
    })();
    return () => {
      cancelled = true;
      window.removeEventListener(SOURCE_AUTH_ACCOUNTS_CHANGED_EVENT, updateAccounts);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 注册表 sources 只影响登录入口显隐，开关/账号初始读取只跑一次
  }, [ensure]);

  const refreshAccounts = (): void => setAccounts({ ...readSourceAuthAccountsSync() });

  /** 音质落库值变化（本页/播放条写入）→ 重渲染让下拉回到新值 */
  const [qualityTick, setQualityTick] = useState(0);
  useEffect(() => {
    const bump = (): void => setQualityTick((t) => t + 1);
    window.addEventListener(SOURCE_QUALITIES_CHANGED_EVENT, bump);
    return () => window.removeEventListener(SOURCE_QUALITIES_CHANGED_EVENT, bump);
  }, []);
  /** 官方档位 profile 是异步查询的（登录/重灌包后到达），下拉用非响应式
   * sourceQualityOptionsOf 读取——profile 更新时手动 bump，避免停留在第三方清单 */
  const registryProfiles = useSourceRegistryStore((s) => s.profiles);
  useEffect(() => {
    setQualityTick((t) => t + 1);
  }, [registryProfiles]);

  const changePlayQuality = (source: string, q: string): void => {
    setSourcePlayQuality(source, q).catch((e) => {
      toastError(`播放音质保存失败：${stripErrorUrls(String(e))}`);
    });
  };

  const changeDownloadQuality = (source: string, q: string): void => {
    setSourceDownloadQuality(source, q).catch((e) => {
      toastError(`下载音质保存失败：${stripErrorUrls(String(e))}`);
    });
  };

  const startQr = (source: string, sourceName: string): void => {
    setQrBusy(true);
    setQr((prev) =>
      prev && prev.source === source
        ? { ...prev, refreshError: undefined }
        : prev,
    );
    authQrCreate(source)
      .then((session) => {
        // 扫码提示随包下发（v16）：QQ ptlogin 只能手机 QQ 扫，不是 QQ 音乐 App
        const hint = sources.find((s) => s.id === source)?.auth?.qrHint ?? "";
        setQr({ source, sourceName, hint, key: session.key, image: session.image, status: "waiting" });
      })
      .catch((e) => {
        const message = stripErrorUrls(String(e));
        setQr((prev) =>
          prev && prev.source === source
            ? { ...prev, refreshError: message }
            : prev,
        );
        toastError(`二维码创建失败：${message}`);
      })
      .finally(() => setQrBusy(false));
  };

  const resumeQrAfterVerification = (source: string, key: string): void => {
    setQr((prev) => prev && prev.key === key ? { ...prev, resuming: true, error: undefined } : prev);
    authQrCompleteVerification(source, key)
      .then(() => {
        setQr((prev) =>
          prev && prev.key === key
            ? { ...prev, status: "scanned", terminal: false, resuming: false, error: undefined }
            : prev,
        );
      })
      .catch((error: unknown) => {
        const message = stripErrorUrls(String(error));
        setQr((prev) => prev && prev.key === key ? { ...prev, resuming: false, error: message } : prev);
      });
  };

  /** 网页登录（v17 契约 auth.webLogin）：打开官方登录窗，宿主按节奏轮询读
   *  Cookie（含 httpOnly，走 Rust source_web_login_capture），命中 marker 后
   *  authImportCookie 校验并 saveSourceAuthAccount 入库、自动关窗——全部在
   *  runWebLoginFlow 内完成；这里按三态结果用既有 toast 模式反馈。onProgress
   *  把「已捕获 Cookie 但校验未通过 / 超时原因」透出，避免长时间无反馈的
   *  静默轮询（用户在官方页登录完成后理应自动关窗，若没有会看到原因）。 */
  const startWebLogin = (item: SourceCard): void => {
    if (!item.webLogin || webLoginBusy !== null) return;
    if (!sourceEnabled(item.id)) {
      toast("该音乐源已关闭，可在插件中心启用后登录");
      return;
    }
    setWebLoginBusy(item.id);
    let progressNote: string | null = null;
    runWebLoginFlow(
      { source: item.id, webLogin: item.webLogin, domains: item.domains },
      {
        onProgress: (msg) => {
          progressNote = msg;
          toast(msg);
        },
      },
    )
      .then(async (outcome) => {
        if (outcome === "timeout") {
          // 具体原因已由 onProgress 透出（捕获到 Cookie 校验不过 / 没捕获到）；
          // 兜底仅在一条进度都没有时给静态文案。
          if (progressNote === null) toast("网页登录超时，请重试");
          return;
        }
        if (outcome === "cancelled") {
          toast("网页登录已取消（你关闭了登录窗口）");
          return;
        }
        // ok：与扫码/短信/密码登录同款提示（用户信息从已入库账号取）
        const acc = readSourceAuthAccountsSync()[item.id];
        const tg = await readSourceAuthTogglesFor(item.id);
        setToggles((prev) => ({ ...prev, [item.id]: tg }));
        if (acc) {
          toast(`已登录${acc.user.nickname}（${acc.user.vip ? acc.user.vipLabel || "会员" : "非会员"}）`);
          // 落库成功的下一步：登录即自动拉差集（用户 2026-10-27 定稿：默认开启）
          maybeAutoSync(item.id, item.name);
        }
      })
      .catch((e) => {
        toastError(`网页登录失败：${stripErrorUrls(String(e))}`);
      })
      .finally(() => {
        setWebLoginBusy(null);
        refreshAccounts();
      });
  };

  const relogin = (item: SourceCard): void => {
    if (item.methods.includes("qrcode")) {
      startQr(item.id, item.name);
    } else if (item.webLogin) {
      startWebLogin(item);
    } else if (item.methods.includes("sms")) {
      setSms({ source: item.id, sourceName: item.name, stage: "phone", key: "", message: "" });
      setPhoneText("");
      setCodeText("");
    } else if (item.methods.includes("password")) {
      setPwd({ source: item.id, sourceName: item.name });
      setAccountText("");
      setPwdText("");
    } else if (item.methods.includes("cookie")) {
      setCookieSource(item.id);
      setCookieText("");
    }
  };

  // 轮询按「会话 key」起停：状态更新不改依赖，只有换二维码/关弹窗才重置间隔
  const qrKey = qr?.key;
  const qrSource = qr?.source;
  const qrSourceName = qr?.sourceName;
  const qrTerminal = qr?.terminal === true;
  const qrSupportsSms = qr !== null && cards.some(
    (card) => card.id === qr.source && card.methods.includes("sms"),
  );
  useEffect(() => {
    if (qrKey === undefined || qrSource === undefined || qrTerminal) return;
    let cancelled = false;
    let inFlight = false;
    const timer = window.setInterval(() => {
      if (inFlight) return;
      inFlight = true;
      void authQrPoll(qrSource, qrKey)
        .then((r) => {
          if (cancelled) return;
          if (r.status === "confirmed") {
            // v17 起 bili 扫码确认会随 credential 下发 refresh_token（官方
            // cookie 刷新协议的凭据副键）：落库时并入 extras；其他源无此键
            // 合并结果为空，记录形状与旧版一致
            void saveSourceAuthAccount(
              qrSource,
              r.cookie,
              r.user,
              mergeCredentialExtras(undefined, r.refreshToken),
            )
              .then(async () => {
                const tg = await readSourceAuthTogglesFor(qrSource);
                setToggles((prev) => ({ ...prev, [qrSource]: tg }));
                refreshAccounts();
                setQr(null);
                toast(`已登录${r.user.nickname}（${r.user.vip ? r.user.vipLabel || "会员" : "非会员"}）`);
                // 落库成功的下一步：登录即自动拉差集（用户 2026-10-27 定稿：默认开启）
                maybeAutoSync(qrSource, qrSourceName ?? qrSource);
              })
              .catch((e) => {
                toastError(`登录态保存失败：${stripErrorUrls(String(e))}`);
              });
            return;
          }
          const terminalStatus = r.status === "verification_required" || r.status === "expired";
          setQr((prev) =>
            prev && prev.key === qrKey && prev.status !== "expired"
              ? {
                  ...prev,
                  error: undefined,
                  terminal: terminalStatus,
                  status: r.status === "verification_required"
                    ? "verification_required"
                    : r.status === "scanned"
                      ? "scanned"
                      : r.status === "expired"
                        ? "expired"
                        : prev.status === "verification_required"
                          ? "verification_required"
                          : prev.status === "scanned"
                            ? "scanned"
                            : "waiting",
                }
              : prev,
          );
        })
        .catch((error: unknown) => {
          if (cancelled) return;
          const message = stripErrorUrls(String(error));
          const terminal =
            qrSource === "qs" &&
            /(?:error_code\s*[:=]?\s*(?:7|2046)\b|连续返回\s*error_code\s*[:=]?\s*2156|持续被平台拒绝|ACCOUNT_AUTH_MFA_UNSUPPORTED)/i.test(message);
          setQr((prev) =>
            prev && prev.key === qrKey
              ? { ...prev, error: message, terminal }
              : prev,
          );
        })
        .finally(() => {
          inFlight = false;
        });
    }, 2000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [qrKey, qrSource, qrSourceName, qrTerminal]);

  const importCookie = (): void => {
    if (cookieSource === null) return;
    const text = cookieText.trim();
    if (text.length === 0) {
      toast("请粘贴 Cookie 内容");
      return;
    }
    setImporting(true);
    const source = cookieSource;
    const sourceName = cards.find((c) => c.id === source)?.name ?? source;
    authImportCookie(source, text)
      .then((r) => {
        const user = r.user;
        if (!r.ok || user === null) {
          toast("Cookie 无效或已过期，请检查后重试");
          return;
        }
        // 导入的是用户手贴的 Cookie：无凭据副键，extras 留空由后台保活补齐
        return saveSourceAuthAccount(source, text, user, undefined).then(async () => {
          const tg = await readSourceAuthTogglesFor(source);
          setToggles((prev) => ({ ...prev, [source]: tg }));
          refreshAccounts();
          setCookieSource(null);
          setCookieText("");
          toast(`已导入${sourceName}登录：${user.nickname}`);
          // 落库成功的下一步：登录即自动拉差集（用户 2026-10-27 定稿：默认开启）
          maybeAutoSync(source, sourceName);
        });
      })
      .catch((e) => {
        toastError(`导入失败：${stripErrorUrls(String(e))}`);
      })
      .finally(() => setImporting(false));
  };

  /** 短信/密码登录成功的公共落库路径（与扫码 confirmed 同流程）。
   *  短信/密码应答同样暂无凭据副键，extras 留空由后台保活轮换时补齐。
   *  sourceName 仅供落库成功后的自动同步弹窗标题用。 */
  const finishLogin = (source: string, cookie: string, user: SourceAuthUser, sourceName: string): Promise<void> =>
    saveSourceAuthAccount(source, cookie, user, undefined).then(async () => {
      const tg = await readSourceAuthTogglesFor(source);
      setToggles((prev) => ({ ...prev, [source]: tg }));
      refreshAccounts();
      toast(`已登录${user.nickname}（${user.vip ? user.vipLabel || "会员" : "非会员"}）`);
      // 落库成功的下一步：登录即自动拉差集（用户 2026-10-27 定稿：默认开启）
      maybeAutoSync(source, sourceName);
    });

  const sendSms = (): void => {
    if (sms === null) return;
    const phone = phoneText.trim();
    if (!/^1[3-9]\d{9}$/.test(phone)) {
      toast("请输入正确的手机号");
      return;
    }
    setSmsBusy(true);
    authSendSms(sms.source, phone)
      .then((r) => {
        setSms({ ...sms, stage: "code", key: r.key, message: r.message, error: undefined });
        toast(r.message.length > 0 ? r.message : "验证码已发送");
      })
      .catch((e) => {
        const message = stripErrorUrls(String(e));
        setSms((prev) => prev && prev.source === sms.source ? { ...prev, error: message } : prev);
        toastError(`发送失败：${message}`);
      })
      .finally(() => setSmsBusy(false));
  };

  const loginByPhone = (): void => {
    if (sms === null) return;
    const code = codeText.trim();
    if (code.length === 0) {
      toast("请输入验证码");
      return;
    }
    setSmsBusy(true);
    authLoginByPhone(sms.source, sms.key, code)
      .then((r) =>
        finishLogin(sms.source, r.cookie, r.user, sms.sourceName).then(() => {
          setSms(null);
          setPhoneText("");
          setCodeText("");
        }),
      )
      .catch((e) => toastError(`登录失败：${stripErrorUrls(String(e))}`))
      .finally(() => setSmsBusy(false));
  };

  const loginByPassword = (): void => {
    if (pwd === null) return;
    const account = accountText.trim();
    const password = pwdText;
    if (account.length === 0 || password.length === 0) {
      toast("请输入账号和密码");
      return;
    }
    setPwdBusy(true);
    authLoginByPassword(pwd.source, account, password)
      .then((r) =>
        finishLogin(pwd.source, r.cookie, r.user, pwd.sourceName).then(() => {
          setPwd(null);
          setAccountText("");
          setPwdText("");
        }),
      )
      .catch((e) => toastError(`登录失败：${stripErrorUrls(String(e))}`))
      .finally(() => setPwdBusy(false));
  };

  const confirmLogout = async (): Promise<void> => {
    if (logoutTarget === null) return;
    setLogoutBusy(true);
    try {
      await removeSourceAuthAccount(logoutTarget.id);
      refreshAccounts();
      toast(logoutTarget.clearOnly
        ? tr("sourceAccount.clearedLegacyToast", { name: logoutTarget.name })
        : tr("sourceAccount.loggedOutToast", { name: logoutTarget.name }));
      setLogoutTarget(null);
    } catch (e) {
      toastError(`退出失败：${stripErrorUrls(String(e))}`);
    } finally {
      setLogoutBusy(false);
    }
  };

  const toggleScope = (source: string, scope: "meta" | "play", on: boolean): void => {
    const current = toggles[source];
    if (current === undefined) return;
    setToggles((prev) => ({ ...prev, [source]: { ...current, [scope === "meta" ? "useMeta" : "usePlay"]: on } }));
    setSourceAuthToggle(source, scope, on).catch((e) => {
      setToggles((prev) => ({ ...prev, [source]: current }));
      toastError(`保存失败：${stripErrorUrls(String(e))}`);
    });
  };

  /** 账户歌单同步弹窗（2026-10-26 需求）：卡片「同步歌单」按钮与登录成功
   *  后的自动触发共用一个 state；null = 关闭。 */
  const [syncDialog, setSyncDialog] = useState<{ source: string; sourceName: string } | null>(null);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  /** 登录成功后的自动同步：登录即拉差集预览（用户 2026-10-27 定稿，不再有
   *  开关把关）；平台侧有本地没有的歌单就自动打开同步弹窗。预览失败（包旧/
   *  未实现/网络问题）只 console.warn 静默——不打扰登录成功的反馈；弹窗
   *  state 更新前校验页面还挂着，卸载/竞态不再弹。 */
  const maybeAutoSync = (source: string, sourceName: string): void => {
    void autoSyncMissingAfterLogin(source)
      .then((missing) => {
        if (missing.length === 0) return;
        if (!mountedRef.current) return;
        setSyncDialog({ source, sourceName });
      })
      .catch((e) => {
        console.warn(`[source-playlist-sync] 登录后自动同步预览失败（${source}）`, e);
      });
  };

  /** 只要有卡片处于展开态，右上角按钮就是「全部折叠」，否则是「全部展开」 */
  const anyCardExpanded = cards.some((item) => !(collapsed[item.id] ?? allCollapsed));

  // ── 音乐源启用与优先级：本机 source-policy 是唯一真源，改动后推给引擎 ──
  // 与设置页原来的 SourcePolicySection 同一套 lib 调用，只是搬进本页卡片里。
  // store 契约保证 policy 存在；兜底 defaultSourcePolicy 只为测试 mock 缺字段时
  // 不崩页面（enabled: null = 全部启用，与未配置语义一致）。
  const effectivePolicy = registryPolicy ?? defaultSourcePolicy();
  const orderedSources = policyOrder(effectivePolicy, catalog);
  const enabledSources = orderedSources.filter((s) => policySourceEnabled(effectivePolicy, s.id));
  /** 该源在启用清单里的名次（1 起）；未启用返回 0 */
  const sourceRank = (id: string): number => enabledSources.findIndex((s) => s.id === id) + 1;

  useEffect(() => {
    let live = true;
    void engineInvoke("sourcePolicyStatus", {})
      .then((status) => {
        if (!live) return;
        setPolicyMessage(
          sourcePolicyError() ||
            (typeof status?.message === "string" ? status.message : ""),
        );
      })
      .catch(() => {
        if (live) setPolicyMessage("音乐源设置正在读取…");
      });
    return () => {
      live = false;
    };
  }, [registryPolicy, registryGeneration]);

  /** 切开关（direction 0）或调顺序（±1）；写失败不改 UI，提示原文。
   *  saveSourcePolicy 内部已把新值读回引擎（sourcePolicyStatus refresh），
   *  这里不再额外推一次——重复推只会多一次 IPC。 */
  const changeMusicSource = async (id: string, direction?: -1 | 1): Promise<void> => {
    if (policySaving) return;
    setPolicySaving(true);
    try {
      const ids = catalog.map((s) => s.id);
      const current = sourcePolicySnapshot();
      await saveSourcePolicy(
        direction === undefined
          ? togglePolicySource(current, ids, id)
          : movePolicySource(current, ids, id, direction),
      );
    } catch (e) {
      toastError(`保存失败：${stripErrorUrls(String(e))}`);
    } finally {
      setPolicySaving(false);
    }
  };

  // ── 拖拽排序（2026-11-14 用户需求：优先级从 ↑/↓ 按钮改为拖拽）──
  // 落到某张卡上 = 插到它前面；落到尾部放置区 = 移到最后；落在空白处/自己 = 取消。
  // WebView2 实测（2026-11-14）：dragDropEnabled:false 后 dragstart/dragover 已能触发
  // （截图可见高亮与尾部放置区），但 drop 事件被 WebView2 吞掉（wry 已知坑）⇒
  // 整体改用指针事件（pointerdown → window pointermove/pointerup），不依赖 WebView
  // 的 HTML5 DnD 支持；鼠标/触摸/笔统一走 Pointer Events，键盘 ↑/↓ 保留。
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const [dragOverId, setDragOverId] = useState<string | null>(null);
  const [dragOverEnd, setDragOverEnd] = useState(false);
  const draggingRef = useRef<string | null>(null);
  const dragActiveRef = useRef(false);

  /** 命中测试：坐标 → 目标卡 id / "end"（尾部放置区）/ null（落点无效） */
  const hitTestDragTarget = (clientX: number, clientY: number): string | null => {
    const el = document.elementFromPoint(clientX, clientY);
    if (!el) return null;
    if (el.closest("[data-drop-end]")) return "end";
    const card = el.closest("[data-source-card]");
    return card ? card.getAttribute("data-source-card") : null;
  };

  const cleanupDrag = (): void => {
    dragActiveRef.current = false;
    draggingRef.current = null;
    setDraggingId(null);
    setDragOverId(null);
    setDragOverEnd(false);
  };

  // 指针拖拽期把 move/up 挂在 window 上（把手只收 pointerdown）：真实环境里指针
  // 可以拖出把手范围，jsdom 里 fireEvent 派发的事件也会冒泡到 window，同一路径。
  useEffect(() => {
    if (draggingId === null) return;
    const onMove = (e: PointerEvent): void => {
      if (!dragActiveRef.current) return;
      const target = hitTestDragTarget(e.clientX, e.clientY);
      if (target === "end") {
        setDragOverEnd(true);
        setDragOverId(null);
        return;
      }
      setDragOverEnd(false);
      setDragOverId(target && target !== draggingRef.current ? target : null);
    };
    const onUp = (e: PointerEvent): void => {
      if (!dragActiveRef.current) return;
      const target = hitTestDragTarget(e.clientX, e.clientY);
      const id = draggingRef.current;
      cleanupDrag();
      if (!id || !target) return; // 落在空白处 = 取消
      if (target === "end") {
        void dropMusicSource(id, null);
        return;
      }
      if (target === id) return; // 落在自己身上 = 不写库
      void dropMusicSource(id, target);
    };
    const onCancel = (): void => cleanupDrag();
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === "Escape") cleanupDrag();
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
      window.removeEventListener("keydown", onKey);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 拖拽辅助闭包每渲染重建，只按 draggingId 开关一次
  }, [draggingId]);

  /** 落库：与 changeMusicSource 同一条串行保存路径（snapshot + saveSourcePolicy） */
  const dropMusicSource = async (id: string, anchorId: string | null): Promise<void> => {
    setDraggingId(null);
    setDragOverId(null);
    setDragOverEnd(false);
    draggingRef.current = null;
    if (policySaving || id === anchorId) return;
    setPolicySaving(true);
    try {
      const ids = catalog.map((s) => s.id);
      await saveSourcePolicy(dragPolicySource(sourcePolicySnapshot(), ids, id, anchorId));
    } catch (e) {
      toastError(`保存失败：${stripErrorUrls(String(e))}`);
    } finally {
      setPolicySaving(false);
    }
  };

  // ── 聚合搜索白名单：null = 全选，[] = 明确全关 ──
  useEffect(() => {
    void (async () => {
      setAggregate(await readAggregateSources());
      setAggregateLoaded(true);
    })();
  }, []);

  const aggregateIds = catalog.map((s) => s.id);
  const aggregateEnabled =
    aggregate === null ? aggregateIds : aggregateIds.filter((id) => aggregate.includes(id));

  const toggleAggregate = (id: string): void => {
    if (!aggregateLoaded) return;
    const next = aggregateEnabled.includes(id)
      ? aggregateEnabled.filter((item) => item !== id)
      : aggregateIds.filter((item) => aggregateEnabled.includes(item) || item === id);
    // 连点时按顺序落库。只有最后一次操作失败才回滚到最近成功的值。
    const selection = next.length === aggregateIds.length ? null : next;
    const revision = ++aggregateRevision.current;
    setAggregate(selection);
    aggregateQueue.current = aggregateQueue.current
      .then(() => saveAggregateSources(selection))
      .catch(async (e) => {
        if (revision !== aggregateRevision.current) return;
        const saved = await readAggregateSources();
        if (revision !== aggregateRevision.current) return;
        setAggregate(saved);
        toastError(`保存失败：${stripErrorUrls(String(e))}`);
      });
  };

  return (
    <div className="flex h-full min-w-0 flex-col">
      <PageHeader
        title="音源平台管理"
        description="每个音源一张卡片：登录、启用与优先级、聚合搜索、登录态与音质全部在此按源管理；拖动卡片左侧把手调整优先级；凭据只存本机。"
        actions={cards.length > 0 ? (
          <Button
            variant="ghost"
            onClick={() => {
              // 有展开的 → 全部折叠（allCollapsed=true）；全折叠 → 全部展开
              // （allCollapsed=false）。顺带清掉单卡覆盖表。
              setAllCollapsed(anyCardExpanded);
              setCollapsed({});
            }}
            title={anyCardExpanded ? "收起所有音源的平台设置" : "展开所有音源的平台设置"}
          >
            {anyCardExpanded ? (
              <ChevronsDownUp aria-hidden="true" className="h-3.5 w-3.5" />
            ) : (
              <ChevronsUpDown aria-hidden="true" className="h-3.5 w-3.5" />
            )}
            {anyCardExpanded ? "全部折叠" : "全部展开"}
          </Button>
        ) : null}
      />
      <div className="min-h-0 flex-1 overflow-y-auto px-6 pb-6 pt-2">
        {policyMessage ? (
          <p role="status" className="mb-2 text-xs text-amber-600 dark:text-amber-400">
            {policyMessage}
          </p>
        ) : null}
        {cards.length === 0 ? (
          <p className="text-xs text-muted-foreground">
            {loaded
              ? "请先在插件中心安装并启用音乐平台"
              : "正在读取音源清单…"}
          </p>
        ) : (
          <div className="flex flex-col gap-3">
            {cards.map((item) => {
              const account = accounts[item.id];
              const tg = toggles[item.id] ?? { useMeta: true, usePlay: false };
              const isCollapsed = collapsed[item.id] ?? allCollapsed;
              const authSupported = item.methods.length > 0 || item.webLogin !== undefined;
              // 平台头像也是上游 https 地址，必须走 qtres 代理（CSP 只放开 qtres）
              const avatarSrc = qtresImageSrc(account?.user.avatar, 40);
              return (
                <div
                  key={item.id}
                  data-source-card={item.id}
                  className={`rounded-xl border bg-foreground/[0.02] px-5 py-4 dark:bg-foreground/[0.035] codex:bg-card ${
                    dragOverId === item.id && draggingId !== null && draggingId !== item.id
                      ? "border-primary shadow-sm"
                      : "border-border/55 codex:border-border"
                  } ${draggingId === item.id ? "opacity-70 ring-2 ring-primary/60" : ""}`}
                >
                  <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="flex min-w-0 items-center gap-1">
                    {!item.orphan ? (
                      <span
                        role="button"
                        tabIndex={0}
                        aria-label="拖拽调整优先级"
                        title={`拖拽调整 ${item.name} 的优先级；聚焦后也可用 ↑/↓ 键微调`}
                        data-drag-handle={item.id}
                        onPointerDown={(e) => {
                          // 只接受主键（鼠标左键 / 触摸 / 笔）；右键等不进入拖拽
                          if (e.pointerType === "mouse" && e.button !== 0) return;
                          // 阻止隐式焦点/文本选择；键盘 Tab 聚焦不受影响
                          e.preventDefault();
                          dragActiveRef.current = true;
                          draggingRef.current = item.id;
                          setDraggingId(item.id);
                        }}
                        onKeyDown={(e) => {
                          if (e.key === "ArrowUp") {
                            e.preventDefault();
                            void changeMusicSource(item.id, -1);
                          } else if (e.key === "ArrowDown") {
                            e.preventDefault();
                            void changeMusicSource(item.id, 1);
                          }
                        }}
                        className="shrink-0 cursor-grab touch-none select-none self-center rounded-md p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60 active:cursor-grabbing"
                      >
                        <GripVertical aria-hidden="true" className="h-4 w-4" />
                      </span>
                    ) : null}
                    <button
                      type="button"
                      onClick={() =>
                        setCollapsed((prev) => ({ ...prev, [item.id]: !isCollapsed }))
                      }
                      aria-expanded={!isCollapsed}
                      title={isCollapsed ? "展开该音源的登录态设置" : "收起该音源的登录态设置"}
                      className="flex min-w-0 items-center gap-1.5 rounded-md px-1 py-0.5 text-left hover:bg-accent"
                    >
                      <ChevronDown
                        aria-hidden="true"
                        className={`h-3.5 w-3.5 shrink-0 text-muted-foreground transition-transform ${isCollapsed ? "-rotate-90" : ""}`}
                      />
                      <span className="shrink-0 text-sm font-medium">{item.name}</span>{" "}
                      {item.orphan ? (
                        <span className="shrink-0 text-2xs text-amber-500 dark:text-amber-400">
                          {registryReady ? "音源插件已卸载" : "音源插件未就绪"}
                        </span>
                      ) : null}
                      {account && !item.orphan && !authSupported ? (
                        <span className="shrink-0 text-2xs text-muted-foreground">{tr("sourceAccount.loginDisabled")}</span>
                      ) : account ? (
                        account.expired ? (
                          <span className="shrink-0 text-2xs text-amber-500 dark:text-amber-400">
                            凭据已过期
                          </span>
                        ) : (
                          <span className="shrink-0 text-2xs text-muted-foreground">已登录</span>
                        )
                      ) : (
                        <span className="shrink-0 text-2xs text-muted-foreground">未登录</span>
                      )}
                    </button>
                  </div>
                    {account && !item.orphan && !authSupported ? (
                      <span className="flex flex-wrap items-center gap-2">
                        <span className="text-xs text-muted-foreground">{tr("sourceAccount.legacyCredentialNotice")}</span>
                        <Button
                          variant="danger"
                          onClick={() => setLogoutTarget({ id: item.id, name: item.name, clearOnly: true })}
                        >
                          {tr("sourceAccount.clearLegacyCredential")}
                        </Button>
                      </span>
                    ) : account ? (
                      <span className="flex flex-wrap items-center gap-2">
                        {account.expired && (item.methods.length > 0 || item.webLogin) ? (
                          <Button
                            variant="primary"
                            onClick={() => relogin(item)}
                            disabled={qrBusy || webLoginBusy !== null}
                          >
                            重新登录
                          </Button>
                        ) : (
                          <Button
                            onClick={() => setSyncDialog({ source: item.id, sourceName: item.name })}
                            disabled={account.expired}
                            title={
                              account.expired
                                ? "登录已失效，请重新登录"
                                : tg.useMeta
                                  ? "拉取平台侧全部收藏歌单，与本地「我的收藏」对比"
                                  : "已登录，但「数据请求使用登录态」未开启：点开后会提示一键开启再同步"
                            }
                          >
                            同步歌单
                          </Button>
                        )}
                        {avatarSrc ? (
                          <img
                            src={avatarSrc}
                            alt=""
                            className="h-5 w-5 rounded-full object-cover"
                            referrerPolicy="no-referrer"
                          />
                        ) : null}
                        <span className="max-w-32 truncate text-xs">
                          {account.user.nickname}
                          {account.user.vip && account.user.vipLabel ? `（${account.user.vipLabel}）` : ""}
                        </span>
                        <Button
                          onClick={() => setLogoutTarget({ id: item.id, name: item.name, clearOnly: false })}
                        >
                          退出
                        </Button>
                      </span>
                    ) : item.methods.length > 0 || item.webLogin ? (
                      <span className="flex flex-wrap items-center gap-1.5">
                        {item.methods.includes("qrcode") ? (
                          <Button
                            onClick={() => startQr(item.id, item.name)}
                            disabled={qrBusy}
                          >
                            {qrBusy ? "创建中…" : "扫码登录"}
                          </Button>
                        ) : null}
                        {item.methods.includes("cookie") ? (
                          <Button
                            onClick={() => {
                              setCookieSource(item.id);
                              setCookieText("");
                            }}
                          >
                            导入Cookie
                          </Button>
                        ) : null}
                        {item.methods.includes("sms") ? (
                          <Button
                            onClick={() => {
                              setSms({ source: item.id, sourceName: item.name, stage: "phone", key: "", message: "" });
                              setPhoneText("");
                              setCodeText("");
                            }}
                          >
                            短信登录
                          </Button>
                        ) : null}
                        {item.methods.includes("password") ? (
                          <Button
                            onClick={() => {
                              setPwd({ source: item.id, sourceName: item.name });
                              setAccountText("");
                              setPwdText("");
                            }}
                          >
                            密码登录
                          </Button>
                        ) : null}
                        {item.webLogin ? (
                          <Button
                            title={item.webLogin.note || "打开官方登录页完成登录，宿主自动读取登录态"}
                            onClick={() => startWebLogin(item)}
                            disabled={webLoginBusy !== null}
                          >
                            {webLoginBusy === item.id ? "登录中…" : "网页登录"}
                          </Button>
                        ) : null}
                      </span>
                    ) : null}
                  </div>

                  {isCollapsed ? null : (
                    <div className="mt-2 border-t border-border/70 pt-1">
                      {item.dailyCheckIn ? <SourceCheckInControls source={item.id} accountId={account?.user.id ?? ""}
                        allowed={!!account && !account.expired && tg.useMeta && sourceEnabled(item.id)} /> : null}
                      {/* 启用平台 + 聚合搜索（2026-11-14 合三为一）：卡内顺序照
                          qt-uniappx 音源平台管理页——登录在卡头，展开后依次
                          启用平台 → 聚合搜索 → 登录权限 → 音质；残留卡
                          （orphan，包已卸载）不在注册表里，没有这两行。 */}
                      {!item.orphan ? (
                        <>
                          <div className="flex items-center justify-between gap-4 py-2">
                            <div className="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-1">
                              <p className="shrink-0 text-sm">启用平台</p>
                              <p className="text-xs leading-relaxed text-muted-foreground">
                                {sourceEnabled(item.id)
                                  ? `已启用 · 优先级第 ${sourceRank(item.id)}/${enabledSources.length} 位，拖动卡片左侧把手排序`
                                  : "关闭后该平台的搜索/歌单/榜单下线；正在播放与已收藏不受影响"}
                              </p>
                            </div>
                            <span className="flex shrink-0 items-center gap-2">
                              <Switch
                                checked={sourceEnabled(item.id)}
                                onToggle={() => void changeMusicSource(item.id)}
                                disabled={policySaving}
                                label={`启用平台：${item.name}`}
                              />
                            </span>
                          </div>
                          <div className="flex items-center justify-between gap-4 py-2">
                            <div className="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-1">
                              <p className="shrink-0 text-sm">参与聚合搜索</p>
                              <p className="text-xs leading-relaxed text-muted-foreground">
                                {sourceEnabled(item.id)
                                  ? "只影响聚合类搜索（全部音源、AI 找歌、跨源补充），单源搜索不受影响"
                                  : "启用平台后生效；原参与设置会保留"}
                              </p>
                            </div>
                            <Switch
                              checked={aggregateEnabled.includes(item.id)}
                              onToggle={() => toggleAggregate(item.id)}
                              disabled={!sourceEnabled(item.id) || !aggregateLoaded}
                              label={`参与聚合搜索：${item.name}`}
                            />
                          </div>
                        </>
                      ) : null}
                      {authSupported ? (
                        <>
                          <div className="flex items-center justify-between gap-4 py-2">
                            <div className="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-1">
                              <p className="shrink-0 text-sm">数据请求使用登录态</p>
                              <p className="text-xs leading-relaxed text-muted-foreground">
                                搜索/歌单/歌词等数据请求带上该源凭据（如B站登录后才能取AI字幕歌词）。同步歌单也依赖此项，关闭时同步会报「未登录」。
                              </p>
                            </div>
                            <Switch
                              checked={tg.useMeta}
                              onToggle={() => toggleScope(item.id, "meta", !tg.useMeta)}
                              disabled={!account}
                              label={`数据请求使用登录态：${item.name}`}
                            />
                          </div>
                          <div className="flex items-center justify-between gap-4 py-2">
                            <div className="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-1">
                              <p className="shrink-0 text-sm">播放请求使用登录态</p>
                              <p className="text-xs leading-relaxed text-muted-foreground">
                                取链/播放请求带上该源凭据（如大会员解锁 hires/dolby 音质档）。与数据请求互不影响。
                              </p>
                            </div>
                            <Switch
                              checked={tg.usePlay}
                              onToggle={() => toggleScope(item.id, "play", !tg.usePlay)}
                              disabled={!account}
                              label={`播放请求使用登录态：${item.name}`}
                            />
                          </div>
                        </>
                      ) : null}
                      {(
                        <>
                          {([
                            { key: "play", title: "播放音质", desc: "播放该源歌曲时的取址音质；播放条音质按钮会同步改这里。", value: sourcePlayQualityOf(item.id), change: changePlayQuality },
                            { key: "download", title: "下载音质", desc: "下载该源歌曲时的目标音质。", value: sourceDownloadQualityOf(item.id), change: changeDownloadQuality },
                          ] as const).map((row) => {
                            const declared = qualityOptionsFromRegistry(sourceQualityOptionsOf(item.id));
                            // 落库值不在该源档位清单里（换包/换清单）时保留显示，
                            // 避免下拉显示与实际存储不符的假值；发起时会按源钳到可用档
                            const opts = declared.some((o) => o.value === row.value)
                              ? declared
                              : [
                                  { value: row.value, label: row.value, short: row.value.toUpperCase() },
                                  ...declared,
                                ];
                            const current = row.value;
                            return (
                              <div key={`${row.key}-${qualityTick}`} className="flex items-center justify-between gap-4 py-2">
                                <div className="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-1">
                                  <p className="shrink-0 text-sm">{row.title}</p>
                                  <p className="text-xs leading-relaxed text-muted-foreground">{row.desc}</p>
                                </div>
                                <Select
                                  value={current}
                                  aria-label={`${item.name} ${row.title}`}
                                  onChange={(e) => row.change(item.id, e.target.value as Quality)}
                                  wrapperClassName="w-48 max-w-[60%] shrink-0"
                                >
                                  {opts.map((o) => (
                                    <option key={o.value} value={o.value}>
                                      {o.label}（{o.short}）
                                    </option>
                                  ))}
                                </Select>
                              </div>
                            );
                          })}
                        </>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
            {/* 拖拽中才出现的尾部放置区：松手 = 把拖着的源放到最后一位 */}
            {draggingId !== null ? (
              <div
                data-drop-end="true"
                className={`flex h-10 items-center justify-center rounded-xl border border-dashed text-xs transition-colors ${
                  dragOverEnd ? "border-primary bg-primary/10 text-primary" : "border-border text-muted-foreground"
                }`}
              >
                松手放到最后
              </div>
            ) : null}
          </div>
        )}
      </div>

      {qr !== null ? (
        <Modal
          open
          onClose={() => setQr(null)}
          size="sm"
          bodyClassName="p-4"
          closeOnBackdrop={false}
          title={`${qr.sourceName} · 扫码登录`}
        >
            <p className="mt-1 text-2xs text-muted-foreground">
              {qr.hint.length > 0
                ? `${qr.hint}；二维码几分钟内有效，过期可刷新。`
                : `用${qr.sourceName}官方 App 扫码；二维码几分钟内有效，过期可刷新。`}
            </p>
            <div className="mt-3 flex justify-center">
              <img
                src={qr.image}
                alt="登录二维码"
                className={`h-52 w-52 rounded-lg border border-border ${qr.status === "expired" ? "opacity-30" : ""}`}
              />
            </div>
            <p className="mt-2 text-center text-xs text-muted-foreground">
              {qr.status === "verification_required"
                  ? qr.resuming
                    ? tr("sourceAccount.qr.verifying")
                    : tr("sourceAccount.qr.verificationRequired")
                : qr.terminal
                  ? tr("sourceAccount.qr.terminalError")
                : qr.error && qr.status === "waiting"
                ? tr("sourceAccount.qr.waitingError")
                : qr.error && qr.status === "scanned"
                  ? tr("sourceAccount.qr.scannedError")
                  : qr.status === "waiting"
                ? tr("sourceAccount.qr.waiting")
                : qr.status === "scanned"
                  ? tr("sourceAccount.qr.scanned")
                  : tr("sourceAccount.qr.expired")}
            </p>
            {qr.refreshError ? (
              <p role="alert" className="mt-1 text-center text-xs text-destructive">
                {tr("sourceAccount.qr.refreshFailed", { error: qr.refreshError })}
              </p>
            ) : qr.error ? (
              <p role="alert" className="mt-1 text-center text-xs text-destructive">
                {tr("sourceAccount.qr.pollFailed", { error: qr.error })}
              </p>
            ) : null}
            <div className="mt-3 flex items-center justify-end gap-2">
              {qr.status === "verification_required" ? (
                <button
                  type="button"
                  onClick={() => resumeQrAfterVerification(qr.source, qr.key)}
                  disabled={qr.resuming}
                  className={buttonClass({ variant: "outline" })}
                >
                  {qr.resuming ? tr("sourceAccount.qr.submitting") : tr("sourceAccount.qr.submitVerification")}
                </button>
              ) : null}
              {qr.status === "verification_required" && qrSupportsSms ? (
                <button
                  type="button"
                  onClick={() => {
                    setQr(null);
                    setSms({ source: qr.source, sourceName: qr.sourceName, stage: "phone", key: "", message: "" });
                    setPhoneText("");
                    setCodeText("");
                  }}
                  className={buttonClass({ variant: "primary" })}
                >
                  {tr("sourceAccount.qr.switchToSms")}
                </button>
              ) : null}
              {qr.status === "expired" || qr.terminal ? (
                <button
                  type="button"
                  onClick={() => startQr(qr.source, qr.sourceName)}
                  disabled={qrBusy}
                  className={buttonClass({ variant: "outline" })}
                >
                  {qrBusy ? "刷新中…" : "刷新二维码"}
                </button>
              ) : null}
              <button
                type="button"
                onClick={() => setQr(null)}
                className={buttonClass({ variant: "outline" })}
              >
                取消
              </button>
            </div>
        </Modal>
      ) : null}

      {cookieSource !== null ? (
        <Modal
          open
          onClose={() => { setCookieSource(null); setCookieText(""); }}
          size="md"
          bodyClassName="p-4"
          closeOnBackdrop={false}
          title={`${cards.find((c) => c.id === cookieSource)?.name ?? cookieSource} · 导入 Cookie`}
        >
            <p className="mt-1 text-2xs text-muted-foreground">
              粘贴浏览器里该音源官网的 Cookie 串（如 SESSDATA=…; bili_jct=… 或 MUSIC_U=…），
              导入前会先经官方接口校验有效性。
            </p>
            <textarea
              value={cookieText}
              onChange={(e) => setCookieText(e.target.value)}
              rows={4}
              spellCheck={false}
              className="mt-3 w-full rounded-md border border-border bg-background/60 p-2 font-mono text-xs outline-none focus:border-primary"
              placeholder="粘贴 Cookie…"
            />
            <div className="mt-3 flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => {
                  setCookieSource(null);
                  setCookieText("");
                }}
                disabled={importing}
                className={buttonClass({ variant: "outline" })}
              >
                取消
              </button>
              <button
                type="button"
                onClick={importCookie}
                disabled={importing}
                className={buttonClass({ variant: "primary" })}
              >
                {importing ? "校验中…" : "导入"}
              </button>
            </div>
        </Modal>
      ) : null}

      {sms !== null ? (
        <Modal
          open
          onClose={() => setSms(null)}
          size="sm"
          bodyClassName="p-4"
          closeOnBackdrop={false}
          title={`${sms.sourceName} · 短信登录`}
        >
            {sms.stage === "phone" ? (
              <>
                <p className="mt-1 text-2xs text-muted-foreground">
                  输入{sms.sourceName}绑定的手机号，验证码由官方下发。
                </p>
                <input
                  value={phoneText}
                  onChange={(e) => setPhoneText(e.target.value)}
                  inputMode="numeric"
                  maxLength={11}
                  spellCheck={false}
                  className="mt-3 w-full rounded-md border border-border bg-background/60 p-2 text-sm outline-none focus:border-primary"
                  placeholder="手机号"
                />
                {sms.error ? (
                  <p role="alert" className="mt-2 text-xs text-destructive">
                    {sms.error}
                  </p>
                ) : null}
                <div className="mt-3 flex items-center justify-end gap-2">
                  <button
                    type="button"
                    onClick={() => setSms(null)}
                    disabled={smsBusy}
                    className={buttonClass({ variant: "outline" })}
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    onClick={sendSms}
                    disabled={smsBusy}
                    className={buttonClass({ variant: "primary" })}
                  >
                    {smsBusy ? "发送中…" : "发送验证码"}
                  </button>
                </div>
              </>
            ) : (
              <>
                <p className="mt-1 text-2xs text-muted-foreground">
                  {sms.message.length > 0 ? sms.message : "验证码已发送，请查看短信。"}
                </p>
                <input
                  value={codeText}
                  onChange={(e) => setCodeText(e.target.value)}
                  inputMode="numeric"
                  maxLength={8}
                  spellCheck={false}
                  className="mt-3 w-full rounded-md border border-border bg-background/60 p-2 text-sm outline-none focus:border-primary"
                  placeholder="验证码"
                />
                <div className="mt-3 flex items-center justify-end gap-2">
                  <button
                    type="button"
                    onClick={() => setSms(null)}
                    disabled={smsBusy}
                    className={buttonClass({ variant: "outline" })}
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    onClick={loginByPhone}
                    disabled={smsBusy}
                    className={buttonClass({ variant: "primary" })}
                  >
                    {smsBusy ? "登录中…" : "登录"}
                  </button>
                </div>
              </>
            )}
        </Modal>
      ) : null}

      {pwd !== null ? (
        <Modal
          open
          onClose={() => setPwd(null)}
          size="sm"
          bodyClassName="p-4"
          closeOnBackdrop={false}
          title={`${pwd.sourceName} · 密码登录`}
        >
            <p className="mt-1 text-2xs text-muted-foreground">
              使用{pwd.sourceName}官方客户端账号密码登录，凭据不出本机。
            </p>
            <input
              value={accountText}
              onChange={(e) => setAccountText(e.target.value)}
              spellCheck={false}
              autoComplete="off"
              className="mt-3 w-full rounded-md border border-border bg-background/60 p-2 text-sm outline-none focus:border-primary"
              placeholder="账号（手机号/用户名）"
            />
            <input
              value={pwdText}
              onChange={(e) => setPwdText(e.target.value)}
              type="password"
              autoComplete="new-password"
              className="mt-2 w-full rounded-md border border-border bg-background/60 p-2 text-sm outline-none focus:border-primary"
              placeholder="密码"
            />
            <div className="mt-3 flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setPwd(null)}
                disabled={pwdBusy}
                className={buttonClass({ variant: "outline" })}
              >
                取消
              </button>
              <button
                type="button"
                onClick={loginByPassword}
                disabled={pwdBusy}
                className={buttonClass({ variant: "primary" })}
              >
                {pwdBusy ? "登录中…" : "登录"}
              </button>
            </div>
        </Modal>
      ) : null}

      {syncDialog !== null ? (
        <SourcePlaylistSyncDialog
          source={syncDialog.source}
          sourceName={syncDialog.sourceName}
          onClose={() => setSyncDialog(null)}
          onRelogin={cards.some((item) => item.id === syncDialog.source &&
            (item.methods.length > 0 || item.webLogin)) ? () => {
              const item = cards.find((card) => card.id === syncDialog.source);
              if (!item) return;
              setSyncDialog(null);
              relogin(item);
            } : undefined}
          onDone={() => {
            // 收藏动作改的是「我的歌单」，页面本身只需保持账号缓存一致
            refreshAccounts();
          }}
          onMetaLoginEnabled={(source) => {
            // 弹窗里一键开了「数据请求使用登录态」：同步页面开关态，卡片文案/开关
            // 立刻一致（不然关掉弹窗还显示关闭，下次再点同步又走一遍提示）
            void readSourceAuthTogglesFor(source).then((tg) => {
              setToggles((prev) => ({ ...prev, [source]: tg }));
            });
          }}
        />
      ) : null}

      <ConfirmDialog
        open={logoutTarget !== null}
        title={
          logoutTarget === null
            ? ""
            : logoutTarget.clearOnly
              ? tr("sourceAccount.logout.clearTitle", { name: logoutTarget.name })
              : tr("sourceAccount.logout.title", { name: logoutTarget.name })
        }
        description={
          logoutTarget?.clearOnly
            ? tr("sourceAccount.logout.clearDesc")
            : tr("sourceAccount.logout.desc")
        }
        tone="danger"
        confirmText={logoutTarget?.clearOnly ? tr("sourceAccount.logout.clearConfirm") : tr("sourceAccount.logout.confirm")}
        busy={logoutBusy}
        onConfirm={() => void confirmLogout()}
        onCancel={() => {
          if (!logoutBusy) setLogoutTarget(null);
        }}
      />
    </div>
  );
}
