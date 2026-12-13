import { useEffect, useRef, useState } from "react";
import { useNavigate } from "@tanstack/react-router";
import { PackageOpen, X } from "lucide-react";
import { Button, IconButton } from "@/components/ui";
import { packageContinuation, usePackageContinuation } from "@/stores/packageContinuation";
import { usePlayerStore } from "@/stores/player";
import { useAuthStore } from "@/stores/auth";
import type { Track } from "@/types";

/**
 * 「未安装播放音源包」播放时提示（双音源包架构）。
 *
 * 在线取链需要播放音源包（高风险，不随应用分发）；resolvePlayUrl 识别到
 * 数据包的缺包错误后会派发 window 事件 `qt-play-pack-missing`，这里弹
 * 一条可操作提示——只提示「需要安装」并跳转到 设置 → 音源包（提示里不带
 * 任何下载链接，安装动作完全由用户发起）。
 */
export function PlayPackPrompt(): React.JSX.Element | null {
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
    window.addEventListener("qt-play-pack-missing", onMissing);
    return () => {
      window.removeEventListener("qt-play-pack-missing", onMissing);
      if (timer.current !== null) window.clearTimeout(timer.current);
    };
  }, []);

  if (!target || !current || !sameAccount) return null;
  return (
    <div className="fixed bottom-24 left-1/2 z-50 -translate-x-1/2">
      <div className="flex items-center gap-3 rounded-xl border border-border bg-card/90 px-4 py-3 shadow-raised backdrop-blur-xl">
        <PackageOpen className="h-4 w-4 shrink-0 text-primary" />
        <div className="text-xs leading-relaxed text-muted-foreground">
          在线播放需要播放音源包（应用未内置，需自行安装）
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
