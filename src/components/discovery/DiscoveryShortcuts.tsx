import { useEffect, useState } from "react";
import { useNavigate } from "@tanstack/react-router";
import {
  Antenna, ArrowDown, ArrowUp, CalendarDays, Clock, Disc3, FileMusic, Flame, Heart, LayoutGrid, Mic, Podcast, Radio, Sparkles,
} from "lucide-react";
import { Button, IconButton, Modal, PageHeader, Switch } from "@/components/ui";
import { useKeepAliveActive } from "@/components/layout/keepAliveActive";
import { useFavoritePlaylistCover } from "@/hooks/useFavoritePlaylistCover";
import { useT } from "@/lib/i18n";
import { cn } from "@/lib/utils";
import { listHistory } from "@/services/ipc";
import { useAppearanceStore } from "@/stores/appearance";
import {
  moveHomeShortcut, resetHomeShortcuts, setHomeShortcut, useListPreferences, type HomeShortcut,
} from "@/stores/listPreferences";
import type { Chart, Playlist, Track } from "@/types";
import { DiscoveryCard, type DiscoveryLayout } from "./DiscoveryCard";
import { BroadcastDiscoveryCard, FmDiscoveryCard } from "./DiscoveryListeningCards";
import { HorizontalScroller } from "./HorizontalScroller";

const entries = {
  favorites: { title: "discovery.favorites.title", icon: Heart, to: "/my/playlists", tone: "plum", text: "favorites" },
  local: { title: "nav.library", icon: FileMusic, to: "/library", tone: "charcoal", text: "library" },
  history: { title: "nav.history", icon: Clock, to: "/history", tone: "slate", text: "history" },
  daily: { title: "nav.dailyRecommend", icon: CalendarDays, to: "/daily-recommend", tone: "sage", text: "daily" },
  fm: { title: "nav.radio", icon: Radio, to: "/radio" },
  broadcast: { title: "nav.broadcast", icon: Antenna, to: "/broadcast" },
  podcast: { title: "nav.podcast", icon: Podcast, to: "/podcast", tone: "clay", text: "podcast" },
  latest: { title: "nav.dailyNew", icon: Sparkles, to: "/daily", tone: "clay", text: "latest" },
  playlists: { title: "nav.playlists", icon: Disc3, to: "/playlists", tone: "olive", text: "playlists" },
  charts: { title: "nav.charts", icon: Flame, to: "/charts", tone: "slate", text: "charts" },
  recognition: { title: "recognition.title", icon: Mic, to: "/recognition", tone: "ocean", text: "recognition" },
} as const;

function AllShortcuts({ available }: { available: HomeShortcut[] }): React.JSX.Element {
  const translate = useT();
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const shortcuts = useListPreferences((prefs) => prefs.shortcuts);
  const close = () => setOpen(false);
  const title = translate("discovery.all");

  return (
    <>
      <Button variant="ghost" icon={<LayoutGrid className="size-4" />} aria-haspopup="dialog" onClick={() => setOpen(true)}>
        {title}
      </Button>
      <Modal open={open} onClose={close} title={title} description={translate("discovery.manageHint")}
        size="md" bodyClassName="py-1" footerClassName="justify-between" footer={<>
          <Button variant="ghost" onClick={resetHomeShortcuts}>{translate("common.restoreDefault")}</Button>
          <Button variant="primary" onClick={close}>{translate("discovery.done")}</Button>
        </>}>
        <div className="divide-y divide-border/60">
          {available.map((id, index) => {
            const entry = entries[id];
            const label = translate(entry.title);
            const visible = shortcuts.includes(id);
            return (
              <div key={id} className="flex items-center gap-2 py-2">
                <Button variant="ghost" className="min-w-0 flex-1 shrink justify-start px-1 text-sm text-foreground"
                  icon={<entry.icon className="size-4 shrink-0 text-muted-foreground" />} onClick={() => {
                    close();
                    void navigate({ to: entry.to });
                  }}>
                  <span className="truncate">{label}</span>
                </Button>
                <IconButton size="lg" label={translate("discovery.moveUp", { title: label })}
                  disabled={index === 0} onClick={() => moveHomeShortcut(id, available[index - 1])}>
                  <ArrowUp />
                </IconButton>
                <IconButton size="lg" label={translate("discovery.moveDown", { title: label })}
                  disabled={index === available.length - 1} onClick={() => moveHomeShortcut(id, available[index + 1])}>
                  <ArrowDown />
                </IconButton>
                <Switch label={label} checked={visible} onToggle={() => setHomeShortcut(id, visible ? "hide" : "show")} />
              </div>
            );
          })}
        </div>
      </Modal>
    </>
  );
}

function useRecentTrack(enabled: boolean): Track | undefined {
  const [track, setTrack] = useState<Track>();
  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    void listHistory(1).then((history) => {
      if (!cancelled) setTrack(history[0]?.track);
    }).catch(() => { if (!cancelled) setTrack(undefined); });
    return () => { cancelled = true; };
  }, [enabled]);
  return track;
}

export function DiscoveryShortcuts(props: {
  sourceLabel: string;
  songs: Track[];
  playlists: Playlist[];
  charts: Chart[];
  showLatest: boolean;
  showPlaylists: boolean;
  showCharts: boolean;
}): React.JSX.Element {
  const translate = useT();
  const navigate = useNavigate();
  const active = useKeepAliveActive();
  const codex = useAppearanceStore((store) => store.preference.uiTheme === "codex");
  const shortcuts = useListPreferences((prefs) => prefs.shortcuts);
  const shortcutOrder = useListPreferences((prefs) => prefs.shortcutOrder);
  const supported = (id: HomeShortcut) => {
    if (id === "latest") return props.showLatest;
    if (id === "playlists") return props.showPlaylists;
    if (id === "charts") return props.showCharts;
    return true;
  };
  const visible = shortcuts.filter(supported);
  const available = shortcutOrder.filter(supported);
  const favoriteCover = useFavoritePlaylistCover(visible.includes("favorites"));
  const recent = useRecentTrack(active && visible.includes("history"));
  const covers: Partial<Record<HomeShortcut, string | null>> = {
    favorites: favoriteCover,
    history: recent?.picUrl,
    daily: props.playlists[0]?.picUrl || props.songs[0]?.picUrl || favoriteCover,
    latest: props.songs[0]?.picUrl,
    playlists: props.playlists[1]?.picUrl || props.playlists[0]?.picUrl,
    charts: props.charts[0]?.picUrl,
  };
  const cards = visible.map((id, index) => {
    const layout: DiscoveryLayout = codex ? "codex" : index === 0 ? "hero" : "compact";
    if (id === "fm") return <FmDiscoveryCard key={id} layout={layout} />;
    if (id === "broadcast") return <BroadcastDiscoveryCard key={id} layout={layout} />;
    const entry = entries[id];
    const detail = id === "history" ? recent?.title : id === "latest" ? props.songs[0]?.title : undefined;
    const singer = id === "history" ? recent?.singer : undefined;
    return (
      <DiscoveryCard key={id} layout={layout} title={translate(entry.title)} icon={entry.icon} tone={entry.tone}
        cover={covers[id]} description={detail || translate(`discovery.${entry.text}.description`)}
        subtitle={singer || translate(`discovery.${entry.text}.subtitle`)} onOpen={() => void navigate({ to: entry.to })} />
    );
  });

  return (
    <section aria-label={translate("discovery.title")} className="@container mx-6">
      <PageHeader className="px-0 pb-2.5 pt-3.5" title={translate("discovery.title")} actions={<>
        <p className="max-w-[16rem] truncate text-xs text-muted-foreground" title={props.sourceLabel}>
          {translate("discovery.source", { source: props.sourceLabel })}
        </p>
        {active && <AllShortcuts available={available} />}
      </>} />
      {cards.length > 0 && (codex ? (
        <HorizontalScroller variant="discovery" codexGrid>{cards}</HorizontalScroller>
      ) : (
        <div className={cn(
          "grid grid-cols-1 gap-2.5 @min-[30rem]:grid-cols-2 [&>article:first-child]:col-span-full",
          cards.length >= 5 && "@min-[48rem]:grid-cols-6 @min-[48rem]:[&>article]:col-span-2 @min-[48rem]:[&>article:first-child]:col-span-2 @min-[48rem]:[&>article:first-child]:row-span-2",
          cards.length >= 5 && cards.length % 3 === 1 && "@min-[48rem]:[&>article:nth-last-child(-n+2)]:col-span-3",
          cards.length >= 5 && cards.length % 3 === 0 && "@min-[48rem]:[&>article:last-child]:col-span-full",
        )}>{cards}</div>
      ))}
    </section>
  );
}
