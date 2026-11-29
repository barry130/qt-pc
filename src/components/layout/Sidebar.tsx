import { useEffect, useState } from "react";
import { Link } from "@tanstack/react-router";
import {
  BarChart3,
  ChevronsLeft,
  ChevronsRight,
  Clock,
  Compass,
  Download,
  Antenna,
  House,
  KeyRound,
  ListMusic,
  Mic,
  Music,
  PanelLeftClose,
  PanelLeftOpen,
  Podcast,
  Radio,
  RadioTower,
  Search,
  Settings,
  Sparkles,
} from "lucide-react";
import { useMusicSourceStore } from "@/stores/musicSource";
import { useAppearanceStore } from "@/stores/appearance";
import { useSourceLabel, useSourceSupports, useAnySourceSupports } from "@/stores/sourceRegistry";
import { cn } from "@/lib/utils";
import { migrateLegacyStorageKey } from "@/lib/legacy-storage";
import { useT, type MessageKey } from "@/lib/i18n";
import { avatarUrl, displayName, useAuthStore } from "@/stores/auth";
import { qtresCoverUrl } from "@/lib/lrc";
import { useTitleBarDrag } from "@/hooks/useFramelessWindow";
import { buttonClass, IconButton } from "@/components/ui";

type Item = {
  /** 词条键（B6）：文案在 lib/i18n 里，渲染时才按当前语言取 */
  labelKey: MessageKey;
  to: string;
  icon: React.ComponentType<{ className?: string }>;
  params?: Record<string, string>;
};

/** 已取好文案的导航项（NavLink 只认这个） */
type NavItem = Item & { label: string };

const ONLINE_ITEMS: Item[] = [
  { labelKey: "nav.home", to: "/", icon: Radio },
  // 「每日推荐」与「每日新歌」是两个功能，入口刻意相邻但分开：
  // 每日新歌 = 当前音源的最新流（谁发新歌就有什么）；每日推荐 = 按你自己的播放历史挑的。
  { labelKey: "nav.dailyRecommend", to: "/daily-recommend", icon: Compass },
  { labelKey: "nav.dailyNew", to: "/daily", icon: Clock },
  { labelKey: "nav.playlists", to: "/playlists", icon: ListMusic },
  { labelKey: "nav.charts", to: "/charts", icon: BarChart3 },
];

const MINE_ITEMS: Item[] = [
  // 「我的歌单」与「收藏」已合成一页（/my/playlists），不再分两个入口
  { labelKey: "nav.myPlaylists", to: "/my/playlists", icon: ListMusic },
  // 音源平台管理（合三为一：账号登录、音乐源启用/优先级、聚合搜索都在该页），紧跟我的歌单（用户指定位置）
  { labelKey: "nav.sourceAccounts", to: "/source-accounts", icon: KeyRound },
  // 私人 FM 依赖的是本地画像（收藏/歌单/历史），本地模式一样能用，所以放「我的」组
  { labelKey: "nav.radio", to: "/radio", icon: RadioTower },
  // 播客是本地订阅（RSS），不依赖任何在线音源，同样归「我的」
  { labelKey: "nav.podcast", to: "/podcast", icon: Podcast },
  // 网络广播（LX-FM 模式）：云听官方 + 公网电台 + 央视伴音，独立音路不占音乐队列
  { labelKey: "nav.broadcast", to: "/broadcast", icon: Antenna },
  { labelKey: "nav.library", to: "/library", icon: Music },
  { labelKey: "nav.downloads", to: "/downloads", icon: Download },
  { labelKey: "nav.history", to: "/history", icon: Clock },
  { labelKey: "nav.stats", to: "/stats", icon: BarChart3 },
];

/**
 * 音乐助手单独一组，不混进「在线」也不混进「我的」：
 * 它既依赖在线音源搜索，又产生本机会话历史；挂哪边都会误导。
 * 与移动端「我的 → 音乐助手」是同一个智能体（music_assistant）。
 *
 * 2026-10-24 起这一组对全部用户开放（含未登录）：音乐助手不再需要管理员/专用权限码，
 * 后端 `APP_USER` 角色本来就有 `user:ai:music:use`，前端再按权限显隐只会把入口藏错。
 * 「服务端 AI」模式才是管理员专属，那条闸在设置页与执行层（`isAdmin`），不在入口这里。
 */
const ASSISTANT_ITEMS: Item[] = [{ labelKey: "nav.assistant", to: "/ai-assistant", icon: Sparkles }];

/** 更名前的前缀是 lightlisten.*（见 lib/legacy-storage） */
const COLLAPSE_KEY = "quietmusic.sidebar-collapsed";
migrateLegacyStorageKey(COLLAPSE_KEY);

function readCollapsed(): boolean {
  try {
    return localStorage?.getItem(COLLAPSE_KEY) === "1";
  } catch {
    return false;
  }
}

function writeCollapsed(collapsed: boolean): void {
  try {
    localStorage?.setItem(COLLAPSE_KEY, collapsed ? "1" : "0");
  } catch {
    // 存储不可用时仅本次会话生效
  }
}

export function Sidebar(): React.JSX.Element {
  const [collapsed, setCollapsed] = useState(readCollapsed);
  const codex = useAppearanceStore((state) => state.preference.uiTheme === "codex");
  const session = useAuthStore((state) => state.session);
  const profile = useAuthStore((state) => state.profile);
  const avatar = avatarUrl(profile);
  const avatarSrc = avatar ? qtresCoverUrl(avatar) : null;
  const { ref: headerRef, onDoubleClick } = useTitleBarDrag();
  const activeSourceId = useMusicSourceStore((s) => s.activeSourceId);
  // 有背景图时侧栏底色半透明（见 --sidebar-surface），此时去掉 backdrop-blur-sm：
  // 那层 8px 模糊会把侧栏里的壁纸糊掉，与内容区之间出现一条明显的模糊分界。
  const hasBgImage = useAppearanceStore((s) => s.preference.uiTheme !== "codex" && Boolean(s.preference.bgImage));
  const sourceName = useSourceLabel(activeSourceId);

  // 导航始终保留相同顺序，本地模式和不支持的功能显示禁用态，避免切源时布局跳动。
  // 未声明功能面的旧包仍按支持处理；本地模式单独禁用全部在线入口。
  const isLocal = activeSourceId === "local";
  const supportsDaily = useSourceSupports(activeSourceId, "latest");
  const supportsPlaylists = useSourceSupports(activeSourceId, "playlists");
  // 榜单页内可以切换音源，只要还有其他源支持榜单，在线模式就保留可用入口。
  const supportsCharts = useAnySourceSupports("charts");
  const t = useT();
  const withLabel = (item: Item): NavItem => ({ ...item, label: t(item.labelKey) });
  const onlineItems = ONLINE_ITEMS.map((item) => {
    const nav = withLabel(item);
    let disabledReason: string | undefined;
    if (isLocal) {
      disabledReason = "本地模式下不可用，请切换在线音源";
    } else if (
      (nav.to === "/daily" && !supportsDaily) ||
      (nav.to === "/playlists" && !supportsPlaylists)
    ) {
      disabledReason = `当前音源不支持${nav.label}`;
    } else if (nav.to === "/charts" && !supportsCharts) {
      disabledReason = "当前音源均不支持排行榜";
    }
    return { ...nav, disabledReason };
  });

  useEffect(() => {
    writeCollapsed(collapsed);
  }, [collapsed]);

  return (
    <aside
      className={cn(
        "flex h-full min-h-0 shrink-0 select-none flex-col border-r border-border bg-[color:var(--sidebar-surface)] transition-[width] codex:col-start-1 codex:row-start-1 codex:row-span-3 codex:border-sidebar-border codex:backdrop-blur-none",
        !hasBgImage && "backdrop-blur-sm",
        collapsed ? "w-[64px]" : "w-[208px] codex:w-[200px]",
      )}
    >
      <div
        ref={headerRef}
        onDoubleClick={onDoubleClick}
        className={cn(
          "hidden h-14 shrink-0 items-center codex:flex",
          collapsed ? "justify-center px-2" : "justify-between px-4",
        )}
      >
        {!collapsed && (
          <Link to="/" onDoubleClick={(event) => event.stopPropagation()} className="flex items-center gap-2.5 rounded-md text-sm font-semibold">
            <img src="/app-icon.png" alt="" className="h-6 w-6 rounded-md" draggable={false} />
            <span>轻听</span>
          </Link>
        )}
        <div onDoubleClick={(event) => event.stopPropagation()}>
          <IconButton label={t(collapsed ? "sidebar.expand" : "sidebar.collapse")} size="lg" hover="secondary" onClick={() => setCollapsed((value) => !value)}>
            {collapsed ? <PanelLeftOpen /> : <PanelLeftClose />}
          </IconButton>
        </div>
      </div>
      <div className="hidden shrink-0 px-3 pb-4 codex:block">
        <Link
          to="/search"
          search={{ q: "", type: "song" }}
          aria-label={t("sidebar.search")}
          title={collapsed ? t("sidebar.search") : undefined}
          className={buttonClass({
            variant: "outline",
            size: "md",
            className: cn("w-full gap-2 border-sidebar-border bg-background text-xs", collapsed ? "px-0" : "justify-start px-2.5"),
          })}
        >
          <Search className="h-4 w-4 shrink-0" aria-hidden />
          {!collapsed && (
            <>
              <span className="truncate">{t("sidebar.search")}</span>
              <kbd className="ml-auto shrink-0 text-3xs text-muted-foreground">Ctrl K</kbd>
            </>
          )}
        </Link>
      </div>
      {/* flex-1：导航整体撑满侧边栏高度，折叠按钮跟在「我的」最后一项后面，
          不再单独一节 + 横向隔离线。内容超出时靠 overflow 滚动。 */}
      <div
        className={cn(
          "flex min-h-0 flex-1 flex-col overflow-y-auto px-3 py-4 codex:py-0",
          collapsed && "px-1 [scrollbar-gutter:stable_both-edges]",
        )}
      >
        {codex ? (
          <>
            <NavGroup title={t("sidebar.group.listen")} collapsed={collapsed}>
              {onlineItems.filter((item) => item.to === "/").map((item) => (
                <NavLink key={item.to} item={{ ...item, icon: House }} collapsed={collapsed} disabledReason={item.disabledReason} />
              ))}
              {MINE_ITEMS.filter((item) => ["/radio", "/broadcast", "/podcast"].includes(item.to)).map(withLabel).map((item) => (
                <NavLink key={item.to} item={item} collapsed={collapsed} />
              ))}
              <NavLink item={withLabel({ labelKey: "recognition.title", to: "/recognition", icon: Mic })} collapsed={collapsed} />
            </NavGroup>
            <NavGroup title={t("sidebar.group.discover")} collapsed={collapsed}>
              {onlineItems.filter((item) => item.to !== "/").map((item) => (
                <NavLink key={item.to} item={item} collapsed={collapsed} disabledReason={item.disabledReason} />
              ))}
            </NavGroup>
            <NavGroup title={t("sidebar.group.library")} collapsed={collapsed}>
              {MINE_ITEMS.filter((item) => !["/radio", "/broadcast", "/podcast", "/source-accounts"].includes(item.to)).map(withLabel).map((item) => (
                <NavLink key={item.to} item={item} collapsed={collapsed} />
              ))}
            </NavGroup>
            <NavGroup title={t("sidebar.group.assistant")} collapsed={collapsed}>
              {ASSISTANT_ITEMS.map(withLabel).map((item) => (
                <NavLink key={item.to} item={item} collapsed={collapsed} />
              ))}
            </NavGroup>
          </>
        ) : (
          <>
            <NavGroup
              title={
                isLocal
                  ? t("sidebar.group.onlineUnavailable")
                  : t("sidebar.group.online", { source: sourceName })
              }
              collapsed={collapsed}
            >
              {onlineItems.map((item) => (
                <NavLink key={item.to} item={item} collapsed={collapsed} disabledReason={item.disabledReason} />
              ))}
            </NavGroup>
            <NavGroup title={t("sidebar.group.mine")} collapsed={collapsed}>
              {MINE_ITEMS.map(withLabel).map((item) => (
                <NavLink key={item.to} item={item} collapsed={collapsed} />
              ))}
            </NavGroup>
            <NavGroup title={t("sidebar.group.assistant")} collapsed={collapsed}>
              {ASSISTANT_ITEMS.map(withLabel).map((item) => (
                <NavLink key={item.to} item={item} collapsed={collapsed} />
              ))}
            </NavGroup>
          </>
        )}
        <button
          type="button"
          onClick={() => setCollapsed((c) => !c)}
          aria-label={collapsed ? t("sidebar.expand") : t("sidebar.collapse")}
          className={cn(
            "mt-1 flex w-full items-center gap-3 rounded-md px-2 py-1.5 text-sm text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground codex:hidden",
            collapsed && "justify-center px-0",
          )}
        >
          {collapsed ? (
            <ChevronsRight className="h-4 w-4 shrink-0" />
          ) : (
            <>
              <ChevronsLeft className="h-4 w-4 shrink-0" />
              <span>折叠</span>
            </>
          )}
        </button>
      </div>
      {codex && (
        <div className="shrink-0 border-t border-sidebar-border px-3 py-2">
          <NavLink item={withLabel({ labelKey: "nav.sourceAccounts", to: "/source-accounts", icon: KeyRound })} collapsed={collapsed} />
          <NavLink item={withLabel({ labelKey: "settings.title", to: "/settings/$section", params: { section: "general" }, icon: Settings })} collapsed={collapsed} />
          <Link
            to={session ? "/profile" : "/login"}
            aria-label={session ? t("sidebar.account") : t("sidebar.login")}
            title={session ? displayName(profile, t("sidebar.account")) : t("sidebar.login")}
            className={cn("mt-1 flex min-h-11 items-center gap-2.5 rounded-lg px-2 py-2 text-xs transition-colors hover:bg-sidebar-accent", collapsed && "justify-center px-0")}
          >
            <img src={avatarSrc ?? "/app-icon.png"} alt="" className="h-7 w-7 shrink-0 rounded-full object-cover" draggable={false} />
            {!collapsed && <span className="truncate font-medium">{session ? displayName(profile, t("sidebar.account")) : t("sidebar.login")}</span>}
          </Link>
        </div>
      )}
    </aside>
  );
}

function NavGroup(props: {
  title: string;
  collapsed: boolean;
  action?: React.ReactNode;
  children: React.ReactNode;
}): React.JSX.Element {
  if (props.collapsed) {
    return <div className="mb-3 border-b border-border pb-3 last:border-b-0">{props.children}</div>;
  }
  return (
    <div className="mb-5 codex:mb-4">
      <div className="mb-2 flex items-center justify-between px-2.5 codex:mb-1.5">
        <span className="text-2xs font-medium text-muted-foreground">
          {props.title}
        </span>
        {props.action}
      </div>
      <div className="flex flex-col gap-0.5">{props.children}</div>
    </div>
  );
}

function NavLink(props: { item: NavItem; collapsed: boolean; disabledReason?: string }): React.JSX.Element {
  const { item, collapsed, disabledReason } = props;
  const Icon = item.icon;
  const className = cn(
    "flex min-h-10 items-center gap-3 rounded-lg px-2.5 py-2 text-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset codex:min-h-8 codex:gap-2.5 codex:py-1.5 codex:text-xs",
    collapsed && "justify-center px-0",
  );
  if (disabledReason) {
    return (
      <span
        role="link"
        aria-disabled="true"
        aria-label={`${item.label}（不可用）：${disabledReason}`}
        title={`${item.label} · ${disabledReason}`}
        className={cn(className, "cursor-not-allowed text-muted-foreground/55")}
      >
        <Icon className="h-4 w-4 shrink-0" aria-hidden />
        {!collapsed && (
          <>
            <span className="truncate">{item.label}</span>
            <span aria-hidden className="ml-auto shrink-0 text-3xs">不可用</span>
          </>
        )}
      </span>
    );
  }
  return (
    <Link
      to={item.to}
      params={item.params}
      // 选中态用主色轻量 tint（浅底胶囊）而非实心主色：侧边栏是常驻区，
      // 实心靛蓝视觉权重过大，会让主色稀释到每屏多处；
      // hover 类挂在 inactiveProps 上，避免 hover 灰底盖过选中态的主色 tint
      activeProps={{ className: "bg-primary/10 text-primary font-medium codex:bg-sidebar-accent codex:text-sidebar-accent-foreground" }}
      inactiveProps={{
        className: "text-foreground/80 hover:bg-secondary/60 hover:text-foreground",
      }}
      activeOptions={{ exact: item.to === "/" }}
      title={collapsed ? item.label : undefined}
      className={className}
    >
      <Icon className="h-4 w-4 shrink-0" />
      {!collapsed && <span className="truncate">{item.label}</span>}
    </Link>
  );
}
