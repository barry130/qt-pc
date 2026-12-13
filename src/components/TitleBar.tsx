import { ArrowLeft, Palette, Search, Settings } from "lucide-react";
import { Link, useRouter, useNavigate } from "@tanstack/react-router";
import { useTitleBarDrag } from "@/hooks/useFramelessWindow";
import { WindowControls } from "@/components/WindowControls";
import { MusicSourceSwitcher } from "@/components/music-source/MusicSourceSwitcher";
import { SongRecognitionButton } from "@/components/player/SongRecognitionButton";
import { LiveCaptionsTrigger } from "@/components/player/LiveCaptionsButton";
import { useHint } from "@/components/common/Hint";
import { MessagesPopover } from "@/components/mine/MessagesPopover";
import { avatarUrl, displayName, useAuthStore } from "@/stores/auth";
import { qtresCoverUrl } from "@/lib/lrc";
import { songSearchDestination } from "@/lib/search-params";
import { useMusicSourceStore } from "@/stores/musicSource";

/**
 * 自定义标题栏（DESIGN §5.3）：
 * - 拖动区（按下即 startDragging）+ 双击最大化
 * - 返回 / 搜索入口（点击打开独立的搜索页）/ 音源切换器 / 账号·通知·设置·皮肤 / 窗口控制
 * - Logo 不在这里：默认主题与 Codex 都放在侧栏顶部，与标题栏同一行（见 Sidebar）
 * - 按钮区 stopPropagation 防止误触发拖动
 */
export function TitleBar(): React.JSX.Element {
  const { ref, onDoubleClick } = useTitleBarDrag();
  const navigate = useNavigate();
  const router = useRouter();
  const session = useAuthStore((s) => s.session);
  const profile = useAuthStore((s) => s.profile);
  const local = useMusicSourceStore((store) => store.activeSourceId === "local");
  // 头像地址：CSP 不放开外部域名，远程头像经 qtres 代理（Rust 代取）加载
  const avatar = avatarUrl(profile);
  const avatarSrc = avatar ? qtresCoverUrl(avatar) : null;

  /**
   * 标题栏不再自己收关键词：搜索是一个**独立页面**（/search，含搜索历史 /
   * 热门搜索 / 热门歌单 / 结果页签），标题栏只做「打开它」的入口。
   *
   * 为什么不做成「标题栏输入 + 回车跳结果页」：那样输入框要重复实现一遍联想、
   * 清空、防抖，而落地页（历史 + 热搜）只有整页才有地方摆 —— 用户点开搜索
   * 却看到一张空列表，等于每次都在盲搜。
   */
  // 两个圆形/方块图标按钮走自绘 tooltip：悬停 380ms 即出，深色皮肤下不再是系统白框
  const backHint = useHint("返回上一步");
  const settingsHint = useHint("设置");
  const skinHint = useHint("皮肤");
  const goSearch = (): void => {
    void navigate(songSearchDestination(local));
  };

  return (
    <div
      ref={ref}
      onDoubleClick={onDoubleClick}
      // relative + z-20 不能省：内容区里有 `relative z-10` 的层，标题栏不高过它的话，
      // 音源切换的下拉（z-50，关在标题栏自己的层叠上下文里）会被内容整个盖住，
      // 表现就是「点了没反应」。
      // 标题栏自身不铺底色：默认主题落在 AppShell 的外框底色上（与侧栏、播放坞同一层），
      // Codex 本来就是透明。
      className="@container/titlebar relative z-20 col-span-1 col-start-2 row-start-1 flex h-11 min-w-0 shrink-0 select-none items-center justify-between codex:h-14"
    >
      {/* 左：返回 + 全局搜索入口 + 识曲 / 字幕 / 音源切换。
          左沿留 pl-5：返回键的图标与下方内容画布里的页面标题左沿对齐 */}
      <div className="flex h-full min-w-0 flex-1 items-center gap-1 px-2 @min-[48rem]/titlebar:gap-2 @min-[48rem]/titlebar:pl-5 @min-[48rem]/titlebar:pr-3 codex:gap-1 codex:pr-2">
        {/* 返回：路由用的是 memory history，必须走 router.history（window.history 无效） */}
        <button
          type="button"
          onClick={() => router.history.back()}
          {...backHint.hintProps}
          aria-label="返回上一步"
          onMouseDown={(e) => e.stopPropagation()}
          onDoubleClick={(e) => e.stopPropagation()}
          className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-foreground/80 transition-colors hover:bg-foreground/[0.06] hover:text-foreground codex:rounded-lg codex:hover:bg-secondary"
        >
          <ArrowLeft className="h-4 w-4" />
        </button>
        {backHint.hintLayer}
        <button
          type="button"
          onClick={goSearch}
          title={local ? "搜索本地歌曲、歌手、专辑或文件名" : "搜索歌曲、歌手、专辑或歌单"}
          aria-label="搜索"
          onMouseDown={(e) => e.stopPropagation()}
          onDoubleClick={(e) => e.stopPropagation()}
          className="flex h-8 min-w-8 max-w-80 flex-1 items-center gap-2 rounded-lg bg-foreground/[0.05] px-2 text-xs text-muted-foreground transition-colors duration-fast hover:bg-foreground/[0.08] hover:text-foreground @min-[48rem]/titlebar:px-3 codex:hidden"
        >
          <Search className="h-3.5 w-3.5 shrink-0" aria-hidden />
          <span className="truncate">{local ? "搜索本地歌曲 / 歌手 / 专辑 / 文件名" : "搜索歌曲 / 歌手 / 专辑 / 歌单"}</span>
        </button>
        <div className="codex:order-2 codex:ml-auto" onMouseDown={(e) => e.stopPropagation()} onDoubleClick={(e) => e.stopPropagation()}>
          <SongRecognitionButton />
        </div>
        <div className="codex:order-3" onMouseDown={(e) => e.stopPropagation()} onDoubleClick={(e) => e.stopPropagation()}>
          <LiveCaptionsTrigger />
        </div>
        <MusicSourceSwitcher />
      </div>

      {/* 右：账号 / 通知 / 设置 / 皮肤 + 窗口控制
          （顺序按用户 2026-10-31 要求：头像在最内、窗口控制贴右沿） */}
      <div className="flex h-full shrink-0 items-stretch">
        <Link
          to={session ? "/profile" : "/login"}
          title={session ? displayName(profile, "账号") : "登录"}
          aria-label={session ? "个人中心" : "登录"}
          onMouseDown={(e) => e.stopPropagation()}
          onDoubleClick={(e) => e.stopPropagation()}
          className="mx-1 flex h-8 w-9 items-center justify-center self-center rounded-md transition-colors hover:bg-foreground/[0.06] codex:hidden"
        >
          {/* 真实头像优先，拿不到（未登录/无头像字段/代理转换失败）回退应用 logo */}
          <img
            src={avatarSrc ?? "/static/icon/xxxhdpi.png"}
            alt=""
            className="h-5 w-5 rounded-full object-cover"
            draggable={false}
          />
        </Link>
        <MessagesPopover />
        <Link
          to="/settings/$section"
          params={{ section: "general" }}
          {...settingsHint.hintProps}
          aria-label="设置"
          onMouseDown={(e) => e.stopPropagation()}
          onDoubleClick={(e) => e.stopPropagation()}
          // 圆角小块 hover，与中间返回键的圆形 hover 同一形状语言；
          // 窗口控制仍是贴边全高矩形（Windows 惯例，命中区到窗沿）
          className="mx-1 flex h-8 w-9 items-center justify-center self-center rounded-md text-foreground/80 transition-colors hover:bg-foreground/[0.06] hover:text-foreground codex:hidden"
        >
          <Settings className="h-4 w-4" />
        </Link>
        {settingsHint.hintLayer}
        {/* 皮肤：原先藏在「设置 → 外观」两跳之后，换肤是高频操作，直接给一级入口 */}
        <Link
          to="/appearance"
          {...skinHint.hintProps}
          aria-label="皮肤"
          title="皮肤与外观"
          onMouseDown={(e) => e.stopPropagation()}
          onDoubleClick={(e) => e.stopPropagation()}
          className="mx-1 flex h-8 w-9 items-center justify-center self-center rounded-md text-foreground/80 transition-colors hover:bg-foreground/[0.06] hover:text-foreground codex:hover:bg-secondary"
        >
          <Palette className="h-4 w-4" />
        </Link>
        {skinHint.hintLayer}
        <WindowControls />
      </div>
    </div>
  );
}
