import { useEffect, useState } from "react";
import { errMsg } from "@/lib/utils";
import { RichText } from "@/lib/richText";
import type { AppUpdateInfo } from "@/types";
import * as ipc from "@/services/ipc";
import { Button, buttonClass, Modal } from "@/components/ui";
import { useUpdateStore } from "@/stores/update";

/**
 * 更新弹窗（§15.3 updateType=1 / isForce=1）：
 * - 发现新版本 → 版本号 + 更新说明 + 文件大小；
 * - 「立即更新」：解析加速直链 → 下载（进度条）→ 校验 → 启动安装器；
 * - 强制更新没有「暂不」；浏览器下载（browserUrl）始终可选。
 * - 应用内自装目前仅 Windows（NSIS 安装器 + /UPDATE 就地覆盖）；Linux/macOS
 *   没有「下载完直接装」的机制，隐藏「立即更新」、只留浏览器下载。
 */
function supportsInAppUpdate(): boolean {
  // 与 Rust 侧 cmd_run_update_installer 的 cfg 门控保持一致
  return typeof navigator !== "undefined" && /Windows/i.test(navigator.userAgent);
}
export function UpdateDialog(): React.JSX.Element | null {
  const info = useUpdateStore((s) => s.info);
  const dismissed = useUpdateStore((s) => s.dismissed);
  if (!info || (dismissed && !isForce(info))) return null;
  return <UpdateContent key={info.versionCode} info={info} />;
}

function UpdateContent({ info }: { info: AppUpdateInfo }): React.JSX.Element {
  const dismiss = useUpdateStore((s) => s.dismiss);
  const [phase, setPhase] = useState<"idle" | "downloading" | "done">("idle");
  const [percent, setPercent] = useState(0);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (phase !== "downloading") return;
    let off: (() => void) | null = null;
    let disposed = false;
    void ipc.onUpdateDownloadProgress((p) => {
      if (!disposed) setPercent(p.percent);
    }).then((u) => {
      if (disposed) u();
      else off = u;
    });
    return () => {
      disposed = true;
      off?.();
    };
  }, [phase]);

  const close = (): void => {
    if (phase !== "downloading" && !isForce(info)) {
      dismiss(phase === "done" ? "installed" : "later");
    }
  };

  // 浏览器下载的落点：优先后端下发的官方下载页 browserUrl，没有才退回 downloadUrl
  // （downloadUrl 由后端按本机 type 1103/1104/1105 分别下发，本身就是本平台的包，
  // 所以退回它不会把 Linux 用户送到 Windows 安装包）。两者都为空时不显示按钮，
  // 避免出现点了没反应的死按钮。
  const browserTarget = info.browserUrl || info.downloadUrl;
  const canBrowserDownload = browserTarget.length > 0;
  const canInstall = supportsInAppUpdate() && info.downloadUrl.length > 0;

  const startDownload = async (): Promise<void> => {
    setPhase("downloading");
    setPercent(0);
    setError(null);
    try {
      // 1) GitHub 直链 → 探测加速节点拼前缀
      const resolved = await ipc.resolveUpdateUrl(info.downloadUrl);
      // 2) 流式下载 + 进度 + MD5/大小校验
      const path = await ipc.downloadUpdateFile(
        resolved.downloadUrl,
        info.md5 || undefined,
        info.fileSize || undefined,
      );
      setPercent(100);
      // 3) 启动安装器（带 /UPDATE 就地覆盖），随后应用自动退出交给安装器
      await ipc.runUpdateInstaller(path);
      setPhase("done");
    } catch (err) {
      setError(errMsg(err));
      setPhase("idle");
    }
  };

  const openBrowser = async (): Promise<void> => {
    if (!canBrowserDownload) return;
    setError(null);
    await ipc.runUpdateBrowser(browserTarget).catch((err: unknown) => setError(errMsg(err)));
  };

  // 底部按钮区走 Modal 的 footer（固定底边、不随正文滚动）。下载中 / 出错 / 已启动
  // 安装器时没有可点的按钮，就不传——否则会留一条空白的按钮栏。
  const footer =
    phase === "idle" ? (
      <>
        {!isForce(info) && (
          <>
            <Button variant="ghost" onClick={() => dismiss("skip")} title="下个版本再提醒，仍可在设置中检查更新">
              跳过此版本
            </Button>
            <Button variant="outline" onClick={close} title="7 天内暂停普通更新提醒，仍可在设置中检查更新">
              暂不更新
            </Button>
          </>
        )}
        {canBrowserDownload && (
          <button
            type="button"
            onClick={() => void openBrowser()}
            className={buttonClass({ variant: "outline" })}
          >
            浏览器下载
          </button>
        )}
        {canInstall && (
          <button
            type="button"
            onClick={() => void startDownload()}
            className={buttonClass({ variant: "primary" })}
          >
            立即更新
          </button>
        )}
      </>
    ) : phase === "done" ? (
      <button type="button" onClick={close} className={buttonClass({ variant: "primary" })}>
        完成
      </button>
    ) : undefined;

  return (
    <Modal
      open
      onClose={close}
      size="wide"
      tone="glass"
      dismissible={false}
      closeOnBackdrop={false}
      title={
        <>
          发现新版本 {info.versionName}
          {isForce(info) && (
            <span className="ml-2 rounded bg-destructive/10 px-2 py-0.5 text-xs text-destructive">
              强制更新
            </span>
          )}
        </>
      }
      footer={footer}
    >
      {/* 更新说明：后端按 HTML 下发（qt-uniappx 的 qt-upgrade-popup 也是 :html），但历史上
          3.0.x 发的是 Markdown（`## 新增` + `- **条目**`），所以两种都要认。
          长度完全不可控 —— 不设「展开全文」，正文直接铺在 Modal 的滚动区里：
          面板被夹在视口内，内容超出就自动纵向滚动，按钮区固定在底部不动。 */}
      {info.versionInfo.trim().length > 0 ? (
        <RichText text={info.versionInfo} markdown />
      ) : (
        <p className="text-sm text-muted-foreground">暂无更新说明</p>
      )}
      {info.fileSize > 0 && (
        <p className="mt-2 text-xs text-muted-foreground">
          安装包大小：{(info.fileSize / 1024 / 1024).toFixed(1)} MB
        </p>
      )}

      {phase === "downloading" && (
        <div className="mt-4">
          <div className="h-1.5 w-full overflow-hidden rounded bg-secondary">
            <div
              className="h-full bg-primary transition-[width] duration-slow ease-soft"
              style={{ width: `${percent}%` }}
            />
          </div>
          <p className="mt-1 text-right text-xs tabular-nums text-muted-foreground">
            {percent}%
          </p>
        </div>
      )}
      {phase === "done" && (
        <p className="mt-4 text-sm text-[var(--primary)]">
          安装器已启动，应用即将自动退出并就地覆盖安装，无需手动卸载。
        </p>
      )}
      {error && <p className="mt-3 text-xs text-destructive">{error}</p>}
      {phase === "idle" && !canBrowserDownload && (
        <p className="mt-3 text-xs text-muted-foreground">
          后端未提供本平台的下载地址，请到官网下载页手动更新。
        </p>
      )}
    </Modal>
  );
}

function isForce(info: AppUpdateInfo): boolean {
  // 后端 isForce 为 Integer 0/1，前端类型已定义为 number
  return info.isForce === 1;
}
