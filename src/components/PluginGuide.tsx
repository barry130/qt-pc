import { useCallback, useEffect, useRef, useState } from "react";
import { useLocation, useNavigate } from "@tanstack/react-router";
import { useListPreferences } from "@/stores/listPreferences";
import { Database, Settings2, PackageOpen, X } from "lucide-react";
import { Button, IconButton, Modal } from "@/components/ui";
import { useSourceUpdateStore } from "@/stores/source-update";
import { getSourceState } from "@/source-scripts/source-update";
import { useTauriEvent } from "@/hooks/useTauriEvent";
import { SOURCE_PLUGINS_CHANGED_EVENT } from "@/services/ipc";
import { disclaimerVisible, useDisclaimerStore } from "@/stores/disclaimer";
import { packageContinuation, usePackageContinuation } from "@/stores/packageContinuation";
import { usePlayerStore } from "@/stores/player";
import { useAuthStore } from "@/stores/auth";
import type { Track } from "@/types";

export function PluginGuide(): React.JSX.Element | null {
  const pathname = useLocation().pathname;
  const navigate = useNavigate();
  /** undefined = 还没读到本地状态（首帧不弹，避免闪烁） */
  const [empty, setEmpty] = useState<boolean>();
  const [legacy, setLegacy] = useState(false);
  const [pendingUpgrade, setPendingUpgrade] = useState(false);
  const migration = useSourceUpdateStore(store => store.migration);
  /** 本会话已主动关闭（重启应用后重新引导） */
  const [dismissed, setDismissed] = useState(false);
  /** 首次启动的免责声明正在展示时，本引导让位 */
  const disclaimerOpen = useDisclaimerStore(disclaimerVisible);

  const refresh = useCallback(async () => {
    try {
      const state = await getSourceState();
      setEmpty(!state.plugins.some(slot => slot.enabled && !slot.locked && slot.manifest.format !== "lx"));
      setLegacy(state.legacyDetected);
      setPendingUpgrade(!!state.legacyPending?.length);
    } catch {
      // 读不到状态保持 undefined（不弹也不误关）
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useTauriEvent(SOURCE_PLUGINS_CHANGED_EVENT, () => void refresh());

  const goSettings = (): void => {
    // 引导是全局浮层：进设置页即让位，装好后经事件自动闭环
    setDismissed(true);
    void navigate({
      to: "/settings/$section",
      params: { section: "source-package" },
    });
  };

  // 首次启动引导（/onboarding）进行中不弹，避免两场引导叠在一起
  const hidden = useListPreferences((prefs) => prefs.hideGuide);
  if (pathname !== "/" || hidden) return null;
  if (disclaimerOpen || dismissed || !empty) return null;
  if (pendingUpgrade && migration !== "incomplete") return null;

  return (
    <Modal
      open
      onClose={() => setDismissed(true)}
      size="md"
      dismissible={false}
      closeOnBackdrop={false}
      backdropClassName="bg-background/80 backdrop-blur-sm"
      className="bg-card/90"
      bodyClassName="flex flex-col gap-5 p-7"
    >
      <div className="flex flex-col gap-5">
        <div className="flex items-center gap-3">
          <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-primary/10">
            <Database className="h-5 w-5 text-primary" />
          </span>
          <div className="flex-1">
            <h2 className="text-base font-semibold">{legacy ? "继续迁移音乐平台" : "选择你使用的音乐平台"}</h2>
            <p className="text-xs text-muted-foreground">搜索 · 歌单 · 歌词 · 播放</p>
          </div>
        </div>
        <p className="text-sm leading-relaxed text-muted-foreground">
          {legacy ? "原有歌单、收藏和账号设置已保留。请在插件中心查看进度，联网后可继续安装，也可以从文件导入。"
            : "每个平台单独安装，可以调整播放线路和换源顺序。只听本地音乐可以跳过。"}
        </p>

        <div className="flex flex-col gap-2">
          <Button
            size="lg"
            shape="block"
            onClick={goSettings}
            icon={<Settings2 className="h-4 w-4" />}
          >
            打开插件中心
          </Button>
          <Button
            variant="ghost"
            shape="block"
            onClick={() => setDismissed(true)}
            className="text-muted-foreground"
          >
            暂不安装（仅使用本地音乐，下次启动会再次提醒）
          </Button>
          <Button variant="ghost" onClick={() => useListPreferences.setState({ hideGuide: true })}>不再提醒</Button>
        </div>
      </div>
    </Modal>
  );
}

export function MissingPluginPrompt(): React.JSX.Element | null {
  const navigate = useNavigate();
  const [target, setTarget] = useState<ReturnType<typeof packageContinuation> | null>(null);
  const timer = useRef<number | null>(null);
  const current = usePlayerStore(() => target?.valid());
  const sameAccount = useAuthStore(() => target?.valid());

  useEffect(() => {
    const onMissing = (event: Event): void => {
      const track = (event as CustomEvent<Track>).detail;
      const preparing = usePlayerStore.getState().preparingTrack;
      if (!preparing || !track || preparing.id !== track.id || preparing.platform !== track.platform) return;
      setTarget(packageContinuation({ track: preparing }));
      if (timer.current !== null) window.clearTimeout(timer.current);
      // 自动消失：提示不打断用户手头的操作（切歌/继续听本地音乐）
      timer.current = window.setTimeout(() => setTarget(null), 10_000);
    };
    window.addEventListener("qt-plugin-missing", onMissing);
    return () => {
      window.removeEventListener("qt-plugin-missing", onMissing);
      if (timer.current !== null) window.clearTimeout(timer.current);
    };
  }, []);

  if (!target || !current || !sameAccount) return null;
  return (
    <div className="fixed bottom-24 left-1/2 z-50 -translate-x-1/2">
      <div className="flex items-center gap-3 rounded-xl border border-border bg-card/90 px-4 py-3 shadow-raised backdrop-blur-xl">
        <PackageOpen className="h-4 w-4 shrink-0 text-primary" />
        <div className="text-xs leading-relaxed text-muted-foreground">
          请安装或启用这首歌对应的平台插件
        </div>
        <Button
          variant="primary"
          onClick={() => {
            setTarget(null);
            if (!target.valid()) return;
            usePackageContinuation.setState({ pending: target });
            void navigate({
              to: "/settings/$section",
              params: { section: "source-package" },
            });
          }}
        >
          去安装
        </Button>
        <IconButton
          label="关闭提示"
          onClick={() => setTarget(null)}
        >
          <X className="h-3.5 w-3.5" />
        </IconButton>
      </div>
    </div>
  );
}
