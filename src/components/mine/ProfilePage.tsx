import { useEffect, useState } from "react";
import { useNavigate } from "@tanstack/react-router";
import {
  ChevronRight,
  Download,
  ListMusic,
  LogOut,
  MessageSquareText,
  Music,
  UserRound,
} from "lucide-react";
import { avatarUrl, displayName, useAuthStore } from "@/stores/auth";
import { qtresCoverUrl } from "@/lib/lrc";
import * as ipc from "@/services/ipc";

/**
 * 个人中心（路由 /profile，DESIGN §5.3）。
 *
 * 表面语言跟全站一致：正文用实底卡片 + 极淡品牌色渐变（同首页 hero 卡），
 * 玻璃态只留给标题栏 / 播放条 / 弹层这类「浮在内容之上」的层。
 * 资料卡下面是三格本地统计与常用入口卡片网格，颜色全部走语义令牌。
 *
 * 未登录时同一张卡给登录入口；已登录显示账号与退出。
 * 登录依赖 Astral 后端，未启动也不影响统计与下面的本地功能入口。
 */
const LINKS = [
  {
    label: "我的收藏",
    hint: "自建与收藏的歌单",
    to: "/my/playlists",
    icon: ListMusic,
  },
  { label: "本地音乐", hint: "扫描本机音频文件", to: "/library", icon: Music },
  { label: "下载管理", hint: "离线缓存的歌曲", to: "/downloads", icon: Download },
  { label: "意见反馈", hint: "问题与建议", to: "/feedback", icon: MessageSquareText },
] as const;

export function ProfilePage(): React.JSX.Element {
  const navigate = useNavigate();
  const session = useAuthStore((s) => s.session);
  const profile = useAuthStore((s) => s.profile);
  const logout = useAuthStore((s) => s.logout);
  const [busy, setBusy] = useState(false);
  const [stats, setStats] = useState({ playlists: 0, tracks: 0, downloads: 0 });

  // 三格统计都是本地库查询，与登录态无关；任一失败就当 0，不打断页面
  useEffect(() => {
    let alive = true;
    void (async () => {
      const [playlists, tracks, downloads] = await Promise.all([
        ipc.listMyPlaylists().catch(() => []),
        ipc.getLocalTracks().catch(() => []),
        ipc.listDownloads().catch(() => []),
      ]);
      if (!alive) return;
      setStats({
        playlists: Array.isArray(playlists) ? playlists.length : 0,
        tracks: Array.isArray(tracks) ? tracks.length : 0,
        downloads: Array.isArray(downloads) ? downloads.length : 0,
      });
    })();
    return () => {
      alive = false;
    };
  }, []);

  const doLogout = async (): Promise<void> => {
    setBusy(true);
    try {
      await logout();
    } finally {
      setBusy(false);
    }
  };

  const avatar = avatarUrl(profile);
  const avatarSrc = avatar ? qtresCoverUrl(avatar) : null;
  // 昵称优先、其次用户名；都不给就中性称呼（不出现「已登录」字样）
  const name = session ? displayName(profile, "") || "轻听用户" : "未登录";
  const account = session ? subLine(profile) : "登录后可同步收藏、消息与反馈";

  return (
    <div className="h-full min-w-0 overflow-y-auto">
      <div className="px-6 pb-2 pt-3.5">
        <section className="rounded-xl border border-border/55 bg-foreground/[0.02] p-5 dark:bg-foreground/[0.035] codex:border-border/60 codex:bg-card">
          <div className="relative flex items-center gap-4">
            {/* 头像：真实头像优先，拿不到回退应用 logo（与标题栏口径一致） */}
            <div className="shrink-0 rounded-full ring-1 ring-border">
              <div className="flex h-16 w-16 items-center justify-center overflow-hidden rounded-full bg-secondary">
                <img
                  src={avatarSrc ?? "/static/icon/xxxhdpi.png"}
                  alt=""
                  className="h-full w-full object-cover"
                  draggable={false}
                />
              </div>
            </div>

            <div className="min-w-0 flex-1">
              <div className="truncate text-2xl font-semibold tracking-tight">
                {name}
              </div>
              <div className="mt-1 flex items-center gap-1.5 text-xs text-muted-foreground">
                {session && (
                  <span className="inline-block h-1.5 w-1.5 shrink-0 rounded-full bg-primary" />
                )}
                <span className="truncate">{account}</span>
              </div>
            </div>

            {session ? (
              <button
                type="button"
                onClick={() => void doLogout()}
                disabled={busy}
                className="flex h-8 shrink-0 cursor-pointer items-center gap-1.5 rounded-lg border border-border px-3 text-xs text-muted-foreground transition-colors hover:border-destructive/40 hover:bg-destructive/10 hover:text-destructive disabled:cursor-not-allowed disabled:opacity-50"
              >
                <LogOut className="h-3.5 w-3.5" />
                {busy ? "退出中…" : "退出登录"}
              </button>
            ) : (
              <button
                type="button"
                onClick={() => void navigate({ to: "/login" })}
                className="h-8 shrink-0 cursor-pointer rounded-lg bg-primary px-4 text-xs font-medium text-primary-foreground transition-opacity hover:opacity-90"
              >
                登录 / 注册
              </button>
            )}
          </div>

          {/* 本地统计：登录与否都能看 */}
          <div className="mt-6 grid grid-cols-3 divide-x divide-border/60 border-t border-border/60 pt-5">
            <Stat label="歌单" value={stats.playlists} />
            <Stat label="本地歌曲" value={stats.tracks} />
            <Stat label="已下载" value={stats.downloads} />
          </div>

          {/* 编辑资料入口：只在登录后出现（未登录时没有可改的资料） */}
          {session ? (
            <button
              type="button"
              onClick={() => void navigate({ to: "/profile/edit" })}
              className="group mt-4 flex w-full cursor-pointer items-center gap-3 rounded-lg bg-secondary/50 px-3 py-3 text-left transition-colors hover:bg-secondary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <UserRound className="h-4 w-4 shrink-0 text-primary" />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-sm font-medium">编辑资料</span>
                <span className="block truncate text-2xs text-muted-foreground">
                  昵称、邮箱与密码
                </span>
              </span>
              <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground transition-colors group-hover:text-primary" />
            </button>
          ) : null}
        </section>
      </div>

      <section className="px-6 py-4">
        <h2 className="mb-3 text-base font-semibold">
          常用
        </h2>
        <div className="grid gap-3 @min-[36rem]/workspace:grid-cols-2">
          {LINKS.map((item) => {
            const Icon = item.icon;
            return (
              <button
                key={item.to}
                type="button"
                onClick={() => void navigate({ to: item.to })}
                className="group flex cursor-pointer items-center gap-3 rounded-xl border border-border/55 bg-foreground/[0.02] p-4 text-left transition-colors hover:bg-foreground/[0.045] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring dark:bg-foreground/[0.035] dark:hover:bg-foreground/[0.06] codex:border-border/60 codex:bg-card codex:hover:bg-secondary"
              >
                <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-secondary text-muted-foreground">
                  <Icon className="h-4 w-4" />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm font-medium">
                    {item.label}
                  </span>
                  <span className="block truncate text-2xs text-muted-foreground">
                    {item.hint}
                  </span>
                </span>
                <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground transition-colors group-hover:text-primary" />
              </button>
            );
          })}
        </div>
      </section>
    </div>
  );
}

function Stat(props: { label: string; value: number }): React.JSX.Element {
  return (
    <div className="px-4 first:pl-0">
      <div className="text-lg font-semibold tabular-nums leading-tight">
        {props.value}
      </div>
      <div className="mt-0.5 truncate text-2xs text-muted-foreground">
        {props.label}
      </div>
    </div>
  );
}

/** 账号副标题：邮箱 / 手机，拿不到就给中性说明（不重复展示名，也不写「已登录」） */
function subLine(profile: Record<string, unknown> | null): string {
  const keys = ["email", "mobile", "phone"];
  const user = profile?.user as Record<string, unknown> | null | undefined;
  for (const source of [profile, user]) {
    if (!source) continue;
    for (const key of keys) {
      const v = source[key];
      if (typeof v === "string" && v.trim()) return v.trim();
    }
  }
  return "轻听账号";
}
