import { PageContainer } from "@/components/layout/PageContainer";
import { useSourceUpdateStore } from "@/stores/source-update";
import { useNavigate } from "@tanstack/react-router";
import { GenericSection } from "@/components/settings/controls";
import { IslandPreferences } from "@/components/settings/sections/IslandPreferences";
import { DesktopLyricSection } from "@/components/settings/sections/DesktopLyricSection";
import { PlaybackSection } from "@/components/settings/sections/PlaybackSection";
import { PlayerBarSection } from "@/components/settings/sections/PlayerBarSection";
import { SoundSection } from "@/components/settings/sections/SoundSection";
import { GeneralSection } from "@/components/settings/sections/GeneralSection";
import { PluginCenter } from "@/components/settings/sections/PluginCenter";
import { AboutSection } from "@/components/settings/sections/AboutSection";
import { ShortcutSection } from "@/components/settings/sections/ShortcutSection";
import { DownloadSection } from "@/components/settings/sections/DownloadSection";
import { DislikeSection } from "@/components/settings/sections/DislikeSection";
import { NetworkSection } from "@/components/settings/sections/NetworkSection";
import { AiSection } from "@/components/settings/sections/AiSection";
import { Input } from "@/components/ui";
import { useT } from "@/lib/i18n";
import { isComposingEnter } from "@/lib/keyboard";
import { supportsIsland } from "@/lib/island-support";
import { requestFocus } from "@/lib/search-params";
import { searchSettings, SETTINGS_SECTIONS, type SettingsMatch } from "@/lib/settings-search";
import { useEffect, useLayoutEffect, useRef, useState } from "react";

function SettingsTabs(props: { active: string }): React.JSX.Element {
  const navigate = useNavigate();
  const tr = useT();
  const [query, setQuery] = useState("");
  const matches = searchSettings(query);
  const open = ({ section, focus }: SettingsMatch): void => {
    setQuery("");
    void navigate({ to: "/settings/$section", params: { section }, search: focus ? { focus } : {}, state: focus ? requestFocus : undefined });
  };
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
  }, [props.active, query]);
  // 音源包有可用更新时标签亮红点（发现只提示，进设置页逐条应用）
  const offers = useSourceUpdateStore((s) => s.offers);
  const sourceDot = offers.length > 0;
  return (
    <>
      <div className="sticky top-0 z-10 bg-background pb-2">
        <Input
          type="search"
          aria-label={tr("settings.search")}
          placeholder={tr("settings.search")}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => {
            if (isComposingEnter(event)) return;
            if (event.key === "Escape" && query) {
              event.preventDefault();
              event.stopPropagation();
              setQuery("");
            } else if (event.key === "Enter" && matches[0]) {
              event.preventDefault();
              open(matches[0]);
            }
          }}
        />
      </div>
      <nav ref={navigationRef} aria-label={tr("settings.title")} className="mb-1 flex gap-1 overflow-x-auto border-b border-border/70 pb-2 @min-[42rem]/workspace:flex-col @min-[42rem]/workspace:overflow-visible @min-[42rem]/workspace:border-b-0">
      {matches.length === 0 && <p role="status" className="px-2 py-2 text-xs text-muted-foreground">{tr("settings.searchEmpty")}</p>}
      {matches.map((match) => (
        <button
          key={match.focus ?? match.section}
          type="button"
          aria-current={!match.focus && props.active === match.section ? "page" : undefined}
          onClick={() => open(match)}
          className={`relative shrink-0 scroll-mt-10 whitespace-nowrap rounded-lg px-3 py-2 text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring @min-[42rem]/workspace:whitespace-normal @min-[42rem]/workspace:text-left ${
            !match.focus && props.active === match.section
              ? "bg-secondary font-medium text-foreground"
              : "text-muted-foreground hover:bg-secondary/60 hover:text-foreground"
          }`}
        >
          {match.focus ? <><span className="block text-3xs text-muted-foreground">{match.label}</span>{tr(match.focus)}</> : match.label}
          {match.section === "source-package" && sourceDot && (
            <span
              aria-label="有可用更新"
              className="absolute right-0.5 top-1.5 inline-block h-1.5 w-1.5 rounded-full bg-destructive"
            />
          )}
        </button>
      ))}
      </nav>
    </>
  );
}

export function SettingsPage(props: { section: string; focus?: string; locationKey?: string }): React.JSX.Element {
  const tr = useT();
  const sectionId = props.section === "island" && !supportsIsland() ? "general" : props.section;
  const section = SETTINGS_SECTIONS.find((entry) => entry.section === sectionId);
  const title = section ? tr(section.title) : tr("settings.title");
  const contentRef = useRef<HTMLDivElement>(null);
  const row = section?.rows?.find(([key]) => key === props.focus);
  const target = row && tr(row[0]);
  useLayoutEffect(() => {
    const content = contentRef.current;
    if (!content) return;
    if (content.parentElement) content.parentElement.scrollTop = 0;
    if (!target) return;
    let highlight: HTMLElement | undefined;
    const observer = new MutationObserver(reveal);
    function reveal(): void {
      highlight = Array.from(contentRef.current?.querySelectorAll<HTMLElement>("[data-setting-title]") ?? [])
        .find((element) => element.dataset.settingTitle === target);
      if (!highlight) return;
      observer.disconnect();
      highlight.scrollIntoView?.({ block: "center" });
      highlight.classList.add("bg-primary/10", "rounded-lg");
    }
    observer.observe(content, { childList: true, subtree: true });
    reveal();
    const clear = (): void => {
      observer.disconnect();
      highlight?.classList.remove("bg-primary/10", "rounded-lg");
    };
    const timer = window.setTimeout(clear, 3000);
    return () => {
      window.clearTimeout(timer);
      clear();
    };
  }, [props.section, target, props.locationKey]);
  return (
    <PageContainer
      title={tr("settings.titleWithSection", { section: title })}
      stickyHeader={<SettingsTabs active={sectionId} />}
      // 所有主题统一：正文够宽（42rem）时分区导航竖排在左栏，窄时回到顶部横排
      headerLayout="side"
    >
      <div ref={contentRef}>
      {sectionId === "general" ? (
        <GeneralSection />
      ) : sectionId === "desktop-lyric" ? (
        // 桌面歌词独立成一个标签页（配置够多，塞在外观里太挤）
        <DesktopLyricSection />
      ) : sectionId === "island" ? (
        <IslandPreferences />
      ) : sectionId === "playback" ? (
        <PlaybackSection />
      ) : sectionId === "player-bar" ? (
        <PlayerBarSection />
      ) : sectionId === "sound" ? (
        <SoundSection />
      ) : sectionId === "download" ? (
        <DownloadSection />
      ) : sectionId === "network" ? (
        <NetworkSection />
      ) : sectionId === "ai" ? (
        // 两步一页：AI 引擎 + （仅本地模型精选时展开的）模型配置，详见 AiSection
        <AiSection />
      ) : sectionId === "dislike" ? (
        <DislikeSection />
      ) : sectionId === "source-package" ? (
        <PluginCenter />
      ) : sectionId === "shortcut" ? (
        <ShortcutSection />
      ) : sectionId === "about" ? (
        <AboutSection />
      ) : (
        <GenericSection hint={title} />
      )}
      </div>
    </PageContainer>
  );
}
