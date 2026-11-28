import { PageContainer } from "@/components/layout/PageContainer";
import { useSourceUpdateStore } from "@/stores/source-update";
import { useNavigate } from "@tanstack/react-router";
import { GenericSection } from "@/components/settings/controls";
import { DesktopLyricSection } from "@/components/settings/sections/DesktopLyricSection";
import { PlaybackSection } from "@/components/settings/sections/PlaybackSection";
import { PlayerBarSection } from "@/components/settings/sections/PlayerBarSection";
import { SoundSection } from "@/components/settings/sections/SoundSection";
import { GeneralSection } from "@/components/settings/sections/GeneralSection";
import { SourcePackageSection } from "@/components/settings/sections/SourcePackageSection";
import { AboutSection } from "@/components/settings/sections/AboutSection";
import { ShortcutSection } from "@/components/settings/sections/ShortcutSection";
import { DownloadSection } from "@/components/settings/sections/DownloadSection";
import { DislikeSection } from "@/components/settings/sections/DislikeSection";
import { NetworkSection } from "@/components/settings/sections/NetworkSection";
import { AiSection } from "@/components/settings/sections/AiSection";
import { useT, type MessageKey } from "@/lib/i18n";
import { useEffect, useRef } from "react";
import { useAppearanceStore } from "@/stores/appearance";

// 页签文案走 i18n（B6 第二轮，R84）：这里只存键，显示时再取当前语言的词条
const SECTION_TITLES: Record<string, MessageKey> = {
  general: "settings.section.general",
  // 「外观」不在这里：它已提为一级页面 /appearance，入口在标题栏右侧「皮肤」按钮
  // （用户 2026-10-31 要求「把设置里面的外观删掉，改为这个按键进去」）
  "desktop-lyric": "settings.section.desktopLyric",
  playback: "settings.section.playback",
  "player-bar": "settings.section.playerBar",
  sound: "settings.section.sound",
  download: "settings.section.download",
  network: "settings.section.network",
  ai: "settings.section.ai",
  dislike: "settings.section.dislike",
  "source-package": "settings.section.sourcePackage",
  shortcut: "settings.section.shortcut",
  about: "settings.section.about",
};

function SettingsTabs(props: { active: string }): React.JSX.Element {
  const navigate = useNavigate();
  const tr = useT();
  const navigationRef = useRef<HTMLElement>(null);
  useEffect(() => {
    const navigation = navigationRef.current;
    if (!navigation) return;
    const current = navigation.querySelector<HTMLElement>('[aria-current="page"]');
    const reveal = (): void => current?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    reveal();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(reveal);
    observer.observe(navigation);
    if (current) observer.observe(current);
    return () => observer.disconnect();
  }, [props.active]);
  // 音源包有可用更新时标签亮红点（发现只提示，进设置页逐条应用）
  const offers = useSourceUpdateStore((s) => s.offers);
  const sourceDot = offers.length > 0;
  return (
    <nav ref={navigationRef} aria-label={tr("settings.title")} className="mb-1 flex gap-1 overflow-x-auto border-b border-border/70 pb-2 codex:@min-[42rem]/workspace:flex-col codex:@min-[42rem]/workspace:overflow-visible codex:@min-[42rem]/workspace:border-b-0">
      {Object.entries(SECTION_TITLES).map(([key, labelKey]) => (
        <button
          key={key}
          type="button"
          aria-current={props.active === key ? "page" : undefined}
          onClick={() =>
            void navigate({ to: "/settings/$section", params: { section: key } })
          }
          className={`relative shrink-0 whitespace-nowrap rounded-lg px-3 py-2 text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring codex:@min-[42rem]/workspace:text-left ${
            props.active === key
              ? "bg-primary/10 font-semibold text-primary codex:bg-secondary codex:text-foreground"
              : "text-muted-foreground hover:bg-secondary/60 hover:text-foreground"
          }`}
        >
          {tr(labelKey)}
          {key === "source-package" && sourceDot && (
            <span
              aria-label="有可用更新"
              className="absolute right-0.5 top-1.5 inline-block h-1.5 w-1.5 rounded-full bg-destructive"
            />
          )}
        </button>
      ))}
    </nav>
  );
}

export function SettingsPage(props: { section: string }): React.JSX.Element {
  const tr = useT();
  const codex = useAppearanceStore((state) => state.preference.uiTheme === "codex");
  const labelKey = SECTION_TITLES[props.section];
  const title = labelKey ? tr(labelKey) : tr("settings.title");
  return (
    <PageContainer
      title={tr("settings.titleWithSection", { section: title })}
      stickyHeader={<SettingsTabs active={props.section} />}
      headerLayout={codex ? "side" : "top"}
    >
      {props.section === "general" ? (
        <GeneralSection />
      ) : props.section === "desktop-lyric" ? (
        // 桌面歌词独立成一个标签页（配置够多，塞在外观里太挤）
        <DesktopLyricSection />
      ) : props.section === "playback" ? (
        <PlaybackSection />
      ) : props.section === "player-bar" ? (
        <PlayerBarSection />
      ) : props.section === "sound" ? (
        <SoundSection />
      ) : props.section === "download" ? (
        <DownloadSection />
      ) : props.section === "network" ? (
        <NetworkSection />
      ) : props.section === "ai" ? (
        // 两步一页：AI 引擎 + （仅本地模型精选时展开的）模型配置，详见 AiSection
        <AiSection />
      ) : props.section === "dislike" ? (
        <DislikeSection />
      ) : props.section === "source-package" ? (
        <SourcePackageSection />
      ) : props.section === "shortcut" ? (
        <ShortcutSection />
      ) : props.section === "about" ? (
        <AboutSection />
      ) : (
        <GenericSection hint={title} />
      )}
    </PageContainer>
  );
}
