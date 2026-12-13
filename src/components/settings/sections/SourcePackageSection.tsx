import { useCallback, useEffect, useId, useRef, useState } from "react";
import { useOfficialSiteUrl } from "@/hooks/useOfficialSiteUrl";
import { useTauriEvent } from "@/hooks/useTauriEvent";
import { useT } from "@/lib/i18n";
import { OFFICIAL_SOURCE_SETUP_PATH, officialSitePath } from "@/lib/official-site";
import { stripErrorUrls } from "@/lib/utils";
import * as ipc from "@/services/ipc";
import { SOURCE_META_CHANGED_EVENT, SOURCE_PACK_CHANGED_EVENT } from "@/services/ipc";
import { activateSourcePack, applySourceUpdate, discoverSourceUpdates, getSourceState, installStagedSource, isPackLinkUrl, lastErrorSummary, packDisplayName, packVersionLabel, shortUpdateDate, stageSourceFromFile, stageSourceFromUrl, uninstallSourcePack, type PackPreviewVo, type PackUpdateOfferVo, type SourcePackVo } from "@/source-scripts/source-update";
import { useSourceUpdateStore } from "@/stores/source-update";
import { useMusicSourceStore } from "@/stores/musicSource";
import { useSourceRegistryStore } from "@/stores/sourceRegistry";
import { toast, toastError, toastSuccess } from "@/stores/toast";
import { AudioLines, Circle, CircleAlert, CircleCheck, Database, Ellipsis, ExternalLink, Power, Trash2 } from "lucide-react";
import { SettingRow } from "../controls";
import { Button, ConfirmDialog, IconButton, Input, Modal, Popover, Segmented, Select } from "@/components/ui";
import { useNavigate } from "@tanstack/react-router";
import { clearPackageContinuation, usePackageContinuation } from "@/stores/packageContinuation";
import { usePlayerStore } from "@/stores/player";
import { useAuthStore } from "@/stores/auth";

export function packLabel(p: SourcePackVo): string {
  return `${packDisplayName(p)} · ${packVersionLabel(p)} (code ${p.versionCode})`;
}

/** `tr()` 的类型：模块级 helper 没有 hook 上下文，只能把取词函数当参数传进来 */
type Translate = ReturnType<typeof useT>;

/** 包类型名（`source-update` 的 `kindLabel` 是写死的中文，界面文案得跟着语言走） */
function kindText(tr: Translate, kind: string): string {
  return kind === "meta"
    ? tr("settings.sourcePackage.kindMeta")
    : tr("settings.sourcePackage.kindPlay");
}

/** 安装来源（同上：`installSourceLabel` 也是写死的中文常量） */
function installSourceText(tr: Translate, source: string): string {
  switch (source) {
    case "url":
      return tr("settings.sourcePackage.installSourceUrl");
    case "file":
      return tr("settings.sourcePackage.installSourceFile");
    case "manifest":
      return tr("settings.sourcePackage.installSourceManifest");
    default:
      return "—";
  }
}

/** 动作回执：`text` 是给用户看的一句，`ok` 决定绿勾（成功）还是普通 Toast（中性提示） */
type Receipt = { text: string; ok: boolean };

function success(text: string): Receipt {
  return { text, ok: true };
}

function notice(text: string): Receipt {
  return { text, ok: false };
}

/** 本会话已提示过的剪贴板链接（同一链接只提示一次，忽略/安装都算） */
const PROMPTED_CLIPBOARD_LINKS = new Set<string>();

function OnlineSourceChoice(): React.JSX.Element | null {
  const translate = useT();
  const localOnly = useMusicSourceStore((store) => store.activeSourceId === "local");
  const sources = useSourceRegistryStore((store) => store.sources);
  const available = sources.filter((source) => source.id !== "local");
  if (!localOnly || !available.length) return null;
  return (
    <SettingRow title={translate("settings.sourcePackage.localMode")} description={translate("settings.sourcePackage.chooseSourceDesc")}>
      <Select
        aria-label={translate("settings.sourcePackage.chooseSource")}
        value=""
        onChange={(event) => {
          const selected = available.find((source) => source.id === event.target.value);
          if (selected) useMusicSourceStore.getState().setActiveSource(selected.id);
        }}
      >
        <option value="" disabled>{translate("settings.sourcePackage.chooseSource")}</option>
        {available.map((source) => <option key={source.id} value={source.id}>{source.name}</option>)}
      </Select>
    </SettingRow>
  );
}

/** 音源包分区（设置 → 音源包）：只管数据/播放包的安装、更新、卸载与状态展示。
 *  2026-11-14 合三为一：音乐源启用/优先级、聚合搜索、音源账号三块并入侧边栏
 *  「音源平台管理」页（/source-accounts，改名后路由不变），本分区不再渲染它们。 */
function ContinueAfterInstall({ meta, play }: { meta: boolean; play: boolean }) {
  const navigate = useNavigate();
  const pending = usePackageContinuation((store) => store.pending);
  const source = useMusicSourceStore((store) => store.activeSourceId);
  const valid = useAuthStore(() => pending?.valid());
  const current = usePlayerStore(() => pending?.valid());
  const cancel = () => clearPackageContinuation(pending);
  if (!pending || !valid || !current) return null;
  const { request } = pending;
  const ready = meta && ("track" in request ? play : source !== "local");
  return <div className="flex flex-wrap items-center gap-2 py-3">
    <Button size="sm" disabled={!ready} onClick={() => {
      cancel();
      if (!pending.valid()) return;
      if ("track" in request) void usePlayerStore.getState().play(request.track);
      else void navigate({ to: "/search", search: request });
    }}>{"track" in request ? `播放《${request.track.title}》` : `继续搜索「${request.q}」`}</Button>
    <Button size="sm" variant="ghost" onClick={cancel}>取消</Button>
    {!ready && <span className="text-xs text-muted-foreground">请先启用所需音源包并选择在线音源</span>}
  </div>;
}

export function SourcePackageSection(): React.JSX.Element {
  const pending = usePackageContinuation((store) => store.pending);
  const cleanup = useRef<number | undefined>(undefined);
  useEffect(() => {
    window.clearTimeout(cleanup.current);
    return () => {
      if (!pending) return;
      cleanup.current = window.setTimeout(() => clearPackageContinuation(pending), 0);
    };
  }, [pending]);
  const tr = useT();
  const local = useSourceUpdateStore((s) => s.local);
  const offers = useSourceUpdateStore((s) => s.offers);
  const busy = useSourceUpdateStore((s) => s.busy);
  const setBusy = useSourceUpdateStore((s) => s.setBusy);
  const setLocal = useSourceUpdateStore((s) => s.setLocal);
  const setOffers = useSourceUpdateStore((s) => s.setOffers);
  const dropOffer = useSourceUpdateStore((s) => s.dropOffer);
  const [url, setUrl] = useState("");
  /** 安装入口模式：从链接 / 从本地文件（同一条设置行内切换） */
  const [installMode, setInstallMode] = useState<"url" | "file">("url");
  const [installing, setInstalling] = useState(false);
  const [uninstallTarget, setUninstallTarget] = useState<SourcePackVo | null>(null);
  const [openPackId, setOpenPackId] = useState<string | null>(null);
  /** 安装预览现场（非 null = 预览确认弹窗开着） */
  const [preview, setPreview] = useState<{ pack: PackPreviewVo; request: typeof pending } | null>(null);
  /** 预览确认后的落盘安装中 */
  const [confirming, setConfirming] = useState(false);
  /** 剪贴板检测到的音源包链接（非 null = 询问弹窗开着） */
  const [clipTip, setClipTip] = useState<string | null>(null);
  /** 官网根地址（未配置时为空串 → 教程入口整行不渲染） */
  const siteUrl = useOfficialSiteUrl();

  const refresh = useCallback(async () => {
    try {
      setLocal(await getSourceState());
    } catch {
      // 状态读取失败保持旧值（设置页其余操作仍可用）
    }
  }, [setLocal]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  // Rust 侧包变化（安装/切换/卸载/回滚，含引擎 describe 回填）时同步列表
  useTauriEvent(SOURCE_PACK_CHANGED_EVENT, () => void refresh());
  useTauriEvent(SOURCE_META_CHANGED_EVENT, () => void refresh());

  // 剪贴板链接检测：设置页音源包区挂载 / 窗口重新聚焦时读一次剪贴板，
  // 是「https … .js」直链且本会话没提示过 → 询问是否安装（确认后仍走预览）。
  // WebView2 未聚焦/无权限时 readText 会 reject，静默降级不打扰。
  const clipboardBusy = installing || confirming || busy;
  useEffect(() => {
    let disposed = false;
    const checkClipboard = (): void => {
      if (disposed || clipboardBusy || preview || clipTip !== null) return;
      void (async () => {
        // try 成功路径赋值、catch 直接 return：两条路径都不需要声明处的初值
        let text: string;
        try {
          text = await navigator.clipboard.readText();
        } catch {
          return; // 读不到（未聚焦/权限）就当没有
        }
        const link = text.trim();
        if (
          disposed ||
          clipboardBusy ||
          preview ||
          clipTip !== null ||
          !isPackLinkUrl(link) ||
          PROMPTED_CLIPBOARD_LINKS.has(link)
        ) {
          return;
        }
        PROMPTED_CLIPBOARD_LINKS.add(link);
        if (!disposed) setClipTip(link);
      })();
    };
    checkClipboard();
    window.addEventListener("focus", checkClipboard);
    return () => {
      disposed = true;
      window.removeEventListener("focus", checkClipboard);
    };
  }, [clipboardBusy, preview, clipTip]);

  /**
   * 动作回执按性质分流后走右上角 Toast：成功回执给绿勾；「已是最新 / 发现 N 个」
   * 这类中性提示走普通样式，不打断也不需要在页面里停留。
   *
   * 分流看回执里的 `ok`，不看文案：以前靠「是不是以『已』开头」猜，界面翻成英文
   * 之后就再也猜不出来了 —— 每条回执自己说清是成功还是中性提示。
   */
  const report = (receipt: Receipt): void => {
    if (receipt.ok) {
      toastSuccess(receipt.text);
    } else {
      toast(receipt.text);
    }
  };

  const run = async (action: () => Promise<Receipt>): Promise<void> => {
    setBusy(true);
    try {
      report(await action());
    } catch (e) {
      toastError(
        tr("settings.sourcePackage.actionFailed", { message: stripErrorUrls(String(e)) }),
      );
    } finally {
      setBusy(false);
    }
  };

  /** 更新提示：`数据包有新版本：v1 → v2（名称）`（lib 的 `offerLabel` 是写死的中文） */
  const offerText = (offer: PackUpdateOfferVo): string =>
    tr("settings.sourcePackage.offerUpdate", {
      kind: kindText(tr, offer.kind),
      from:
        offer.currentCode > 0
          ? `v${offer.currentCode}`
          : tr("settings.sourcePackage.notInstalledVersion"),
      newCode: offer.newCode,
      newName: offer.newName,
    });

  /** 手动检查（force=true 越过 4h/包 探测节流；发现不自动安装） */
  const check = async (): Promise<Receipt> => {
    const result = await discoverSourceUpdates(true);
    setOffers(result.offers);
    await refresh();
    if (!result.offers.length) return notice(tr("settings.sourcePackage.upToDate"));
    return notice(
      tr("settings.sourcePackage.updatesFound", { count: result.offers.length }),
    );
  };

  /** 应用单条更新 offer（失败 Rust 自动回滚并拉黑该版本，这里只需提示） */
  const apply = async (index: number): Promise<Receipt> => {
    const offer = offers[index];
    if (!offer) return notice(tr("settings.sourcePackage.noUpdate"));
    const outcome = await applySourceUpdate(offer);
    dropOffer(offer.targetId, offer.kind);
    await refresh();
    return success(
      tr("settings.sourcePackage.updatedTo", {
        kind: kindText(tr, outcome.kind),
        code: outcome.pack.versionCode,
        name: outcome.pack.name,
      }),
    );
  };

  /** 启用包 / 停用数据槽（packId 空串 + kind=meta = 停用数据包，数据面下线） */
  const activate = async (
    packId: string,
    kind: "meta" | "play",
  ): Promise<Receipt> => {
    await activateSourcePack(packId, kind);
    await refresh();
    if (kind === "meta") {
      return success(
        packId
          ? tr("settings.sourcePackage.switchedDataPack")
          : tr("settings.sourcePackage.disabledDataPack"),
      );
    }
    return success(tr("settings.sourcePackage.switchedPlayPack"));
  };

  /** 卸载：菜单选中后在共用确认弹窗里确认执行 */
  const uninstall = async (pack: SourcePackVo): Promise<Receipt> => {
    const wasActivePlay = pack.kind === "play" && local?.activeId === pack.id;
    await uninstallSourcePack(pack.id);
    setOpenPackId(null);
    await refresh();
    return success(
      wasActivePlay
        ? tr("settings.sourcePackage.uninstalledPlayPack")
        : tr("settings.sourcePackage.uninstalledKind", { kind: kindText(tr, pack.kind) }),
    );
  };

  /** 预览安装第一步：拉全文+静态校验，把预览信息交给确认弹窗（不落盘） */
  const stageFromLink = (link: string): void => {
    if (busy || installing || confirming || preview) return;
    setInstalling(true);
    void (async () => {
      try {
        setPreview({ pack: await stageSourceFromUrl(link), request: pending });
      } catch (e) {
        toastError(
          tr("settings.sourcePackage.fetchInfoFailed", { message: stripErrorUrls(String(e)) }),
        );
      } finally {
        setInstalling(false);
      }
    })();
  };

  const installUrl = (): void => {
    const trimmed = url.trim();
    if (!trimmed) {
      // 按钮在链接为空时本来就是 disabled，这里只是兜底
      toast(tr("settings.sourcePackage.needPackUrl"));
      return;
    }
    stageFromLink(trimmed);
  };

  const installLocal = (): void => {
    if (busy || installing || confirming || preview) return;
    setInstalling(true);
    void (async () => {
      try {
        const staged = await stageSourceFromFile();
        // staged 为 null = 用户取消了选择框，不打扰
        if (staged) setPreview({ pack: staged, request: pending });
        else clearPackageContinuation(pending);
      } catch (e) {
        toastError(
          tr("settings.sourcePackage.fetchInfoFailed", { message: stripErrorUrls(String(e)) }),
        );
      } finally {
        setInstalling(false);
      }
    })();
  };

  /** 预览确认：按一次性 token 落盘安装（官方 id 冒充警示已在弹窗给过） */
  const confirmInstall = (): void => {
    const staged = preview?.pack;
    if (!staged || confirming) return;
    setConfirming(true);
    void (async () => {
      try {
        const outcome = await installStagedSource(staged.token);
        setPreview(null);
        setUrl("");
        await refresh();
        toastSuccess(
          outcome.activated
            ? tr("settings.sourcePackage.installedActive", {
                kind: kindText(tr, outcome.kind),
              })
            : tr("settings.sourcePackage.installedInactive", {
                kind: kindText(tr, outcome.kind),
              }),
        );
      } catch (e) {
        setPreview(null);
        toastError(
          tr("settings.sourcePackage.installFailed", { message: stripErrorUrls(String(e)) }),
        );
      } finally {
        setConfirming(false);
      }
    })();
  };

  const packs = local?.packs ?? [];
  const metaPacks = packs.filter((p) => p.kind === "meta");
  const playPacks = packs.filter((p) => p.kind === "play");
  const activeMeta = metaPacks.find((p) => p.id === local?.activeMetaId) ?? null;
  const activePlay = playPacks.find((p) => p.id === local?.activeId) ?? null;
  const metaStatus = activeMeta
    ? packLabel(activeMeta)
    : tr(metaPacks.length ? "settings.sourcePackage.disabledDataPack" : "settings.sourcePackage.metaNotInstalled");
  const playStatus = activePlay
    ? packLabel(activePlay)
    : tr("settings.sourcePackage.playNotInstalled");

  return (
    <div className="max-w-4xl divide-y divide-border">
      {/* 用户 m11501：教程入口置顶强调，其余行从它下方开始 */}
      {siteUrl ? (
        <a
          href="#"
          onClick={(e) => {
            e.preventDefault();
            void ipc.openExternalUrl(officialSitePath(siteUrl, OFFICIAL_SOURCE_SETUP_PATH)).catch(() => undefined);
          }}
          className="mb-4 flex items-center justify-between gap-4 rounded-xl border border-primary/25 bg-primary/8 px-4 py-3 transition-colors hover:bg-primary/12"
        >
          <span className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
            <span className="text-sm font-medium text-foreground">
              {tr("settings.sourcePackage.setupGuideTitle")}
            </span>
            <span className="text-xs text-muted-foreground">
              {tr("settings.sourcePackage.setupGuideDesc")}
            </span>
          </span>
          <span className="flex shrink-0 items-center gap-1.5 rounded-lg border border-primary/30 px-3 py-1.5 text-xs font-medium text-primary">
            {tr("settings.sourcePackage.viewGuide")}
            <ExternalLink className="h-3.5 w-3.5" aria-hidden />
          </span>
        </a>
      ) : null}
      {activeMeta && <OnlineSourceChoice />}
      {pending && <ContinueAfterInstall meta={!!activeMeta} play={!!activePlay} />}
      <SettingRow
        title={tr("settings.sourcePackage.dataPackTitle")}
        description={tr("settings.sourcePackage.dataPackDesc")}
      >
        <span className="font-mono text-xs text-muted-foreground">{metaStatus}</span>
      </SettingRow>
      <SettingRow
        title={tr("settings.sourcePackage.playPackTitle")}
        description={tr("settings.sourcePackage.playPackDesc")}
      >
        <span className="font-mono text-xs text-muted-foreground">{playStatus}</span>
      </SettingRow>
      {/* 2026-11-14 合三为一：音乐源启用/优先级（SourcePolicySection）、聚合搜索
          （AggregateSourcesRow）、音源账号入口（SourceAccountSection）全部并入
          侧边栏「音源平台管理」页（/source-accounts），设置里只留包的安装/
          更新/卸载（用户裁定）。 */}
      <SettingRow
        title={tr("settings.sourcePackage.installedTitle")}
        description={packs.length ? tr("settings.sourcePackage.installedDesc", { count: packs.length }) : undefined}
        className={packs.length ? "flex-col items-stretch gap-2" : undefined}
        controlClassName={packs.length ? "w-full max-w-none" : undefined}
      >
        {packs.length === 0 ? (
          <span className="text-xs text-muted-foreground">{tr("settings.sourcePackage.noPacks")}</span>
        ) : (
          <div className="@container divide-y divide-border/55 rounded-xl border border-border/55 bg-foreground/[0.02] px-3 dark:bg-foreground/[0.035] codex:rounded-lg codex:border-border/70 codex:bg-card">
            {(["meta", "play"] as const).map((kind) => {
              const isMeta = kind === "meta";
              const groupPacks = isMeta ? metaPacks : playPacks;
              if (!groupPacks.length) return null;
              const groupName = tr(isMeta ? "settings.sourcePackage.dataPacksGroup" : "settings.sourcePackage.playPacksGroup");
              const activeId = isMeta ? local?.activeMetaId : local?.activeId;
              return (
                <div key={kind} role="group" aria-label={groupName} className="divide-y divide-border/70">
                  {groupPacks.map((pack) => (
                    <PackRow
                      key={pack.id}
                      pack={pack}
                      checked={activeId === pack.id}
                      busy={busy}
                      open={openPackId === pack.id}
                      onOpenChange={(open) => {
                        setOpenPackId(open ? pack.id : null);
                      }}
                      onActivate={() => void run(() => activate(pack.id, kind))}
                      onDisable={isMeta && activeId === pack.id ? () => void run(() => activate("", "meta")) : undefined}
                      onUninstall={() => setUninstallTarget(pack)}
                    />
                  ))}
                </div>
              );
            })}
          </div>
        )}
      </SettingRow>
      <SettingRow
        title={tr("settings.sourcePackage.updatesTitle")}
        description={tr("settings.sourcePackage.updatesDesc")}
        controlClassName="max-w-full"
      >
        <div className="flex flex-wrap items-center justify-end gap-x-4 gap-y-2">
          {offers.map((offer, index) => (
            <div key={`${offer.kind}:${offer.targetId}`} className="flex min-w-0 items-center gap-2">
              <span className="min-w-0 text-xs wrap-anywhere text-muted-foreground">{offerText(offer)}</span>
              <Button
                variant="outline"
                onClick={() => void run(() => apply(index))}
                disabled={busy}
              >
                {tr("settings.sourcePackage.update")}
              </Button>
            </div>
          ))}
          <Button variant="outline" onClick={() => void run(check)} disabled={busy}>
            {busy
              ? tr("settings.sourcePackage.processing")
              : tr("settings.sourcePackage.checkUpdates")}
          </Button>
        </div>
      </SettingRow>
      <SettingRow
        title={tr("settings.sourcePackage.installTitle")}
        description={tr("settings.sourcePackage.installDesc")}
        controlClassName="max-w-full"
      >
        <div className="flex flex-wrap items-center justify-end gap-2">
          <Segmented<"url" | "file">
            value={installMode}
            label={tr("settings.sourcePackage.installTitle")}
            disabled={busy || installing || confirming}
            options={[
              { value: "url", label: tr("settings.sourcePackage.fromUrl") },
              { value: "file", label: tr("settings.sourcePackage.fromFile") },
            ]}
            onChange={setInstallMode}
          />
          <div className="flex min-w-0 items-center gap-2">
            {installMode === "url" ? (
              <Input
                value={url}
                aria-label={tr("settings.sourcePackage.packUrl")}
                onChange={(e) => setUrl(e.target.value)}
                placeholder="https://…/play-bundle.js"
                className="w-44"
              />
            ) : null}
            <Button
              variant="outline"
              onClick={installMode === "url" ? installUrl : installLocal}
              disabled={busy || installing || confirming || (installMode === "url" && !url.trim())}
            >
              {installing
                ? tr("settings.sourcePackage.fetchingInfo")
                : installMode === "url"
                  ? tr("settings.sourcePackage.install")
                  : tr("settings.sourcePackage.chooseFile")}
            </Button>
          </div>
        </div>
      </SettingRow>
      {clipTip !== null && !preview && (
        <Modal
          open
          onClose={() => setClipTip(null)}
          size="sm"
          dismissible={false}
          closeOnBackdrop={false}
          className="bg-card/90"
          bodyClassName="p-4"
        >
          <div>
            <div className="text-sm font-medium text-foreground">
              {tr("settings.sourcePackage.clipboardFound")}
            </div>
            <p className="mt-1 break-all font-mono text-xs text-muted-foreground">
              {clipTip}
            </p>
            <p className="mt-1 text-xs text-muted-foreground">
              {tr("settings.sourcePackage.clipboardAsk")}
            </p>
            <div className="mt-3 flex items-center justify-end gap-2">
              <Button variant="outline" onClick={() => setClipTip(null)}>
                {tr("common.cancel")}
              </Button>
              <Button
                variant="outline"
                onClick={() => {
                  const link = clipTip;
                  setClipTip(null);
                  if (link) stageFromLink(link);
                }}
              >
                {tr("settings.sourcePackage.install")}
              </Button>
            </div>
          </div>
        </Modal>
      )}
      {preview && (
        <InstallPreviewDialog
          preview={preview.pack}
          busy={confirming}
          onConfirm={confirmInstall}
          onCancel={() => {
            clearPackageContinuation(preview.request);
            setPreview(null);
          }}
        />
      )}
      <ConfirmDialog
        open={uninstallTarget !== null}
        title={tr("settings.sourcePackage.uninstallConfirmTitle", {
          name: uninstallTarget ? packDisplayName(uninstallTarget) : "",
        })}
        description={
          uninstallTarget?.kind === "play" && local?.activeId === uninstallTarget.id
            ? tr("settings.sourcePackage.uninstallWillBreakPlay")
            : tr("settings.sourcePackage.uninstallConfirmDesc")
        }
        tone="danger"
        confirmText={tr("settings.sourcePackage.confirmUninstall")}
        busy={busy}
        onConfirm={() => {
          if (uninstallTarget !== null) {
            const target = uninstallTarget;
            void run(() => uninstall(target)).finally(() => setUninstallTarget(null));
          }
        }}
        onCancel={() => {
          if (!busy) setUninstallTarget(null);
        }}
      />
    </div>
  );
}

/**
 * 安装预览确认弹窗（URL/本地文件安装的必经一步；manifest 通道的更新确认
 * 已含版本信息，不走这里）。官方 id 包在预览前已通过 ed25519 签名硬校验
 * （假包到不了这里），弹窗里直接展示「官方 · 已验签」。
 */

export function InstallPreviewDialog(props: {
  preview: PackPreviewVo;
  busy: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}): React.JSX.Element {
  const tr = useT();
  const p = props.preview;
  const rows: Array<[string, React.ReactNode]> = [
    [tr("settings.sourcePackage.previewType"), kindText(tr, p.kind)],
    [tr("settings.sourcePackage.previewName"), p.name.trim() || kindText(tr, p.kind)],
    [
      tr("settings.sourcePackage.previewVersion"),
      p.versionName.trim() ? `${p.versionName} (code ${p.versionCode})` : `v${p.versionCode}`,
    ],
    [
      tr("settings.sourcePackage.previewPackId"),
      <span key="id" className="font-mono">{p.id}</span>,
    ],
    [
      tr("settings.sourcePackage.previewSource"),
      p.channel === "file"
        ? tr("settings.sourcePackage.previewLocalFile", { reference: p.reference })
        : p.reference || "—",
    ],
  ];
  return (
    <Modal
      open
      onClose={props.onCancel}
      size="sm"
      dismissible={!props.busy}
      className="bg-card/90"
      bodyClassName="p-4"
    >
      <div>
        <div className="text-sm font-medium text-foreground">
          {tr("settings.sourcePackage.installTitle")}
        </div>
        <div className="mt-2 flex flex-col gap-1 text-xs">
          {rows.map(([key, value]) => (
            <div key={key} className="flex gap-2">
              <span className="w-10 shrink-0 text-muted-foreground">{key}</span>
              <span className="min-w-0 flex-1 break-all">{value}</span>
            </div>
          ))}
        </div>
        {p.installedCode > 0 ? (
          <p className="mt-2 text-2xs text-muted-foreground">
            {tr("settings.sourcePackage.replaceInstalled", { code: p.installedCode })}
          </p>
        ) : null}
        {p.signatureVerified ? (
          <div className="mt-2 rounded-lg bg-primary/10 px-3 py-2 text-2xs leading-relaxed text-primary">
            {tr("settings.sourcePackage.signatureOk")}
          </div>
        ) : null}
        <div className="mt-3 flex items-center justify-end gap-2">
          <Button variant="outline" onClick={props.onCancel} disabled={props.busy}>
            {tr("common.cancel")}
          </Button>
          <Button variant="primary" onClick={props.onConfirm} loading={props.busy}>
            {props.busy
              ? tr("settings.sourcePackage.installing")
              : tr("settings.sourcePackage.install")}
          </Button>
        </div>
      </div>
    </Modal>
  );
}

/** 包列表单行：单选启用 + 卸载（确认由页面级共用弹窗负责） */

function PackRow(props: {
  pack: SourcePackVo;
  checked: boolean;
  busy: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onActivate: () => void;
  onDisable?: () => void;
  onUninstall: () => void;
}): React.JSX.Element {
  const tr = useT();
  const { pack } = props;
  const choiceId = useId();
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const name = packDisplayName(pack);
  const kind = kindText(tr, pack.kind);
  const KindIcon = pack.kind === "meta" ? Database : AudioLines;
  const StatusIcon = props.checked ? CircleCheck : Circle;
  const meta = [
    installSourceText(tr, pack.installSource),
    shortUpdateDate(pack.updatedAt),
  ].filter(Boolean).join(" · ");
  const error = lastErrorSummary(pack.lastError);
  const moreLabel = tr("settings.sourcePackage.packActions", { name });
  return (
    <div className="grid min-h-11 grid-cols-[minmax(0,1fr)_auto_1.75rem] items-center gap-x-2 py-1 @min-[30rem]:grid-cols-[minmax(0,1fr)_9rem_5rem_1.75rem]">
      <label
        title={packLabel(pack)}
        className="group flex min-w-0 cursor-pointer items-center gap-2 rounded-md has-focus-visible:ring-2 has-focus-visible:ring-ring has-disabled:cursor-not-allowed"
      >
        <input
          type="radio"
          id={choiceId}
          name={`active-${pack.kind}-pack`}
          aria-label={tr("settings.sourcePackage.enablePackAria", { name: packLabel(pack) })}
          checked={props.checked}
          onChange={props.onActivate}
          disabled={props.busy}
          className="sr-only"
        />
        <span title={kind} className="flex size-7 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground">
          <KindIcon className="size-4" aria-hidden />
        </span>
        <span className="truncate text-sm font-medium text-foreground group-hover:text-primary">{name}</span>
        <span className="max-w-[40%] shrink-0 truncate text-2xs tabular-nums text-muted-foreground">{packVersionLabel(pack)}</span>
        {error && <CircleAlert role="img" aria-label={error} className="size-3.5 shrink-0 text-destructive" />}
      </label>
      <span title={meta} className="hidden truncate text-right text-2xs text-muted-foreground @min-[30rem]:block">{meta}</span>
      <label
        htmlFor={choiceId}
        className={`inline-flex min-h-7 items-center justify-self-end gap-1 whitespace-nowrap text-xs ${
          props.checked ? "text-muted-foreground" : props.busy ? "cursor-not-allowed text-muted-foreground" : "cursor-pointer text-primary hover:underline"
        }`}
      >
        <StatusIcon className={`size-3.5 ${props.checked ? "text-primary" : ""}`} aria-hidden />
        {tr(props.checked ? "settings.sourcePackage.inUse" : "settings.sourcePackage.enable")}
      </label>
      <Popover
        open={props.open}
        onOpenChange={props.onOpenChange}
        trigger={({ open, toggle }) => (
          <IconButton label={moreLabel} size="md" ariaExpanded={open} onClick={(event) => {
            triggerRef.current = event.currentTarget;
            toggle();
          }}>
            <Ellipsis aria-hidden />
          </IconButton>
        )}
      >
        {(close) => (
          <div
            role="group"
            aria-label={moreLabel}
            className="qt-dropdown-scroll absolute top-full right-0 z-20 mt-1 w-60 max-w-[90cqw] rounded-lg border border-border bg-popover p-1.5 text-popover-foreground shadow-raised"
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                event.stopPropagation();
                close();
                triggerRef.current?.focus();
              }
            }}
          >
            <div className="mb-1 border-b border-border px-2 py-1.5 text-2xs text-muted-foreground">
              <p className="break-words font-medium text-foreground">{name}</p>
              <p className="wrap-anywhere">{kind} · {packVersionLabel(pack)} (code {pack.versionCode})</p>
              <p>{meta}</p>
              {error && <p className="wrap-anywhere text-destructive">{tr("settings.sourcePackage.lastError", { message: error })}</p>}
            </div>
            {props.onDisable && (
              <Button
                variant="ghost" size="xs" className="h-auto w-full justify-start py-1.5 text-left whitespace-normal"
                icon={<Power className="size-3.5 shrink-0" aria-hidden />}
                disabled={props.busy} onClick={() => { props.onDisable?.(); close(); triggerRef.current?.focus(); }}
              >
                {tr("settings.sourcePackage.disableDataPack")}
              </Button>
            )}
            <Button
              variant="ghost" size="xs" className="w-full justify-start text-destructive"
              icon={<Trash2 className="size-3.5" aria-hidden />}
              disabled={props.busy}
              onClick={() => {
                props.onUninstall();
                close();
                triggerRef.current?.focus();
              }}
            >
              {tr("settings.sourcePackage.uninstall")}
            </Button>
          </div>
        )}
      </Popover>
    </div>
  );
}

