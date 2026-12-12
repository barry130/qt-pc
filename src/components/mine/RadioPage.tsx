import { canShowServerRecommendations } from "@/lib/recommend-permissions";
import { useMemo } from "react";
import { useNavigate } from "@tanstack/react-router";
import { Radio as RadioIcon, SkipForward, RefreshCw, ThumbsDown, Play, Pause, Square } from "lucide-react";
import { DAILY_TASTE_HINT, DAILY_TASTE_LABEL } from "@/lib/daily-recommend";
import { accountRecommendationContextIsCurrent } from "@/lib/account-recommendation";
import type { DailyTaste } from "@/lib/recommend-types";
import type { Track } from "@/types";
import { radioOwnsQueue, useRadioStore } from "@/stores/radio";
import { useSourceRegistryStore } from "@/stores/sourceRegistry";
import { readAccountFmSelection } from "@/lib/account-fm-selection";
import { usePlayerStore } from "@/stores/player";
import { useSongStyleStore } from "@/stores/song-style";
import { useRecommendationSession } from "@/hooks/useRecommendationSession";
import {
  resolveRecommendationOrigin,
  useRecommendationSourceStore,
} from "@/stores/recommendation-source";
import { RecommendationSourceControl } from "@/components/common/RecommendationSourceControl";
import { Button, EmptyState, PageHeader, SectionHeader, Segmented } from "@/components/ui";
import { CollectButton } from "@/components/player/CollectButton";
import { useT } from "@/lib/i18n";
import { qtresImageSrc } from "@/lib/lrc";

/**
 * 私人 FM：页面只是旋钮，当前与接下来五首都读播放器的真实队列。
 * 补歌由 AppShell 的全局心跳驱动，绑定 FM 队列归属而不是页面可见性。
 * 应用口味与平台账号推荐独立：账号模式不做本地排序，也不发送上游反馈。
 */
const TASTE_OPTIONS: { value: DailyTaste; label: string; title: string }[] = (
  ["heart", "familiar", "explore"] as DailyTaste[]
).map((taste) => ({
  value: taste,
  label: DAILY_TASTE_LABEL[taste].replace("模式", ""),
  title: DAILY_TASTE_HINT[taste],
}));

function Cover(props: { track: Track; className: string }): React.JSX.Element {
  const cover = qtresImageSrc(props.track.picUrl);
  return cover ? (
    <img src={cover} alt="" className={`${props.className} shrink-0 rounded-lg object-cover ring-1 ring-inset ring-foreground/[0.06]`} loading="lazy" />
  ) : (
    <div className={`${props.className} flex shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground`} aria-hidden="true">
      <RadioIcon className="h-6 w-6" />
    </div>
  );
}

export function RadioPage(): React.JSX.Element {
  const t = useT();
  const navigate = useNavigate();
  const active = useRadioStore(radioOwnsQueue);
  const loading = useRadioStore((s) => s.loading || s.restoring);
  const restoring = useRadioStore((s) => s.restoring);
  const error = useRadioStore((s) => s.error);
  const taste = useRadioStore((s) => s.taste);
  const exhausted = useRadioStore((s) => s.exhausted);
  const account = useRadioStore((s) => s.account);
  const receivedCount = useRadioStore((s) => s.receivedCount);
  const start = useRadioStore((s) => s.start);
  const stop = useRadioStore((s) => s.stop);
  const setTaste = useRadioStore((s) => s.setTaste);
  const refill = useRadioStore((s) => s.refill);
  const dislike = useRadioStore((s) => s.dislike);
  const next = useRadioStore((s) => s.next);
  const advancing = useRadioStore((s) => s.advancing);
  const playing = usePlayerStore((s) => s.state?.status === "playing");
  const toggle = usePlayerStore((s) => s.toggle);
  const styleAnalysisEnabled = useSongStyleStore((state) => state.styleAnalysisEnabled);
  const session = useRecommendationSession();
  const fmSource = useRecommendationSourceStore((s) => s.fm);
  const effectiveOrigin = resolveRecommendationOrigin(
    fmSource.origin,
    canShowServerRecommendations(styleAnalysisEnabled, session),
  );
  const accountMode = effectiveOrigin === "account";
  const serverMode = effectiveOrigin === "server";
  const catalog = useSourceRegistryStore((s) => s.sources);
  const accountSelection = useRadioStore((s) => s.accountSelection);
  const selectionRevision = useRadioStore((s) => s.selectionRevision);
  const changeSelection = useRadioStore((s) => s.changeSelection);
  const fmOptions = accountMode ? active && account?.sourceId === fmSource.sourceId
    ? account.accountFmOptions : catalog.find(item => item.id === fmSource.sourceId)?.accountFmOptions : undefined;
  const savedSelection = useMemo(() => {
    // Preference saves invalidate this cached storage read without changing the catalog.
    void selectionRevision;
    return readAccountFmSelection(fmSource.sourceId, fmOptions);
  }, [fmSource.sourceId, fmOptions, selectionRevision]);
  const selected = active && account?.sourceId === fmSource.sourceId && accountSelection ? accountSelection : savedSelection;
  const mode = fmOptions?.modes.find(item => item.id === selected?.mode);

  const queue = usePlayerStore((s) => s.queue);
  const queueIndex = usePlayerStore((s) => s.queueIndex);
  const current = queueIndex === null ? undefined : queue[queueIndex];
  const upcoming = queueIndex === null ? [] : queue.slice(queueIndex + 1, queueIndex + 6);
  const currentAccount = accountMode && account && accountRecommendationContextIsCurrent(account) ? account : null;

  return (
    <div className="@container h-full min-w-0 overflow-y-auto px-6 pb-6">
      <PageHeader
        className="px-0 pb-3 pt-3.5"
        title="私人 FM"
        description={
          accountMode
            ? "跟随你的平台口味，让喜欢的音乐接着播放。"
            : serverMode
              ? t("serverRecommend.fm.description")
              : "从收藏和听歌记录中挑选，熟悉的旋律也能换个听法。"
        }
        actions={<>
          {active ? <Button variant="primary" size="sm" icon={<RadioIcon />} onClick={() => void navigate({ to: "/radio/playing" })}>{t("listening.fm.open")}</Button> : null}
          {active ? (
            <Button variant="ghost" size="sm" icon={<Square />} onClick={() => stop()} title={t("listening.fm.exitHint")}>{t("listening.fm.exit")}</Button>
          ) : restoring ? (
            <Button variant="ghost" size="sm" onClick={() => stop(false)}>{t("listening.fm.cancelRestore")}</Button>
          ) : (
            <Button size="sm" icon={<Play />} loading={loading} onClick={() => {
              void start(null);
              void navigate({ to: "/radio/playing" });
            }}>
              {loading
                ? accountMode
                  ? "正在读取平台 FM…"
                  : serverMode
                    ? t("serverRecommend.fm.connecting")
                    : t("serverRecommend.fm.picking")
                : t("serverRecommend.fm.start")}
            </Button>
          )}
        </>}
      />

      <details open={!active} className="mb-5 border-b border-border/60 pb-4">
        <summary className="cursor-pointer rounded-md text-xs text-muted-foreground transition-colors duration-fast hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">{t("tools.fm.sourceAndMode")}</summary>
        <div className="flex flex-col gap-3 py-3">
          <RecommendationSourceControl feature="fm" value={fmSource}>
            {active && currentAccount ? (
              <span aria-label="平台 FM 会话" className="hidden shrink-0 whitespace-nowrap text-xs text-muted-foreground @[32rem]:inline"
                title={`${currentAccount.sourceName} · ${currentAccount.nickname}（${currentAccount.accountId}）· 平台原始顺序`}>
                已接收 {receivedCount} 首
              </span>
            ) : active && serverMode ? (
              <span aria-label={t("serverRecommend.fm.sessionAria")} className="hidden shrink-0 whitespace-nowrap text-xs text-muted-foreground @[32rem]:inline">
                {t("serverRecommend.fm.receivedCount", { count: receivedCount })}
              </span>
            ) : null}
          </RecommendationSourceControl>
          {!accountMode ? (
            <div className="flex flex-col gap-2">
              <div className="flex flex-wrap items-center gap-3">
                <span className="text-xs text-muted-foreground">推荐口味</span>
                <Segmented value={taste} options={TASTE_OPTIONS} onChange={setTaste} label="推荐口味" />
              </div>
              <p className="text-xs text-muted-foreground">{DAILY_TASTE_HINT[taste]}{active ? "。切换后，后续推荐使用新口味。" : ""}</p>
            </div>
          ) : fmOptions && selected ? (
            <fieldset disabled={loading} className="flex flex-wrap items-center gap-3">
              <legend className="sr-only">平台 FM 策略</legend>
              <Segmented value={selected.mode} options={fmOptions.modes.map(item => ({ value: item.id, label: item.name, title: item.description }))}
                onChange={value => void changeSelection({ mode: value })} label="平台 FM 模式" />
              {mode?.scenes?.length ? <Segmented value={selected.scene ?? ""} options={mode.scenes.map(item => ({ value: item.id, label: item.name, title: item.description }))}
                onChange={value => void changeSelection({ mode: selected.mode, scene: value })} label={mode.sceneLabel ?? "平台 FM 场景"} /> : null}
              {mode?.description ? <p className="w-full text-xs text-muted-foreground">{mode.description}</p> : null}
              {mode?.scenes?.find(item => item.id === selected.scene)?.description ? <p className="w-full text-xs text-muted-foreground">{mode.scenes.find(item => item.id === selected.scene)?.description}</p> : null}
            </fieldset>
          ) : null}
        </div>
      </details>
      {error !== null ? <p role="alert" className="mb-3 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">{error}</p> : null}
      {exhausted ? (
        <p role="status" className="mb-3 rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
          {accountMode
            ? "平台暂时没有新推荐，队列里的歌曲仍可继续听。"
            : serverMode
              ? t("serverRecommend.fm.exhausted")
              : "这一轮的歌曲已全部排好。多收藏一些歌曲，推荐会更丰富。"}
          <Button size="xs" variant="ghost" disabled={loading} onClick={() => void start(null)}>{t("tools.fm.restart")}</Button>
        </p>
      ) : null}

      {!active ? (
        <EmptyState icon={RadioIcon} title={t(restoring ? "listening.fm.restoring" : loading ? "listening.fm.loading" : "listening.fm.inactive")}
          description={t(restoring ? "listening.fm.restoringHint" : loading ? "listening.fm.loadingHint" : "listening.fm.inactiveHint")} />
      ) : current === undefined ? (
        <EmptyState icon={RadioIcon} title="正在准备推荐" description="歌曲准备好后会显示在这里。" />
      ) : (
        <div className="grid gap-5 @[50rem]:grid-cols-[minmax(0,1.3fr)_minmax(17rem,1fr)] @[50rem]:items-stretch">
          <section data-testid="radio-current" className="flex min-w-0 flex-col items-center gap-5 rounded-xl border border-border/55 bg-foreground/[0.02] p-5 dark:bg-foreground/[0.035] codex:border-border codex:bg-card @[36rem]:flex-row">
            <Cover track={current} className="h-36 w-36 @[60rem]:h-44 @[60rem]:w-44" />
            <div className="w-full min-w-0 flex-1">
              <p className="flex items-center gap-2 text-xs text-muted-foreground"><span aria-hidden className={`h-1.5 w-1.5 rounded-full ${playing ? "bg-primary" : "bg-muted-foreground"}`} />{playing ? "正在播放" : "已暂停"}</p>
              <h2 className="mb-3 mt-2 break-words text-2xl font-semibold leading-snug tracking-tight" title={current.title}>{current.title}</h2>
              <p className="truncate text-sm text-muted-foreground" title={current.singer}>{current.singer}</p>
              {current.album ? <p className="mt-1 truncate text-xs text-muted-foreground" title={current.album}>{current.album}</p> : null}
              <div className="mt-5 flex flex-wrap items-center gap-2">
                <Button variant="primary" size="sm" icon={playing ? <Pause /> : <Play />} onClick={() => void toggle()}>{playing ? t("tools.fm.pause") : t("listening.fm.resume")}</Button>
                <Button variant="outline" size="sm" icon={<SkipForward />} loading={advancing} onClick={() => void next()} title={t("tools.fm.skipHint")}>{t("tools.fm.next")}</Button>
                <CollectButton track={current} />
              </div>
              <div className="mt-3 flex flex-wrap items-center gap-2">
                {!accountMode ? (
                  <Button variant="ghost" size="sm" icon={<ThumbsDown />} title="不喜欢：加入屏蔽并立刻换一首" onClick={() => void dislike(current)}>不喜欢</Button>
                ) : null}
                <Button variant="ghost" size="sm" icon={<RefreshCw />} loading={loading} disabled={exhausted} onClick={() => void refill()}
                  title="补充后续推荐，当前歌曲继续播放">补充推荐</Button>
              </div>
            </div>
          </section>

          <section className="min-w-0 rounded-xl border border-border/55 bg-foreground/[0.02] p-5 dark:bg-foreground/[0.035] codex:border-border codex:bg-card">
            <SectionHeader title="接下来" className="mb-3" />
            {upcoming.length === 0 ? (
              <p className="text-xs text-muted-foreground">{exhausted ? t("tools.fm.exhaustedShort") : loading ? t("listening.fm.preparing") : t("listening.fm.emptyQueue")}</p>
            ) : (
              <ul data-testid="radio-upcoming" className="flex flex-col">
                {upcoming.map((track, index) => (
                  <li key={`${track.platform}:${track.id}:${index}`} className="flex items-center gap-3 border-b border-border/40 py-3 last:border-b-0">
                    <span className="w-5 shrink-0 text-right text-xs tabular-nums text-muted-foreground">{index + 1}</span>
                    <Cover track={track} className="h-9 w-9" />
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-sm" title={track.title}>{track.title}</p>
                      <p className="mt-1 truncate text-2xs text-muted-foreground" title={track.singer}>{track.singer}</p>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </div>
      )}
    </div>
  );
}
