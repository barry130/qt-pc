import { useEffect } from "react";
import { useRouter } from "@tanstack/react-router";
import { Check, ChevronDown } from "lucide-react";
import { useMusicSourceStore } from "@/stores/musicSource";
import { useSourceRegistryStore, useSourceLabel } from "@/stores/sourceRegistry";
import { Popover } from "@/components/common/Popover";
import { Button } from "@/components/ui";
import { cn } from "@/lib/utils";

/**
 * 标题栏音源切换器（DESIGN §6.2）——音源全局状态的唯一入口。
 * 选项清单来自音源插件注册表（stores/sourceRegistry.ts），本端不内置音源列表；
 * 注册表未加载完成前列表为空，当前项展示名兜底「未知」。
 *
 * **切换不整页重载**（2026-10-06：同日早先的 `location.reload()` 方案撤掉）。
 * reload 把每次切源变成一次「前端冷启动」：公告（astral_active_messages）、
 * 登录态恢复、更新检查等 astral 通道全部重打一遍，公告弹窗也跟着每次切源
 * 重新弹出——用户明确要求 astral 部分只在启动时加载，切源只刷新第三方
 * 音源数据。改为响应式重拉：依赖 activeSourceId 的页面自己重取——
 * 发现/每日新歌/歌单广场/榜单四个常驻页都把它写进了数据 effect 依赖
 * （音源插件装卸另有 generation 世代驱动），搜索页的 run callback 随 id 变化
 * 触发 URL effect 重搜当前词；本地页、播放队列与正在播的曲目不受影响
 * （曲目的 platform 是它自己的属性，跨源播放本就合法）。历史包袱（每源
 * 能力快照、请求结果就地转换）都按源隔离，reload 并不能额外「收干净」。
 */

export function MusicSourceSwitcher(): React.JSX.Element {
  const router = useRouter();
  const activeSourceId = useMusicSourceStore((s) => s.activeSourceId);
  const setActiveSource = useMusicSourceStore((s) => s.setActiveSource);
  const sources = useSourceRegistryStore((s) => s.sources);
  const ensureRegistry = useSourceRegistryStore((s) => s.ensure);
  const activeLabel = useSourceLabel(activeSourceId);

  useEffect(() => {
    void ensureRegistry();
  }, [ensureRegistry]);

  /** 切源：只改全局状态，各页按 activeSourceId / generation 依赖自己重取（见文件头注释）。 */
  const applySource = (id: string): void => {
    setActiveSource(id as Parameters<typeof setActiveSource>[0]);
    if (id === "local" && ["/daily", "/daily-recommend", "/charts", "/playlists"].includes(router.state.location.pathname)) {
      void router.navigate({ to: "/", replace: true });
    }
  };

  return (
    <Popover
      className="relative min-w-0 max-w-28 @min-[48rem]/titlebar:max-w-44"
      trigger={(t) => (
        <Button
          aria-label="切换音源"
          title={`音源：${activeLabel}`}
          aria-haspopup="listbox"
          aria-expanded={t.open}
          onClick={t.toggle}
          // 标题栏里的次级入口不铺底，与无描边的搜索框同一层级；悬停 / 展开时才浮出浅底
          className={cn(
            "max-w-full bg-transparent px-2 hover:bg-foreground/[0.06] codex:hover:bg-accent",
            t.open && "bg-foreground/[0.06] codex:bg-accent",
          )}
        >
          <span className="truncate"><span className="hidden @min-[48rem]/titlebar:inline">音源：</span>{activeLabel}</span>
          <ChevronDown className="h-3 w-3 shrink-0 opacity-60" />
        </Button>
      )}
    >
      {(close) => (
        <ul
          role="listbox"
          // 语义令牌：写死 bg-white/70 dark:bg-black/40 会在换肤 / 深浅切换时脱节。
          // 透明度也别太靠页：80% 会让下面的内容明显透上来
          className="qt-dropdown-scroll absolute left-1/2 top-full z-50 mt-1 w-36 -translate-x-1/2 rounded-xl border border-border bg-popover/95 p-1 shadow-raised backdrop-blur-xl codex:bg-popover codex:backdrop-blur-none"
        >
          {sources.length === 0 && (
            <li className="px-3 py-1.5 text-xs text-muted-foreground">音源插件未就绪</li>
          )}
          {[...sources.filter((source) => source.id !== "local"), { id: "local", name: "本地音乐" }].map((s) => (
            <li key={s.id}>
              <Button
                variant="choice"
                selected={s.id === activeSourceId}
                role="option"
                aria-selected={s.id === activeSourceId}
                onClick={() => {
                  close();
                  if (s.id === activeSourceId) return;
                  applySource(s.id);
                }}
                className="w-full justify-between gap-2"
              >
                <span className="min-w-0 flex-1 truncate text-left">{s.name}</span>
                {s.id === activeSourceId && (
                  <Check className="h-3.5 w-3.5 shrink-0" aria-hidden />
                )}
              </Button>
            </li>
          ))}
        </ul>
      )}
    </Popover>
  );
}
