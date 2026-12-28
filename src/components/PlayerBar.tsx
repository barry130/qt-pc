import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { SourceTag } from "@/components/common/SourceTag";
import { useHint } from "@/components/common/Hint";
import {
  AudioWaveform,
  Captions,
  Check,
  Infinity as InfinityIcon,
  Link2,
  ListMusic,
  Minimize2,
  Music,
  Pause,
  Play,
  RefreshCw,
  Repeat,
  Repeat1,
  Share2,
  Shuffle,
  SkipBack,
  SkipForward,
  SlidersHorizontal,
  ThumbsDown,
  Timer,
  User,
  Volume1,
  Volume2,
  VolumeX,
} from "lucide-react";
import { useNavigate, useRouter, useRouterState } from "@tanstack/react-router";
import type {
  MouseEvent as ReactMouseEvent,
  PointerEvent as ReactPointerEvent,
} from "react";
import { cancelPreparingTrack, usePlayerStore } from "@/stores/player";
import { radioOwnsQueue, useRadioStore } from "@/stores/radio";
import { isPlaybackPage, playbackPage } from "@/lib/playback-page";
import { useAuthStore, isAdmin } from "@/stores/auth";
import { useDislikesStore } from "@/stores/dislikes";
import { CollectButton } from "@/components/player/CollectButton";
import { SongStyleBadge } from "@/components/player/SongStyleBadge";
import { DownloadButton } from "@/components/mine/DownloadButton";
import {
  replaceCurrentWithCandidate,
  SourceSwitchPanel,
} from "@/components/player/SourceSwitchPanel";
import { ShareCardPanel } from "@/components/player/ShareCardPanel";
import { qualityOptionsFromRegistry } from "@/lib/quality";
import { playbackFormat } from "@/lib/audio-format";
import { PLAYER_BAR_BUTTONS, splitPlayerBarButtons } from "@/lib/player-bar";
import { normalizeQualityForSource, useSourceQualities } from "@/stores/sourceRegistry";
import { usePlayerBarStore } from "@/stores/playerBar";
import { useTauriEvent } from "@/hooks/useTauriEvent";
import { Popover } from "@/components/common/Popover";
import { SPEED_OPTIONS, speedLabel } from "@/lib/fx";
import { PodcastSkip } from "@/components/podcast/PodcastControls";
import type { Quality, Track } from "@/types";
import type { LocalFileHit } from "@/services/ipc";
import { useInterpolatedPosition } from "@/hooks/useInterpolatedPosition";
import { useNowPlayingCover } from "@/hooks/useNowPlayingLocalMedia";
import { useNowPlayingCrossSource } from "@/hooks/useNowPlayingCrossSource";
import { formatTime } from "@/lib/lrc";
import { playUrlLine, playUrlMiss } from "@/source-scripts/playurl-line";
import { cn } from "@/lib/utils";
import { useT } from "@/lib/i18n";
import {
  checkDisliked,
  getDesktopLyricState,
  getFxState,
  getPlaybackState,
  hideDesktopLyric,
  onLyricWindowChanged,
  resolveLocalFile,
  setSpectrum,
  setSpeed,
  setTrackQuality,
  showDesktopLyric,
  toggleMiniPlayer,
} from "@/services/ipc";
import { setSourcePlayQuality } from "@/lib/source-quality";
import { toastSuccess } from "@/stores/toast";
import { DlnaButton } from "@/components/player/DlnaButton";
import { PitchControls } from "@/components/player/PitchControl";
import { usePitchStore } from "@/stores/pitch";
import { usePitchSync } from "@/hooks/usePitchSync";
import { SleepTimerControls } from "@/components/player/SleepTimerControls";
import { useAppearanceStore } from "@/stores/appearance";
import { Button } from "@/components/ui/button";

/**
 * 子组件的 memo 版本。
 *
 * 函数声明会提升，所以这组别名可以写在定义之前。这些子组件的 props 全是标量
 * 或稳定引用（`track` 只在切歌时换引用），包一层 memo 之后，播放条本体因
 * 「与它们无关的字段」重渲染时（例如播放/暂停切换、队列开关），菜单与按钮
 * 不会跟着重跑一遍渲染函数。频谱画布与音量控件无 props，命中率 100%。
 */
const SpectrumBackgroundMemo = memo(SpectrumBackground);

function PreparingNotice({ error }: { error?: string | null }): React.JSX.Element | null {
  const track = usePlayerStore((store) => store.preparingTrack);
  if (track) return <DelayedNotice key={`${track.platform}:${track.id}`} track={track} />;
  return error ? (
    <div className="pointer-events-none absolute bottom-full left-1/2 mb-1 max-w-[60%] -translate-x-1/2 truncate rounded-md bg-destructive/10 px-3 py-1 text-xs text-destructive shadow">
      {error}
    </div>
  ) : null;
}

function DelayedNotice({ track }: { track: Track }): React.JSX.Element | null {
  const translate = useT();
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setVisible(true), 350);
    return () => clearTimeout(timer);
  }, []);
  if (!visible) return null;
  return (
    <div className="absolute bottom-full left-1/2 mb-1 flex max-w-[60%] -translate-x-1/2 items-center gap-2 rounded-md border bg-card px-3 py-1 text-xs text-foreground shadow">
      <span role="status" className="truncate">{translate("tools.track.preparingTitle", { name: track.title })}{track.singer && ` · ${track.singer}`}</span>
      <button type="button" className="shrink-0 rounded p-1 text-primary hover:underline" aria-label={translate("tools.track.cancelPreparing", { name: track.title })} onClick={() => cancelPreparingTrack(track)}>
        {translate("common.cancel")}
      </button>
    </div>
  );
}
const VolumeControlMemo = memo(VolumeControl);
const PitchMenuMemo = memo(PitchMenu);
const DesktopLyricButtonMemo = memo(DesktopLyricButton);
const MiniModeButtonMemo = memo(MiniModeButton);
const SpectrumButtonMemo = memo(SpectrumButton);
const EqualizerButtonMemo = memo(EqualizerButton);
const QualityMenuMemo = memo(QualityMenu);
const SpeedMenuMemo = memo(SpeedMenu);
const SleepTimerMenuMemo = memo(SleepTimerMenu);
const PlayModeButtonMemo = memo(PlayModeButton);
const PlayUrlButtonMemo = memo(PlayUrlButton);

/**
 * 播放条（DESIGN §5.5）：
 * 封面 / 歌名歌手 / 上一首 / 播放 / 下一首 / 模式 / 队列 / 进度条 / 音量
 * 进度拖动期间暂停插值（isDraggingProgress），松手即 seek */
export function PlayerBar(): React.JSX.Element {
  const t = useT();
  const toggle = usePlayerStore((s) => s.toggle);
  const nextTrack = usePlayerStore((s) => s.nextTrack);
  const prevTrack = usePlayerStore((s) => s.prevTrack);
  const cyclePlayMode = usePlayerStore((s) => s.cyclePlayMode);
  // 稳定回调：给 memo 化的子组件用。内联闭包（() => void prevTrack()）每次
  // 渲染都是新引用，props 一变 memo 等于白包。
  const handleToggle = useCallback(() => void toggle(), [toggle]);
  const handlePrevTrack = useCallback(() => void prevTrack(), [prevTrack]);
  const handleNextTrack = useCallback(() => {
    const radio = useRadioStore.getState();
    void (radio.active && radio.queueClaimed ? radio.next() : nextTrack());
  }, [nextTrack]);
  const handleCyclePlayMode = useCallback(
    () => void cyclePlayMode(),
    [cyclePlayMode],
  );
  const navigate = useNavigate();
  const router = useRouter();
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  // 队列面板是布局级组件（挂在 AppShell 主区右侧），开关状态放 store 里共享
  const queueOpen = usePlayerStore((s) => s.queueOpen);
  const queueLength = usePlayerStore((store) => store.queue?.length ?? 0);
  const toggleQueue = usePlayerStore((s) => s.toggleQueue);

  /*
   * **字段级订阅**，不要再写 `const state = usePlayerStore((s) => s.state)`：
   * state 是「语义快照」，音量 / 音质 / 倍速 / 睡眠定时任何一项变化都会换掉
   * 整个对象，订整对象等于让整棵播放条（频谱画布 + 十几个菜单按钮）跟着
   * 与自己无关的字段一起重渲染。拆成标量后每根订阅按值比较，只在该字段真变时重渲。
   * 进度位置与时长是高频字段（tick 250ms / 插值 100ms 一档），这里**不订**，
   * 全部下沉到 <ProgressSlider/>，见该组件的说明。
   */
  const track = usePlayerStore((s) => s.state?.track ?? null);
  const status = usePlayerStore((s) => s.state?.status ?? null);
  const canPause = usePlayerStore((s) => s.state?.cast?.capabilities.pause ?? true);
  const quality = usePlayerStore((s) => s.state?.quality ?? null);
  const playMode = usePlayerStore((s) => s.state?.playMode ?? "listLoop");
  // 私人 FM 接管队列期间（A7，2026-11-02）：播放模式由 FM 自己管（无限循环），
  // 队列面板也不给开 —— 见下面 mode / queue 两个按钮分支。
  const radioActive = useRadioStore(radioOwnsQueue);
  const speed = usePlayerStore((s) => s.state?.speed ?? 1);
  const sleepTimerMs = usePlayerStore((s) => s.state?.sleepTimerMs ?? null);
  const sleepTimerEndAtMs = usePlayerStore((s) => s.state?.sleepTimerEndAtMs ?? null);
  const sleepAfterTrack = usePlayerStore((s) => s.state?.sleepAfterTrack ?? false);
  const playUrl = usePlayerStore((s) => s.state?.playUrl ?? null);
  // 引擎这次实际在播本地文件（本地曲目，或在线曲目被本地优先解析链命中）。
  // 与 track.platform 是两件事：本地优先命中时 platform 还是原平台（kg/qq…），
  // 但播的是磁盘文件、state.playUrl 为空，见 local_first.rs 的解析链注释。
  const playingLocal = usePlayerStore((s) => s.state?.isLocal ?? false);
  const cross = useNowPlayingCrossSource();

  const isPlayingPage = isPlaybackPage(pathname);
  const codex = useAppearanceStore((state) => state.preference.uiTheme === "codex");
  const compactLayout = codex && !isPlayingPage;
  const playing = status === "playing";
  const loading = status === "loading" || status === "buffering";
  // 在播封面：文件有内嵌封面就用它（本地优先命中时优先于在线 picUrl），见 useNowPlayingCover
  const cover = useNowPlayingCover();
  // qt_admin 专属：播放地址调试入口只向内部账号展示
  const profile = useAuthStore((s) => s.profile);
  const showPlayUrl = isAdmin(profile);

  // 歌手下面那行的「实际码率」（REQUIREMENTS：显示真正在播的东西，不显示请求档）。
  // 只显示码率本身：档位标签要么是请求档（没测出来时等于撒谎），要么要按码率
  // 贴一套本地档位口径（与音质菜单两套命名），都不如直接给数字诚实。
  const bitrateKbps = usePlayerStore((s) => s.state?.bitrateKbps ?? null);
  // 播放失败的那句说明（REQUIREMENTS §3.1），只在 error / paused 态展示
  const playError = usePlayerStore((s) => s.state?.error ?? null);

  // 播放条按钮开关（设置 → 播放条）：只存「展示中的按钮 id」（见 lib/player-bar.ts），
  // 名额上限（非音量 ≤10）在 store.toggle 里把守；按钮行为一律不变
  const visibleButtons = usePlayerBarStore((s) => s.visible);
  const loadBarButtons = usePlayerBarStore((s) => s.load);
  useEffect(() => {
    void loadBarButtons();
  }, [loadBarButtons]);
  const visibleBarIds = useMemo(() => {
    return PLAYER_BAR_BUTTONS.filter((meta) => {
      if (meta.adminOnly && !showPlayUrl) return false;
      return visibleButtons.includes(meta.id);
    }).map((meta) => meta.id);
    // 注意：这里**不**看有没有曲目 / 是不是本地音乐（倍速、下载、音质在那些
    // 情况下不渲染）。左右分列按配置算，位置只随开关变化；若跟着瞬时状态算，
    // 每次开播/停播都会让播放模式这类按钮在左右之间跳一次。
  }, [visibleButtons, showPlayUrl]);
  const { left: leftBarButtons, right: rightBarButtons } = useMemo(
    () => splitPlayerBarButtons(visibleBarIds),
    [visibleBarIds],
  );

  /**
   * 播放条上的可配置按钮：key 用按钮 id（左右两组各自 map，需要稳定 key）。
   * 条件渲染与 lib/player-bar.ts 里 visibleBarIds 的判断保持一致。
   */
  const renderBarButton = (id: string): React.ReactNode => {
    // 本地曲目：音质 / 歌手 / 换源这三个按钮没有可查的音源端点，点了也不会有
    // 结果（音质菜单会给本地曲目"请求某档"的错觉，歌手页要打 getArtistSongs，
    // 换源要在别的音源里搜同一首）。以前是直接不渲染，导致播放条左右按钮数量
    // 随本地/在线来回变、位置跳动；现在照样占位渲染，只是禁用置灰（用户口径：
    // "禁用本地音乐之前不展示的那些"）。
    if (track?.platform === "local") {
      if (id === "quality") {
        const format = playbackFormat(track);
        const label = format || "本地";
        return (
          <ControlButton key="quality" label={`本地音乐${format ? ` · ${label}` : ""}${bitrateKbps ? ` · ${bitrateKbps} kbps` : ""}`} disabled>
            <span className={cn("flex h-full min-w-12 items-center justify-center px-2.5 text-xs font-medium tabular-nums", compactLayout && "player-bar-quality-label block h-auto min-w-0 px-0")}>
              {label}
            </span>
          </ControlButton>
        );
      }
      if (id === "artist") {
        return (
          <ControlButton key="artist" label="歌手（本地音乐没有歌手页）" disabled>
            <User className="h-4 w-4" />
          </ControlButton>
        );
      }
      if (id === "source") {
        return (
          <ControlButton key="source" label="换源（本地音乐无需换源）" disabled>
            <RefreshCw className="h-4 w-4" />
          </ControlButton>
        );
      }
    }
    switch (id) {
      case "playUrl": {
        // 本地播放有两类来源，面板都得显示「本地歌曲 + 本地文件路径」，不能显示
        // 音源线路（那是上一条在线曲目残留的线路名，纯误导）：
        // ① 本地曲目：`platform === "local"` + `id` = 文件绝对路径（见
        //    audio/engine.rs 的 LoadJob::run 与 mine/DownloadsPage.tsx 的约定）；
        // ② 在线曲目被本地优先解析链命中（DESIGN §7.13）：播放前先全本地找一遍
        //    文件，命中就直接当本地文件播，这时 platform 还是原平台、playUrl 为空。
        // 以前这里一律读 state.playUrl，本地播放时恒为 null，面板就误报成
        // 「尚未取到播放地址」，还挂着上一条在线曲目的线路名。
        return (
          <PlayUrlButtonMemo
            key="playUrl"
            url={playUrl}
            line={playUrlLine(track, quality)}
            miss={playUrlMiss(track, quality)}
            track={track}
            playingLocal={playingLocal}
          />
        );
      }
      // 倍速：放在收藏左边（用户习惯位）；菜单向上弹出
      case "speed":
        return track ? <SpeedMenuMemo key="speed" current={speed} /> : null;
      // 睡眠定时：倍速与收藏之间（用户习惯位）
      case "sleep":
        return (
          <SleepTimerMenuMemo
            key="sleep"
            remainingMs={sleepTimerMs}
            endAtMs={sleepTimerEndAtMs}
            afterTrack={sleepAfterTrack}
            hasTrack={track !== null}
          />
        );
      // 收藏：点开是本地歌单清单，勾上/取消即收藏/取消收藏
      case "collect":
        return <CollectButton key="collect" track={track} />;
      case "mode":
        return (
          <PlayModeButtonMemo
            key="mode"
            mode={playMode}
            fm={radioActive}
            onCycle={handleCyclePlayMode}
          />
        );
      case "desktopLyric":
        return <DesktopLyricButtonMemo key="desktopLyric" />;
      case "mini":
        return <MiniModeButtonMemo key="mini" />;
      case "queue":
        // emphasis：展开态和「桌面歌词」开启态同一套点亮（用户 m04741 口径：
        // 「我要和左边桌面歌词打开后效果一样就行」）。队列面板本身在右侧，
        // 按钮点亮是让用户一眼看出「队列正开着」。
        //
        // 私人 FM 期间禁用（用户 m18755「私人 FM 时将播放列表禁止打开」）：FM 用的是
        // 它自己往下补的那条队列，给用户看"播放列表"只会误导（面板里的内容也不属于
        // 任何歌单），故置灰不可点。播放详情页（2026-12-10 起放开）：队列面板已改为
        // AppShell 里的悬浮窗，播放页同样能渲染，因此不再禁用。
        return (
          <ControlButton
            key="queue"
            label={radioActive ? "播放队列（私人 FM 期间不可用）" : "播放队列"}
            hint={radioActive ? undefined : `${t("queue.title", { count: queueLength })} · Ctrl+J`}
            active={queueOpen}
            emphasis={!radioActive}
            disabled={radioActive}
            onClick={toggleQueue}
          >
            <span className="relative">
              <ListMusic className="h-4 w-4" />
              {!radioActive && queueLength > 0 && (
                <span aria-hidden className="absolute -right-2.5 -top-2 rounded-full bg-background px-0.5 text-3xs font-medium leading-3 tabular-nums text-foreground">
                  {queueLength > 99 ? "99+" : queueLength}
                </span>
              )}
            </span>
          </ControlButton>
        );
      case "download":
        return track ? <DownloadButton key="download" track={track} variant="icon" /> : null;
      case "quality":
        return track && track.platform !== "local" ? (
          <QualityMenuMemo key="quality" current={quality ?? "320"} platform={track.platform} />
        ) : null;
      // 屏蔽（不喜欢）：点一下屏蔽这首歌（Alt+点击屏蔽歌手），已屏蔽时变成取消屏蔽
      case "dislike":
        return track ? <DislikeButton key="dislike" track={track} /> : null;
      // 频谱背景开关：与设置页频谱开关同一个引擎侧后端（setSpectrum）
      case "spectrum":
        return <SpectrumButtonMemo key="spectrum" />;
      case "pitch":
        return <PitchMenuMemo key="pitch" />;
      // 均衡器入口：跳设置页音效节（引擎侧 DSP 的 EQ / 响度归一化都在那）
      case "equalizer":
        return <EqualizerButtonMemo key="equalizer" />;
      // 分享：复制歌曲信息到剪贴板（PC 没有分享面板，用复制兜底）
      case "share":
        return track ? <ShareButton key="share" track={track} /> : null;
      // 换源：当前源不支持这首歌时，在其他音源里搜同一首并展示，点选后就地替换
      case "source":
        return track ? <SourceSwitchButton key="source" track={track} /> : null;
      // 歌手：跳歌手页。本地曲目没有音源端点可查，直接不渲染（见 ArtistButton 注释）
      case "artist":
        return track && track.platform !== "local" ? (
          <ArtistButton key="artist" track={track} />
        ) : null;
      default:
        return null;
    }
  };

  // 自愈：拿不到曲目时（事件丢失/快照被覆盖的兜底）主动拉一次实时快照，
  // 拿到曲目为止；正常时这个 effect 空转。注意**不能**豁免 stopped——
  // 事件通道挂掉时 store 恰恰冻结在初始的 stopped+无曲目上，豁免它等于
  // 关掉最需要自愈的场景。连续 3 次拉取都无改善就停手，避免空转轮询。
  // 依赖里**不要**再放 positionMs：它每 250ms 变一次，会让这个 800ms 定时器
  // 被反复重置、永远烧不到（以前 tick 重建 state 就是这个效果）。
  const healAttemptsRef = useRef(0);
  useEffect(() => {
    if (track || !status || healAttemptsRef.current >= 3) return;
    const timer = setTimeout(() => {
      void getPlaybackState()
        .then((s) => {
          const before = usePlayerStore.getState().state;
          usePlayerStore.getState().applySnapshot(s);
          const after = usePlayerStore.getState().state;
          if (after?.track || before?.status !== after?.status) {
            healAttemptsRef.current = 0;
          } else {
            healAttemptsRef.current += 1;
          }
        })
        .catch(() => {});
    }, 800);
    return () => clearTimeout(timer);
  }, [track, status]);

  /**
   * 封面/歌名点击 = 播放页开关：第一次进播放页（歌词页）
   * 再点一次回退到来时的页面。back 只在历史里真有来路时用，
   * 否则（比如刚启动就点）退回发现页 */
  const togglePlayingPage = (): void => {
    if (isPlaybackPage(pathname)) {
      if (router.history.canGoBack()) {
        router.history.back();
      } else {
        void navigate({ to: "/" });
      }
      return;
    }
    const fm = useRadioStore.getState();
    void navigate({ to: playbackPage(fm.active && fm.queueClaimed, false) });
  };

  return (
    <div
      className={cn(
        // z-20 不能省：播放条自成层叠上下文（z-20），而它本身 z 是 auto；
        // 内容区是 `relative z-10`，层数更高的内容区会盖在播放条（连同它的弹窗）上面，
        // 于是向上弹的收藏 / 音质菜单被页面内容整个遮住，表现是「点了没反应」。
        // 与 TitleBar 的 z-20 同理（见 TitleBar.tsx 同位置注释）。
        "relative z-20 flex h-[80px] shrink-0 items-center gap-4 px-4",
        // 播放条的底色**不**跟队列开关联动：用户口径（m04741「我要和左边桌面歌词
        // 打开后效果一样就行」）指的是队列按钮**自身点亮**——和桌面歌词按钮开启态
        // 同一套填充（见下方 "queue" 分支的 emphasis），不是整条换表面。
        // 先前试过整条换 bg-secondary / 提高不透明度，都被判定为「没有变色」/「不是
        // 我要的」。且那里播放条走自己的封面色渐变，本分支不受影响。
        isPlayingPage ? "border-t" : "border-border/45 bg-card/75",
        !isPlayingPage && !compactLayout && "h-[74px] w-full rounded-xl border px-4 shadow-[0_4px_20px_-6px_rgba(0,0,0,0.12),inset_0_1px_0_rgba(255,255,255,0.4)] dark:shadow-[0_6px_24px_-8px_rgba(0,0,0,0.45),inset_0_1px_0_rgba(255,255,255,0.06)]",
        compactLayout && "player-bar-inline border-t border-border/70 bg-background",
      )}
      style={
        isPlayingPage
          ? {
              // 顶部略带封面色调 → 底部回到背景色，与页面渐变无缝衔接
              background:
                "linear-gradient(to bottom, color-mix(in srgb, var(--playing-cover-accent, var(--background)) 16%, var(--background)) 0%, color-mix(in srgb, var(--playing-cover-accent, var(--background)) 4%, var(--background)) 100%)",
              // 细分隔线用封面色调的极淡色，几乎隐入背景，只保留一点层次
              borderColor:
                "color-mix(in srgb, var(--playing-cover-accent, var(--border)) 20%, transparent)",
            }
          : undefined
      }
    >
      {/*
        毛玻璃单独成层：backdrop-filter 每次重绘都要重新抓取并模糊身后内容，
        而本组件内部的进度条每帧都在更新——毛玻璃和它同层时，等于每帧重做一次
        全宽模糊（实测该层 paintCount 高达 527，而其它层都是 1）。
        拆成独立层（负 z 序，位于底色之上、内容之下，观感不变）后，
        进度条的更新不再触发背景重抓。
      */}
      {!compactLayout && <div aria-hidden className="pointer-events-none absolute inset-0 -z-10 rounded-[inherit] backdrop-blur-xl" />}
      {/* 频谱背景：与毛玻璃同为 -z-10，DOM 顺序靠后所以画在毛玻璃之上、内容之下 */}
      <SpectrumBackgroundMemo />
      {/* 播放失败提示（REQUIREMENTS §3.1：重取仍失败时提示不可播放）。
          暂停态也显示：掉设备（拔耳机 / 蓝牙断开）是「暂停 + 说明」而不是错误态，
          状态是 paused，只在 error 态显示的话这句说明就没人看得见。 */}
      <PreparingNotice error={status === "error" || status === "paused" ? playError : null} />
      {/* 封面 + 歌名/歌手（点击打开/收起播放页） */}
      <button
        type="button"
        aria-label={isPlayingPage ? t("player.backFromPlaying") : t("player.openPlaying")}
        title={compactLayout && track ? [track.title, track.singer, bitrateKbps !== null ? `${bitrateKbps} kbps` : ""].filter(Boolean).join(" · ") : undefined}
        onClick={togglePlayingPage}
        className={cn("-ml-1.5 flex w-56 min-w-0 items-center gap-3 rounded-xl px-1.5 py-1 text-left transition-colors duration-fast hover:bg-secondary/50", compactLayout && "ml-0 w-auto gap-2 rounded-lg px-0 py-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40")}
      >
        <div data-cover-art className={cn("flex h-12 w-12 shrink-0 items-center justify-center overflow-hidden rounded-lg bg-secondary ring-1 ring-inset ring-foreground/[0.06]", compactLayout && "h-11 w-11")}>
          {cover ? (
            <img
              src={cover}
              alt=""
              className="h-full w-full object-cover"
              draggable={false}
            />
          ) : (
            // 空态与列表占位一致：图标而非文字，避免播放条上出现孤立小字
            <span className="flex h-full w-full items-center justify-center text-muted-foreground/60">
              <Music className="h-5 w-5" />
            </span>
          )}
        </div>
        <div className={cn("min-w-0 flex-1 selectable", compactLayout && "flex flex-col gap-1")}>
          <div className="truncate text-sm font-medium">
            {track ? track.title : "未在播放"}
          </div>
          <div className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
            <span className="min-w-0 truncate">{track ? track.singer : "未知"}</span>
            {track ? <SourceTag platform={cross?.target ?? track.platform} size="xs" className="shrink-0" /> : null}
          </div>
          {/* 实际播的码率（不是"请求了什么"，是"真在播什么"）+ 曲风摘要。
              码率测不出来就空着，不写 0 kbps 冒充"码率极低"。 */}
          {track && !compactLayout ? (
            <div className="flex min-w-0 items-center gap-1.5 text-muted-foreground/80">
              {bitrateKbps !== null ? (
                <span className="shrink-0 whitespace-nowrap text-2xs tabular-nums" title={`实际码率：${bitrateKbps} kbps`}>
                  {bitrateKbps} kbps
                </span>
              ) : null}
              <SongStyleBadge track={track} interactive={false} className="min-w-0" />
            </div>
          ) : null}
        </div>
      </button>

      {/* 控制 + 进度 */}
      <div className="flex min-w-0 flex-1 flex-col items-center gap-1">
        {/* 三栏栅格：两侧各占 1fr、中间栏 auto 放「上一首/播放/下一首」——
            播放键因此恒在中间栏正中，左右按钮的条数与宽窄都推不偏它 */}
        <div className={cn("grid w-full grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center gap-3", compactLayout && "player-bar-controls")}>
          {/* 可配置按钮分列在播放键两侧（设置 → 播放条 逐个开关）：
              条数由 lib/player-bar.ts 的 splitPlayerBarButtons 按数量均分 */}
          <div className={cn("flex items-center justify-end gap-3", compactLayout && "player-bar-tools")}>
            {leftBarButtons.map(renderBarButton)}
          </div>
          <div className={cn("flex items-center gap-3", compactLayout && "player-bar-transport")}>
            {track?.platform === "podcast" ? <PodcastSkip seconds={-15} /> : <ControlButton label="上一首" onClick={handlePrevTrack}>
              <SkipBack className="h-4 w-4" />
            </ControlButton>}
            <button
              type="button"
              aria-label={playing ? t("player.pause") : t("player.play")}
              title={playing && !canPause ? "此投屏设备不支持暂停，可从投屏菜单断开" : undefined}
              onClick={handleToggle}
              disabled={!track || (playing && !canPause)}
              className={cn(
                // 播放键是整条里唯一的主色实心块；收小一档、只留贴地阴影，不再「浮」在条上
                "flex h-11 w-11 items-center justify-center rounded-full bg-primary text-primary-foreground shadow-surface transition-[transform,filter,opacity] duration-base hover:brightness-105 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background motion-safe:active:scale-95 disabled:cursor-not-allowed disabled:opacity-40",
                loading && "animate-pulse",
                compactLayout && "player-bar-play h-9 w-9 shrink-0 bg-foreground text-background shadow-none",
              )}
            >
              {playing ? (
                <Pause className="h-5 w-5" />
              ) : (
                <Play className="h-5 w-5 translate-x-0.5" />
              )}
            </button>
            {track?.platform === "podcast" ? <PodcastSkip seconds={30} /> : <ControlButton label="下一首" onClick={handleNextTrack}>
              <SkipForward className="h-4 w-4" />
            </ControlButton>}
          </div>
          <div className={cn("flex items-center gap-3", compactLayout && "player-bar-tools")}>
            {rightBarButtons.map(renderBarButton)}
          </div>
        </div>

        {/* 进度行：高频位置订阅全部下沉在 ProgressSlider 内部（见其注释） */}
        <ProgressSlider compact={compactLayout} />
      </div>

      {/* 音量：固定在播放条最右侧，不参与左右分列（设置 → 播放条 可隐藏）。
          容器定宽 w-56 与左侧封面区等宽：两侧等宽，中间控制区的中点才落在窗口中点，
          否则播放键会被挤偏（音量控件本身只有 w-32，右侧比左侧窄） */}
      <div className={cn("flex w-56 shrink-0 items-center justify-end gap-3", compactLayout && "w-auto gap-1")}>
        <DlnaButton />
        {visibleBarIds.includes("volume") && <VolumeControlMemo compact={compactLayout} />}
      </div>
    </div>
  );
}

/**
 * 播放进度条。
 *
 * **为什么单独成组件**：位置是高频字段（rAF 插值 + 100ms 量化 ≈ 10 次/秒），
 * 而播放条本体挂着频谱画布与十几个菜单按钮。以前位置由 PlayerBar 自己订阅，
 * 每次插值推进都把整棵播放条重渲染一遍。把订阅下沉到这个小树（两个时间标签 +
 * 一条轨道 + 一个拖块）之后，高频重渲染的代价被限制在这十几个节点上，
 * 播放条其余部分只随「语义快照」变化重渲染。memo 无 props，父组件重渲也不带动它。
 *
 * 拖动交互：指针捕获 + 本地预览值，松手才 seek（拖动期间不追着播放头跳）；
 * 悬停轨道变粗、拖块浮现，**拖动时上方浮出时间气泡**——不用再眯眼读左侧小字。
 */
export const ProgressSlider = memo(function ProgressSlider(props: { compact?: boolean } = {}): React.JSX.Element {
  const position = useInterpolatedPosition();
  const duration = usePlayerStore((s) => s.durationMs);
  const canSeek = usePlayerStore((s) => s.state?.cast?.capabilities.seek ?? true);
  // 松手后到 seek 生效前的乐观目标（store 侧），优先于插值位置展示
  const pendingSeekMs = usePlayerStore((s) => s.pendingSeekMs);
  // 拖动进度条期间拖块常显（hover 才浮现的互补态）
  const isDraggingProgress = usePlayerStore((s) => s.isDraggingProgress);
  const seekTo = usePlayerStore((s) => s.seekTo);
  const setDragging = usePlayerStore((s) => s.setDragging);
  const [dragPreviewMs, setDragPreviewMs] = useState<number | null>(null);
  // 悬停预览：鼠标在轨道上但没按下去时，气泡也报出「点这里会跳到哪」
  const [hoverMs, setHoverMs] = useState<number | null>(null);

  const shownPosition = dragPreviewMs ?? pendingSeekMs ?? position;
  const percent =
    duration > 0 ? Math.min(100, Math.max(0, (shownPosition / duration) * 100)) : 0;
  // 气泡内容：拖动优先于悬停；两者都没有就不出气泡
  const previewMs = isDraggingProgress ? dragPreviewMs : hoverMs;
  const previewPercent =
    previewMs !== null && duration > 0
      ? Math.min(100, Math.max(0, (previewMs / duration) * 100))
      : 0;

  /** 指针横坐标 → 目标毫秒（时长未知时返回 null，避免除零与「跳到 0」） */
  const ratioFromEvent = (
    e: ReactPointerEvent<HTMLDivElement>,
  ): number | null => {
    const durationMs = usePlayerStore.getState().durationMs;
    if (usePlayerStore.getState().state?.cast?.capabilities.seek === false) return null;
    if (durationMs <= 0) return null;
    const rect = e.currentTarget.getBoundingClientRect();
    const ratio = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
    return ratio * durationMs;
  };

  const onBarDown = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>): void => {
      const ms = ratioFromEvent(e);
      if (ms === null) return;
      e.currentTarget.setPointerCapture(e.pointerId);
      setDragging(true);
      setDragPreviewMs(ms);
      setHoverMs(null);
    },
    [setDragging],
  );

  const onBarMove = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>): void => {
      const ms = ratioFromEvent(e);
      if (usePlayerStore.getState().isDraggingProgress) {
        if (ms !== null) setDragPreviewMs(ms);
        return;
      }
      if (ms === null) {
        setHoverMs(null);
        return;
      }
      // 气泡只显示 m:ss，同一秒内不必重渲染：指针每移动 1px 都 setState 会让
      // 这个小树跟着指针频率跑，按「显示的秒」去重后最多 1 次/秒
      const sec = Math.floor(ms / 1000);
      setHoverMs((prev) => (prev !== null && Math.floor(prev / 1000) === sec ? prev : ms));
    },
    [],
  );

  const onBarUp = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>): void => {
      if (!usePlayerStore.getState().isDraggingProgress) return;
      const ms = ratioFromEvent(e);
      setDragging(false);
      setDragPreviewMs(null);
      setHoverMs(null);
      if (ms !== null) void seekTo(ms);
      e.currentTarget.releasePointerCapture(e.pointerId);
    },
    [seekTo, setDragging],
  );

  /** 拖动被系统取消（触屏滚动手势等）：收尾但不 seek，避免位置错跳 */
  const onBarCancel = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>): void => {
      if (!usePlayerStore.getState().isDraggingProgress) return;
      setDragging(false);
      setDragPreviewMs(null);
      e.currentTarget.releasePointerCapture(e.pointerId);
    },
    [setDragging],
  );

  // 键盘可达：滑块是 role="slider"，必须能用 ←/→（±5s）、Home/End 操作，
  // 否则纯键盘用户根本没法 seek（aria-* 只描述状态，不提供操作）。
  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>): void => {
    if (duration <= 0 || !canSeek) return;
    const step = e.shiftKey ? 30_000 : 5_000;
    const from = dragPreviewMs ?? pendingSeekMs ?? position;
    let target: number | null = null;
    if (e.key === "ArrowLeft") target = from - step;
    else if (e.key === "ArrowRight") target = from + step;
    else if (e.key === "Home") target = 0;
    else if (e.key === "End") target = duration;
    if (target === null) return;
    e.preventDefault();
    void seekTo(Math.min(duration, Math.max(0, target)));
  };

  return (
    <div className={cn("flex w-full items-center gap-2 text-2xs tabular-nums text-muted-foreground", props.compact && "text-3xs")}>
      <span className={cn("w-10 shrink-0 text-right selectable", props.compact && "w-8")}>{formatTime(shownPosition)}</span>
      <div
        role="slider"
        aria-label="播放进度"
        aria-valuemin={0}
        aria-valuemax={Math.round(duration)}
        aria-valuenow={Math.round(shownPosition)}
        aria-valuetext={`${formatTime(shownPosition)} / ${formatTime(duration)}`}
        aria-disabled={!canSeek}
        title={canSeek ? undefined : "此投屏设备不支持拖动进度"}
        tabIndex={canSeek ? 0 : -1}
        onKeyDown={onKeyDown}
        onPointerDown={onBarDown}
        onPointerMove={onBarMove}
        onPointerUp={onBarUp}
        onPointerCancel={onBarCancel}
        onPointerLeave={() => setHoverMs(null)}
        style={{ touchAction: "none" }}
        className="group relative flex h-4 min-w-0 flex-1 cursor-pointer items-center rounded-full"
      >
        <div className={cn("relative h-1 w-full rounded-full bg-foreground/10 transition-[height] duration-fast ease-soft group-hover:h-1.5 group-focus-visible:h-1.5", props.compact && "h-[3px] bg-border group-hover:h-1 group-focus-visible:h-1")}>
          <div
            className="absolute inset-y-0 left-0 rounded-full bg-primary"
            style={{ width: `${percent}%` }}
          />
        </div>
        {/* 拖块：hover / 键盘聚焦浮现，拖动中常显并放大；两端超出轨道属预期（标准滑块形态） */}
        <div
          aria-hidden
          className={cn(
            "pointer-events-none absolute top-1/2 h-3 w-3 -translate-x-1/2 -translate-y-1/2 rounded-full bg-primary shadow-surface ring-2 ring-background",
            "transition-[opacity,scale] duration-fast ease-soft",
            props.compact && "h-2.5 w-2.5 shadow-sm",
            isDraggingProgress
              ? "scale-125 opacity-100"
              : "opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100",
          )}
          style={{ left: `${percent}%` }}
        />
        {/* 悬停预览线：只在没按下去时出现，1px 竖线标记「点这里落到哪」 */}
        {!isDraggingProgress && hoverMs !== null ? (
          <div
            aria-hidden
            className="pointer-events-none absolute top-1/2 h-3.5 w-px -translate-y-1/2 bg-foreground/45"
            style={{ left: `${previewPercent}%` }}
          />
        ) : null}
        {/* 时间气泡：拖动或悬停时都出现（键盘 seek 有 aria-valuetext 兜底） */}
        {previewMs !== null ? (
          <div
            aria-hidden
            className="pointer-events-none absolute bottom-full mb-1.5 -translate-x-1/2 rounded-xl border border-border bg-popover/95 px-2 py-0.5 text-2xs font-medium tabular-nums text-popover-foreground shadow-raised backdrop-blur-xl"
            style={{ left: `${previewPercent}%` }}
          >
            {formatTime(previewMs)}
          </div>
        ) : null}
      </div>
      <span className={cn("w-10 shrink-0 selectable", props.compact && "w-8")}>{formatTime(duration)}</span>
    </div>
  );
});

/** 桌面歌词开关（DESIGN §10）：初始读 Rust 状态，此后跟随 lyric-window-changed */
/** 引擎侧一帧频谱的频段数（fx.rs SPECTRUM_BANDS），事件按数组顺序到达 */
const SPECTRUM_BANDS = 48;
/** 背景方块显示条数：按条宽自适应前先用它均分整个播放条 */
const SPECTRUM_BARS = 64;
/** 事件停发多久后判定为「无频谱」（开关关闭 / 未播放），方块平滑归零 */
const SPECTRUM_STALE_MS = 300;

/**
 * 播放条频谱背景（设置页「音效 → 频谱背景」开关）。
 *
 * 数据链路：音频渲染线程的 SpectrumTap（fx.rs）做 2048 点 FFT → 48 个对数频段
 * → ~22fps 推 `spectrum` 事件；这里常驻 rAF 把每帧画成底部一排圆角方块。
 * 显示条对事件频段做线性插值；起跳快、下落慢，跳起来的方块跟手、回落有余韵。
 *
 * 开关关闭时引擎直接不发事件，这里在停发 SPECTRUM_STALE_MS 后让方块归零并
 * 只清屏一次（零态 rAF 不产生绘制），因此「关着」的常态开销约等于零，
 * 也不需要额外的跨组件状态同步。
 */
function SpectrumBackground(): React.JSX.Element {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const bandsRef = useRef<Float32Array>(new Float32Array(SPECTRUM_BANDS));
  const displayRef = useRef<Float32Array>(new Float32Array(SPECTRUM_BARS));
  const lastAtRef = useRef(0);
  const colorRef = useRef({ rgb: "120,120,120", at: 0 });
  // 绘制循环的唤醒柄：静默后循环会自己停掉（见下面的零态分支），
  // 由「新数据到达」把它重新踢起来，待机时零空转。
  const kickRef = useRef<(() => void) | null>(null);

  // 频谱数据订阅：Rust 引擎每帧写入 SharedArrayBuffer 后广播，这里拷进 ref，
  // 绘制循环只读 ref —— 订阅与绘制两个 effect 各自独立清理（useTauriEvent
  // 处理注册/卸载竞态与退订）。
  useTauriEvent<{ bands: number[] }>("spectrum", (e) => {
    const bands = bandsRef.current;
    const src = e.payload.bands ?? [];
    for (let i = 0; i < bands.length; i++) bands[i] = src[i] ?? 0;
    lastAtRef.current = performance.now();
    kickRef.current?.();
  });

  useEffect(() => {
    const canvas = canvasRef.current;
    let raf = 0;
    let wasActive = false;
    let lastAt = 0;
    const draw = (at: number): void => {
      // 30fps 上限（2026-10-30 资源优化）：频谱是观感装饰，30fps 与 60fps
      // 肉眼无差别，而整窗画布重绘是 GPU 进程的主要开销之一。
      if (at - lastAt < 33) {
        raf = window.requestAnimationFrame(draw);
        return;
      }
      lastAt = at;
      raf = window.requestAnimationFrame(draw);
      const w = canvas?.clientWidth ?? 0;
      const h = canvas?.clientHeight ?? 0;
      if (!canvas || w === 0 || h === 0) return;
      const ctx = canvas.getContext("2d");
      if (!ctx) return;

      // 分辨率跟随窗口 / 缩放（只在尺寸变化时重置画布）
      const dpr = window.devicePixelRatio || 1;
      const pw = Math.round(w * dpr);
      const ph = Math.round(h * dpr);
      if (canvas.width !== pw || canvas.height !== ph) {
        canvas.width = pw;
        canvas.height = ph;
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

      const fresh = performance.now() - lastAtRef.current < SPECTRUM_STALE_MS;
      const display = displayRef.current;
      const bands = bandsRef.current;
      let max = 0;
      for (let i = 0; i < display.length; i++) {
        let target = 0;
        if (fresh) {
          const pos = (i / (display.length - 1)) * (bands.length - 1);
          const lo = Math.floor(pos);
          const hi = Math.min(bands.length - 1, lo + 1);
          target = bands[lo] + (bands[hi] - bands[lo]) * (pos - lo);
        }
        const k = target > display[i] ? 0.5 : 0.14;
        display[i] += (target - display[i]) * k;
        if (display[i] > max) max = display[i];
      }

      // 零态只清一次屏，然后**停掉循环**（2026-10-30 资源优化）：以前是每帧
      // 空转 return，暂停播放或关掉频谱时照样每秒醒 60 次。现在等下一次
      // spectrum 事件经 kickRef 把循环重新踢起来，待机零成本。
      if (!fresh && max < 0.004) {
        if (wasActive) {
          ctx.clearRect(0, 0, w, h);
          wasActive = false;
        }
        window.cancelAnimationFrame(raf);
        raf = 0;
        return;
      }
      wasActive = true;

      // 主色：用 text-primary 探针取浏览器解析后的 rgb，主题 / 主色切换 2s 内跟随
      const now = performance.now();
      if (now - colorRef.current.at > 2000) {
        const probe = document.createElement("span");
        probe.className = "text-primary";
        probe.style.display = "none";
        document.body.appendChild(probe);
        const m = /rgba?\(([^)]+)\)/.exec(getComputedStyle(probe).color);
        if (m) {
          colorRef.current.rgb = m[1]
            .split(",")
            .slice(0, 3)
            .map((s) => s.trim())
            .join(",");
        }
        probe.remove();
        colorRef.current.at = now;
      }

      ctx.clearRect(0, 0, w, h);
      ctx.fillStyle = `rgba(${colorRef.current.rgb},0.4)`;
      const step = w / display.length;
      const bw = Math.max(2, step * 0.55);
      const r = Math.min(3, bw / 2);
      ctx.beginPath();
      for (let i = 0; i < display.length; i++) {
        // 最低也画个小方块：静止时仍有「一排方块」的形态，而不是完全消失
        const bh = Math.max(display[i] * h * 0.82, bw);
        const x = i * step + (step - bw) / 2;
        ctx.roundRect(x, h - bh, bw, bh, r);
      }
      ctx.fill();
    };
    kickRef.current = () => {
      if (raf === 0) raf = window.requestAnimationFrame(draw);
    };
    raf = window.requestAnimationFrame(draw);

    return () => {
      kickRef.current = null;
      window.cancelAnimationFrame(raf);
    };
  }, []);

  return (
    <canvas
      ref={canvasRef}
      aria-hidden
      className="pointer-events-none absolute inset-x-0 bottom-0 -z-10 h-full w-full rounded-[inherit]"
    />
  );
}

function DesktopLyricButton(): React.JSX.Element {
  const [on, setOn] = useState(false);

  useEffect(() => {
    let off: (() => void) | null = null;
    let disposed = false;
    void getDesktopLyricState()
      .then((s) => {
        if (!disposed) setOn(s.visible);
      })
      .catch(() => {});
    void onLyricWindowChanged((s) => setOn(s.visible)).then((u) => {
      if (disposed) u();
      else off = u;
    });
    return () => {
      disposed = true;
      off?.();
    };
  }, []);

  return (
    <ControlButton
      label={on ? "关闭桌面歌词" : "开启桌面歌词"}
      active={on}
      emphasis
      onClick={() =>
        void (on ? hideDesktopLyric() : showDesktopLyric())
          .then((s) => setOn(s.visible))
          // 功能开关失败不值得弹全局「致命错误」浮层：保持当前状态即可
          // （与同文件 setSpeed 等按钮的 .catch(() => {}) 口径一致）
          .catch(() => {})
      }
    >
      <Captions className="h-4 w-4" />
    </ControlButton>
  );
}

/**
 * 迷你模式入口（REQUIREMENTS §3.21.7.2）：切到迷你播放器小窗，主窗随即收起。
 * 这里**不维护开启态**——点下去主窗就没了，按钮的「点亮」永远看不到；
 * 迷你窗里回主窗是那条窗口自己的按钮，两边共用同一个命令。
 */
function MiniModeButton(): React.JSX.Element {
  return (
    <ControlButton
      label="迷你模式（切到迷你播放器小窗）"
      onClick={() =>
        void toggleMiniPlayer()
          // 切窗失败不值得弹全局「致命错误」浮层（与相邻按钮的 .catch 口径一致）
          .catch(() => {})
      }
    >
      <Minimize2 className="h-4 w-4" />
    </ControlButton>
  );
}

/**
 * 音质入口（播放条）：写入**当前歌曲所在平台**的独立音质（音源平台管理页按平台
 * 管理），并对当前这首立即生效（setTrackQuality）。
 * 选项按当前歌曲的源收敛（v5 契约 + 登录态切官方清单，见 useSourceQualities）。
 * 菜单向上弹（播放条贴在窗口底部）。
 */
function QualityMenu(props: { current: Quality; platform: string }): React.JSX.Element {
  const [busy, setBusy] = useState(false);
  // 档位清单来自音源插件注册表并按当前歌曲的源过滤（未就绪时 qualityOptionsFromRegistry 兜底三档）
  const options = qualityOptionsFromRegistry(
    useSourceQualities(props.platform),
  );
  // 当前档先过包侧别名归一（v12：官方清单生效时 flac24bit→hires 这类旧档名
  // 映射随包下发）——正在播的歌可能是清单翻面前起的，原始档名不在新清单里，
  // 直接拿原始值比对会「角标显示旧档名、菜单没有高亮项」。
  const current = normalizeQualityForSource(props.platform, props.current);
  const shortOf = (q: Quality): string =>
    options.find((o) => o.value === q)?.short ?? q;

  return (
    <Popover
      trigger={(t) => (
        <Button
          variant="ghost"
          aria-label={`音质：${shortOf(current)}`}
          title="音质（各平台独立默认值在音源平台管理页设置）"
          aria-haspopup="menu"
          aria-expanded={t.open}
          disabled={busy}
          onClick={t.toggle}
          className="h-9 min-w-12 px-2.5 tabular-nums"
        >
          <span className="player-bar-quality-label">{shortOf(current)}</span>
        </Button>
      )}
    >
      {(close) => {
        const pick = (q: Quality): void => {
          close();
          if (q === current) return;
          setBusy(true);
          // 平台独立默认值落库（换歌/队列播放都按它取），当前这首立即重取
          void setSourcePlayQuality(props.platform, q)
            .catch(() => {})
            .finally(() => {
              // 取址失败不会抛到这里，走 audio-error 事件 → 播放条自己提示
              void setTrackQuality(q).finally(() => setBusy(false));
            });
        };
        return (
        <div
          role="menu"
          className="qt-dropdown-scroll absolute bottom-full right-0 z-30 mb-2 w-44 rounded-xl border border-border bg-popover/95 p-1 backdrop-blur-xl text-popover-foreground shadow-raised"
        >
          {options.map((option) => (
            <Button
              key={option.value}
              variant="choice"
              selected={option.value === current}
              role="menuitemradio"
              aria-checked={option.value === current}
              onClick={() => pick(option.value)}
              className="h-auto min-h-8 w-full justify-between gap-2 whitespace-nowrap px-2.5 py-1.5"
            >
              {/* 选中项同时给出勾选图标：颜色之外多一个形状信号 */}
              <span className="flex items-center gap-1.5">
                {option.value === current ? <Check className="h-3 w-3" /> : null}
                {option.label}
              </span>
              <span className="text-3xs text-muted-foreground">{option.short}</span>
            </Button>
          ))}
          </div>
        );
      }}
    </Popover>
  );
}

/**
 * 倍速入口（播放条）：写引擎并持久化（重启保持、对所有歌生效），
 * 与「音质」不同——音质菜单只改当前这首，默认音质在设置页。
 */
function SpeedMenu(props: { current: number }): React.JSX.Element {
  const casting = usePlayerStore((state) => state.state?.cast != null);
  return (
    <Popover
      trigger={(t) => (
        <Button
          variant="ghost"
          aria-label={`倍速：${speedLabel(props.current)}`}
          title={casting ? "DLNA 投屏不支持倍速" : "倍速"}
          disabled={casting}
          aria-haspopup="menu"
          aria-expanded={t.open}
          onClick={casting ? undefined : t.toggle}
          className="h-9 min-w-12 px-2.5 tabular-nums"
        >
          {speedLabel(props.current)}
        </Button>
      )}
    >
      {(close) => {
        const pick = (v: number): void => {
          close();
          if (v !== props.current) void setSpeed(v).catch(() => {});
        };
        return (
        <div
          role="menu"
          className="qt-dropdown-scroll absolute bottom-full right-0 z-30 mb-2 w-28 rounded-xl border border-border bg-popover/95 p-1 backdrop-blur-xl text-popover-foreground shadow-raised"
        >
          {SPEED_OPTIONS.map((speed) => (
            <Button
              key={speed}
              variant="choice"
              selected={speed === props.current}
              role="menuitemradio"
              aria-checked={speed === props.current}
              onClick={() => pick(speed)}
              className="h-auto min-h-8 w-full justify-between px-2.5 py-1.5"
            >
              <span className="flex items-center gap-1.5">
                {speed === props.current ? <Check className="h-3 w-3" /> : null}
                {speedLabel(speed)}
              </span>
              {speed === 1 && <span className="text-3xs text-muted-foreground">原速</span>}
            </Button>
          ))}
          </div>
        );
      }}
    </Popover>
  );
}

/** 独立变调入口：远端投屏仍保留设置，用于下一次本机播放。 */
function PitchMenu(): React.JSX.Element {
  const tr = useT();
  const current = usePitchStore((state) => state.semitones);
  const casting = usePlayerStore((state) => state.state?.cast != null);
  usePitchSync();
  const value = current > 0 ? `+${current}` : String(current);
  const label = tr("settings.sound.pitch.current", { value });
  return (
    <Popover
      trigger={({ open, toggle }) => (
        <ControlButton
          label={casting ? `${label} · ${tr("settings.sound.pitch.localOnly")}` : label}
          ariaHasPopup="dialog"
          ariaExpanded={open}
          onClick={toggle}
        >
          <span className="text-xs font-medium tabular-nums">{value}</span>
        </ControlButton>
      )}
    >
      {(close) => (
        <div
          role="dialog"
          aria-label={tr("settings.sound.pitch.title")}
          className="absolute bottom-full right-0 z-30 mb-2 w-72 rounded-xl border border-border bg-popover/95 p-3 text-popover-foreground shadow-raised backdrop-blur-xl"
        >
          <p className="mb-2 text-xs text-muted-foreground">
            {casting ? tr("settings.sound.pitch.localOnly") : tr("settings.sound.pitch.desc")}
          </p>
          <PitchControls />
          <button type="button" className="sr-only focus:not-sr-only" onClick={close}>
            {tr("settings.sound.pitch.close")}
          </button>
        </div>
      )}
    </Popover>
  );
}

/** The engine owns expiry; only the open controls subscribe to the display clock. */
function SleepTimerMenu(props: {
  remainingMs: number | null;
  endAtMs: number | null;
  afterTrack: boolean;
  hasTrack: boolean;
}): React.JSX.Element {
  const t = useT();
  const armed = props.afterTrack || props.remainingMs !== null;
  const title = props.afterTrack ? t("sleep.afterTrack") : armed ? t("sleep.active") : t("sleep.title");

  return (
    <Popover
      trigger={(t) => (
        <ControlButton
          label={title}
          active={armed}
          emphasis
          ariaHasPopup="dialog"
          ariaExpanded={t.open}
          onClick={t.toggle}
        >
          <Timer className="h-4 w-4" />
        </ControlButton>
      )}
    >
      {(close) => <SleepTimerControls {...props} onClose={close} />}
    </Popover>
  );
}

/** 播放模式三态：列表循环 → 单曲循环 → 随机（REQUIREMENTS §3.2）。
 *  「顺序播放」已删除（放完就停的用法一般音乐播放器都没有，用户确认去掉）。
 *  私人 FM 期间模式归 FM 管（用户 m18755「播放模式改为无限循环」）：FM 会一边放
 *  一边往下补歌，等价于无限循环，所以这里显示「无限循环」并置灰 —— 既不让用户
 *  在这儿改坏 FM，也表明"这不是你原来那个播放模式"。退出 FM 时 FM 会把用户原来
 *  的模式还回去（见 stores/radio.ts 的 restorePlayMode）。 */
function PlayModeButton(props: {
  mode: "listLoop" | "oneLoop" | "random";
  fm: boolean;
  onCycle: () => void;
}): React.JSX.Element {
  if (props.fm) {
    return (
      <ControlButton
        label="播放模式：无限循环（私人 FM）"
        active
        disabled
        onClick={props.onCycle}
      >
        <InfinityIcon className="h-4 w-4" />
      </ControlButton>
    );
  }
  const meta = {
    listLoop: { label: "列表循环", Icon: Repeat },
    oneLoop: { label: "单曲循环", Icon: Repeat1 },
    random: { label: "随机播放", Icon: Shuffle },
  }[props.mode];
  const { Icon, label } = meta;
  return (
    <ControlButton
      label={`播放模式：${label}`}
      onClick={props.onCycle}
      active={props.mode !== "listLoop"}
    >
      <Icon className="h-4 w-4" />
    </ControlButton>
  );
}

/** 本地优先命中层 → 面板文案（Rust `LocalFileHit.kind`，见 local_first.rs 解析链） */
const LOCAL_HIT_KIND_TEXT: Record<string, string> = {
  local: "本地曲目（曲库里的文件）",
  ledger: "下载账本（这首歌下载过，按身份命中）",
  task: "下载任务记录兜底",
  orphan: "孤儿文件（下载目录里没登记的文件）",
  library: "本地曲库（同名 + 同歌手 + 时长差 ≤3s 匹配）",
};

/**
 * 播放地址入口（qt_admin 专属）：图标按钮，点开向上弹面板展示**当前实际在播**
 * 的地址（换源兜底后指向真正在播的源）、这条地址是**音源插件里哪条源**取到的
 * （line，见 @/source-scripts/playurl-line），以及上次取链失败的死因（miss，
 * 逐线路 trace：哪条线挂死/死链/预算耗尽未跑、跨源有没有跑），点地址即复制。
 * 与音质菜单同款：向上弹 + 点外面/Esc 收起。
 *
 * 本地播放（本地曲目，或在线曲目被本地优先解析链命中）没有在线地址也没有
 * 取链环节，面板改显示「本地歌曲 + 本地文件路径 + 是哪层命中的」，见
 * `playingLocal` 分支。
 */
function PlayUrlButton(props: {
  url: string | null;
  line: string;
  miss: string;
  track: Track | null;
  /** 引擎这次实际在播本地文件（本地曲目 / 在线曲目被本地优先解析链命中） */
  playingLocal: boolean;
}): React.JSX.Element {
  const [open, setOpen] = useState(false);
  // 本地优先命中的那个文件只有 Rust 侧知道（播放前现查解析链，见 local_first.rs），
  // 打开面板时问一次；连带记下问的是哪首，切歌之后旧结论作废，不会张冠李戴。
  const [hit, setHit] = useState<{ key: string; file: LocalFileHit | null } | null>(null);
  const local = props.playingLocal;
  const selfPath =
    props.track !== null && props.track.platform === "local" ? props.track.id : "";
  const trackKey = props.track !== null ? `${props.track.platform}:${props.track.id}` : "";
  const remoteHit = hit !== null && hit.key === trackKey ? hit.file : null;
  const localPath = selfPath.length > 0 ? selfPath : remoteHit !== null ? remoteHit.path : "";
  const localKind = selfPath.length > 0 ? "local" : remoteHit !== null ? remoteHit.kind : "";
  const localKindText = LOCAL_HIT_KIND_TEXT[localKind] ?? "";
  // 本地播放、且不是「本地曲目」（路径要问 Rust）时，hit 还是 null = 还没问/正在问
  const pendingLocal = local && selfPath.length === 0 && hit === null;
  const displayUrl = local ? localPath : props.url;

  const emptyText = (): string => {
    if (!local) return "在线曲目，尚未取到播放地址";
    return pendingLocal ? "正在查本地文件…" : "没有对应的本地文件（可能刚被移走或删掉）";
  };

  const copy = (): void => {
    if (!displayUrl) return;
    // 回执走右上角 Toast：面板里那行「已复制」原来只有 1.2 秒，还挤在最底部
    void navigator.clipboard
      .writeText(displayUrl)
      .then(() => toastSuccess(local ? "已复制文件路径" : "已复制到剪贴板"))
      .catch(() => {});
  };

  const openPanel = (next: boolean): void => {
    setOpen(next);
    const t = props.track;
    if (!next || !local || t === null || t.platform === "local") return;
    // 先置 null 让面板显示「正在查本地文件…」，回来再落结论（含「没查到」）
    setHit(null);
    const key = `${t.platform}:${t.id}`;
    resolveLocalFile(t)
      .then((file) => setHit({ key, file }))
      .catch(() => setHit({ key, file: null }));
  };

  return (
    <Popover
      open={open}
      onOpenChange={openPanel}
      trigger={(t) => (
        <ControlButton
          label={local ? "本地文件路径（仅管理员）" : "播放地址（仅管理员）"}
          active={t.open}
          onClick={t.toggle}
        >
          <Link2 className="h-4 w-4" />
        </ControlButton>
      )}
    >
      {() => (
        <div className="absolute bottom-full left-1/2 z-30 mb-2 w-[420px] max-w-[70vw] -translate-x-1/2 rounded-xl border border-border bg-popover/95 backdrop-blur-xl p-3 text-popover-foreground shadow-raised">
          <div className="mb-1.5 text-3xs text-muted-foreground">
            {local
              ? "本地播放：引擎直接读磁盘文件，不经过音源取链（没有在线地址）"
              : "当前实际播放地址（换源后指向真正在播的源）"}
          </div>
          {/* 音源线路：本次取链命中 chain.json 里的哪条源（安卓端同款文案）。
              「未知」= 走的是音源插件内 10 分钟缓存，或引擎页比宿主旧没有这个字段。
              本地播放没有取链环节，直接标注「本地歌曲」——本地优先命中时 platform
              还是原平台，线路名会照上一次在线播放的残留显示出来，不标就只有误导 */}
          <div
            className="mb-1.5 text-2xs leading-relaxed"
            title={
              local
                ? "本地播放由引擎直接读文件，没有音源线路"
                : "未知 = 走的是音源插件内缓存，或本次未重新取链"
            }
          >
            <span className="text-muted-foreground">音源线路：</span>
            {local ? (
              <span className="text-muted-foreground">本地歌曲（不走音源取链）</span>
            ) : (
              <span className={props.line ? "break-all text-foreground/85" : "text-muted-foreground"}>
                {props.line || "未知"}
              </span>
            )}
          </div>
          {/* 本地播放的另一半事实：响的是哪个本地文件 —— 本地曲目 = 曲库文件，
              在线曲目 = 本地优先解析链命中的下载/孤儿/曲库文件（local_first.rs） */}
          {local && localKindText ? (
            <div className="mb-1.5 text-2xs leading-relaxed">
              <span className="text-muted-foreground">本地来源：</span>
              <span className="break-all text-foreground/85">{localKindText}</span>
            </div>
          ) : null}
          {displayUrl ? (
            <button
              type="button"
              onClick={copy}
              title={local ? "点击复制路径" : "点击复制"}
              className="block max-h-24 w-full overflow-y-auto break-all rounded-md bg-secondary/60 px-2 py-1.5 text-left font-mono text-2xs leading-relaxed transition-colors hover:bg-secondary"
            >
              {displayUrl}
            </button>
          ) : (
            <div className="rounded-md bg-secondary/40 px-2 py-1.5 text-xs text-muted-foreground">
              {emptyText()}
            </div>
          )}
          {/* 上次取链死因：bundle 的逐线路 trace（哪条线挂死/死链/预算耗尽未跑、
              跨源兜底有没有跑）。没有它，「取不到地址」在 PC 上只能靠猜。
              本地播放没有取链环节，不显示这段 */}
          {!local && props.miss ? (
            <div className="mt-1.5 text-3xs leading-relaxed">
              <span className="text-muted-foreground">上次取链死因：</span>
              <span className="break-all font-mono text-amber-500/90">{props.miss}</span>
            </div>
          ) : null}
          {displayUrl ? (
            <div className="mt-1.5 text-3xs text-muted-foreground">
              {local ? "点击路径可复制" : "点击地址可复制"}
            </div>
          ) : null}
        </div>
      )}
    </Popover>
  );
}

/**
 * 屏蔽（不喜欢）按钮：点一下屏蔽当前这首歌（Alt+点击屏蔽歌手，与曲目行的
 * 约定一致），已屏蔽时点一下就地取消（规则 id 走 dislikes store 的会话内反查表）。
 * Alt+点击同样是 toggle：歌手已被屏蔽就撤销整串歌手的规则，不是单向「屏蔽」。
 * 「已屏蔽」判定不在前端自己算 —— 归一化/后缀剥离在 Rust 侧，只发一次
 * check_disliked（单曲版），规则集合变化（version）后重新判定。
 */
function DislikeButton(props: { track: Track }): React.JSX.Element {
  const [disliked, setDisliked] = useState(false);
  // 规则增删后重新判定（哪怕是别的入口改的）
  const version = useDislikesStore((s) => s.version);
  const singer = props.track.singer;
  const singerBanned = useDislikesStore((s) => (singer ? s.singerBanned(singer) : false));

  useEffect(() => {
    let disposed = false;
    checkDisliked([props.track])
      .then((res) => {
        if (!disposed) setDisliked(Array.isArray(res) && res[0] === true);
      })
      .catch(() => {
        if (!disposed) setDisliked(false);
      });
    return () => {
      disposed = true;
    };
  }, [props.track, version]);

  const onToggle = (e: ReactMouseEvent): void => {
    e.stopPropagation();
    const store = useDislikesStore.getState();
    if (e.altKey && singer) {
      // 歌手级 toggle：一整串歌手（A/B/C）的规则一起进、一起退
      if (singerBanned) void store.unbanSinger(singer);
      else void store.banSinger(singer);
      return;
    }
    if (disliked) {
      void store.unbanSong(props.track);
    } else {
      void store.banSong(props.track);
    }
  };

  const singerLabel = singerBanned
    ? "取消屏蔽歌手"
    : "屏蔽这首歌（Alt+点击屏蔽歌手）";
  return (
    <ControlButton
      label={disliked ? "取消屏蔽" : singerLabel}
      active={disliked || singerBanned}
      emphasis
      tone="destructive"
      onClick={onToggle}
    >
      <ThumbsDown className="h-4 w-4" />
    </ControlButton>
  );
}

/**
 * 频谱背景开关：与设置页频谱开关同一个后端（ipc.setSpectrum），关闭时引擎
 * 不做任何频谱计算；SpectrumBackground 在停发事件后自行归零，无需额外同步。
 */
function SpectrumButton(): React.JSX.Element {
  const [on, setOn] = useState(false);

  useEffect(() => {
    let disposed = false;
    void getFxState()
      .then((fx) => {
        if (!disposed) setOn(fx.spectrum === true);
      })
      .catch(() => {});
    return () => {
      disposed = true;
    };
  }, []);

  const toggleSpectrum = (): void => {
    const next = !on;
    setOn(next);
    void setSpectrum(next).catch(() => setOn(!next));
  };

  return (
    <ControlButton label="频谱背景" active={on} emphasis onClick={toggleSpectrum}>
      <AudioWaveform className="h-4 w-4" />
    </ControlButton>
  );
}

/**
 * 歌手入口（对齐 qt-uniappx 播放页的 artist 工具）：打开当前歌曲的歌手页。
 *
 * 曲目上只有歌手名没有歌手 id（`Track.singer`），所以跟移动端一样走**名字搜索**
 * 闭环：把 encode 过的名字放在 `$id` 位置，ArtistPage 没有 `?id=` 时会把它当名字
 * 用（见 ArtistPage / SearchPage.openArtist 的注释），不会白屏。
 *
 * 本地曲目不渲染这个按钮：歌手页要打音源插件的 getArtistSongs，local 源没有这个
 * 端点（TrackList 里本地曲目的歌手也不做成链接，同一口径）。
 */
function ArtistButton(props: { track: Track }): React.JSX.Element {
  const navigate = useNavigate();
  return (
    <ControlButton
      label={`歌手：${props.track.singer}`}
      onClick={() =>
        void navigate({
          to: "/artist/$platform/$id",
          params: { platform: props.track.platform, id: encodeURIComponent(props.track.singer) },
        })
      }
    >
      <User className="h-4 w-4" />
    </ControlButton>
  );
}

/** 均衡器入口：跳设置页音效节（EQ / 响度归一化 / 淡入淡出都在那） */
function EqualizerButton(): React.JSX.Element {
  const navigate = useNavigate();
  return (
    <ControlButton
      label="均衡器 / 音效"
      onClick={() => void navigate({ to: "/settings/$section", params: { section: "sound" } })}
    >
      <SlidersHorizontal className="h-4 w-4" />
    </ControlButton>
  );
}

/**
 * 分享按钮（用户 m07452 的「9=分享」，m10417 改成图片卡片）：PC 没有系统分享面板，
 * 照移动端做成「卡片预览 + 复制图片 / 保存 PNG」的弹层 —— 分享出去的是图，不是一行文字。
 */
function ShareButton(props: { track: Track }): React.JSX.Element {
  return (
    <Popover
      trigger={(t) => (
        <ControlButton label="分享" active={t.open} onClick={t.toggle}>
          <Share2 className="h-4 w-4" />
        </ControlButton>
      )}
    >
      {() => (
        <div className="absolute bottom-full left-1/2 z-30 mb-2 -translate-x-1/2 rounded-xl border border-border bg-popover/95 backdrop-blur-xl p-3 text-popover-foreground shadow-raised">
          <ShareCardPanel track={props.track} />
        </div>
      )}
    </Popover>
  );
}

/**
 * 换源按钮：点开向上弹候选面板（聚合搜索其他音源的同一首歌，见
 * SourceSwitchPanel），点选后就地替换 —— 队列位置不动；点外面/Esc 收起。
 */
function SourceSwitchButton(props: { track: Track }): React.JSX.Element {
  return (
    <Popover
      trigger={(t) => (
        <ControlButton label="换源" active={t.open} onClick={t.toggle}>
          <RefreshCw className="h-4 w-4" />
        </ControlButton>
      )}
    >
      {(close) => (
        <div className="absolute bottom-full left-1/2 z-30 mb-2 -translate-x-1/2 rounded-xl border border-border bg-popover/95 backdrop-blur-xl p-3 text-popover-foreground shadow-raised">
          <SourceSwitchPanel
            track={props.track}
            onPick={(candidate, original, beforeResolve) => {
              close();
              return replaceCurrentWithCandidate(candidate, original, beforeResolve);
            }}
          />
        </div>
      )}
    </Popover>
  );
}

function ControlButton(props: {
  label: string;
  hint?: string;
  /** 开启态语义：只写 aria-pressed，**不再决定外观**（外观由 emphasis 决定） */
  active?: boolean;
  /**
   * 开启态是否铺底色。开启态本身就是状态的按钮用它（睡眠定时 / 收藏 / 播放 /
   * 桌面歌词 / 频谱 / 不喜欢 / 播放队列）；
   * 播放模式 / 播放地址虽有开启态，但不铺底色——弹层本身就是提示。
   */
  emphasis?: boolean;
  /**
   * 填充色。「不喜欢」开启态是负面状态，铺主色会读成「已开启某个功能」，
   * 故走 destructive 那一套；其余铺主色（默认）。
   */
  tone?: "primary" | "destructive";
  /** 禁用：点了不会有实际效果的场景（如播放页的队列按钮）用它，置灰且不可点 */
  disabled?: boolean;
  onClick?: (e: ReactMouseEvent) => void;
  /** 透传给底层 button 的 menu 语义（带弹出菜单的按钮用） */
  ariaHasPopup?: "menu" | "dialog";
  ariaExpanded?: boolean;
  children: React.ReactNode;
}): React.JSX.Element {
  // 悬停提示走自绘 tooltip（原生 title 有 1s 延迟、深色皮肤下是系统白框）；
  // 这一处覆盖播放条全部图标按钮：上一首/播放/下一首/模式/队列/音量/收藏…
  const hint = useHint(props.hint ?? props.label);
  const filled = props.active === true && props.emphasis === true;
  const fill =
    props.tone === "destructive"
      ? // 屏蔽态：红底。同样的 60% 填充与收敛辉光，只是换到 destructive 色系，
        // 与主色状态按钮的观感保持一致，不会被读成「开启了某个功能」。
        // 前景写死白色：项目只定义了 --destructive，没有 destructive-foreground，
        // 两种主题下的红（oklch 0.58 / #ef4444）配白字对比度都够。
        "bg-destructive/60 text-white shadow-[0_2px_8px_color-mix(in_srgb,var(--destructive)_25%,transparent)] hover:brightness-110 active:brightness-95"
      : "bg-primary/60 text-primary-foreground shadow-[0_2px_8px_color-mix(in_srgb,var(--primary)_25%,transparent)] hover:brightness-110 active:brightness-95";
  return (
    <>
      <button
        type="button"
        {...hint.hintProps}
        aria-label={props.label}
        aria-pressed={props.active}
        aria-haspopup={props.ariaHasPopup}
        aria-expanded={props.ariaExpanded}
        disabled={props.disabled}
        onClick={props.onClick}
        className={cn(
          "flex h-9 w-9 items-center justify-center rounded-full transition-colors",
          // 其余按钮一律不铺底色（用户口径：除四个状态按钮外不要背景色），
          // 只留 hover 浮出的浅底做可点提示。
          // 开启态填充从 80% 降到 60%（用户反馈「选中的颜色再浅一点」），
          // 辉光同步收敛——中央播放键仍是实心，主次层级不受影响。
          filled ? fill : "text-foreground/80 hover:bg-secondary/50 hover:text-foreground active:bg-secondary/70",
          // 禁用态：压暗 + 去掉交互反馈，跟其余按钮的 hover 浅底区分开
          props.disabled === true && "cursor-not-allowed opacity-40 hover:bg-transparent",
        )}
      >
        {props.children}
      </button>
      {hint.hintLayer}
    </>
  );
}

export function VolumeControl(props: { compact?: boolean } = {}): React.JSX.Element {
  const t = useT();
  const state = usePlayerStore((s) => s.state);
  const setVolume = usePlayerStore((s) => s.setVolume);
  const toggleMute = usePlayerStore((s) => s.toggleMute);
  const volume = state?.volume ?? 0.8;
  const muted = state?.muted ?? false;
  const adjustable = state?.cast?.capabilities.volume ?? true;
  /** 展示值：静音时轨道归零，但拖动/键盘调整会先解除静音 */
  const effective = muted ? 0 : volume;
  /** 拖动标记：ref 记录，避免 move 事件高频触发重渲染 */
  const draggingRef = useRef(false);

  const ratioFromEvent = (e: ReactPointerEvent<HTMLDivElement>): number => {
    const rect = e.currentTarget.getBoundingClientRect();
    return Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
  };

  const onDown = (e: ReactPointerEvent<HTMLDivElement>): void => {
    if (!adjustable) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    draggingRef.current = true;
    // 静音中开始拖动：先解除静音，否则轨道纹丝不动像「冻结」
    if (muted) void toggleMute();
    void setVolume(ratioFromEvent(e));
  };

  const onMove = (e: ReactPointerEvent<HTMLDivElement>): void => {
    if (!adjustable || !draggingRef.current) return;
    void setVolume(ratioFromEvent(e));
  };

  const onUp = (e: ReactPointerEvent<HTMLDivElement>): void => {
    if (!draggingRef.current) return;
    draggingRef.current = false;
    e.currentTarget.releasePointerCapture(e.pointerId);
  };

  // 键盘可达性：←/↓ 减、→/↑ 增（5% 步进），Home/End 跳到最小/最大
  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>): void => {
    if (!adjustable) return;
    const step = 0.05;
    let next: number | null = null;
    if (e.key === "ArrowRight" || e.key === "ArrowUp") next = effective + step;
    else if (e.key === "ArrowLeft" || e.key === "ArrowDown") next = effective - step;
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = 1;
    if (next === null) return;
    e.preventDefault();
    if (muted) void toggleMute();
    void setVolume(Math.min(1, Math.max(0, next)));
  };

  return (
    <div className={cn("flex w-32 items-center gap-2", props.compact && "player-bar-volume w-24")}>
      <button
        type="button"
        aria-label={muted ? t("player.unmute") : t("player.mute")}
        title={muted ? t("player.unmute") : t("player.mute")}
        disabled={!adjustable}
        onClick={() => void toggleMute()}
        className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground"
      >
        {muted || volume === 0 ? (
          <VolumeX className="h-4 w-4" />
        ) : volume < 0.5 ? (
          <Volume1 className="h-4 w-4" />
        ) : (
          <Volume2 className="h-4 w-4" />
        )}
      </button>
      {/* 自绘轨道：与进度条同一套视觉语言（主题色填充、hover 增高、拖块浮现），
          原生 range 的 OS 默认样式做不出这种一致性。
          role=slider + 方向键兜底键盘操作，focus-visible 由全局 base 层接管 */}
      <div
        role="slider"
        aria-label={t("player.volume")}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(effective * 100)}
        aria-disabled={!adjustable}
        title={adjustable ? undefined : "此投屏设备不支持远程音量"}
        tabIndex={adjustable ? 0 : -1}
        onPointerDown={onDown}
        onPointerMove={onMove}
        onPointerUp={onUp}
        onKeyDown={onKeyDown}
        className="group relative flex h-4 min-w-0 flex-1 cursor-pointer items-center"
      >
        <div className={cn("relative h-1.5 w-full rounded-full bg-secondary/60 transition-[height] duration-fast group-hover:h-2", props.compact && "h-[3px] bg-border group-hover:h-1")}>
          <div
            className="absolute inset-y-0 left-0 rounded-full bg-primary"
            style={{ width: `${effective * 100}%` }}
          />
        </div>
        <div
          aria-hidden
          className="pointer-events-none absolute top-1/2 h-3 w-3 -translate-x-1/2 -translate-y-1/2 rounded-full bg-primary opacity-0 shadow-[0_1px_4px_rgba(0,0,0,0.3)] transition-opacity duration-fast group-hover:opacity-100"
          style={{ left: `${effective * 100}%` }}
        />
      </div>
    </div>
  );
}
