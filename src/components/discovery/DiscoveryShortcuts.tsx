import { useNavigate } from "@tanstack/react-router";
import { CalendarDays, Disc3, FileMusic, Flame, Heart, Sparkles } from "lucide-react";
import type { Chart, Playlist, Track } from "@/types";
import { useT } from "@/lib/i18n";
import { useFavoritePlaylistCover } from "@/hooks/useFavoritePlaylistCover";
import { useAppearanceStore } from "@/stores/appearance";
import { PageHeader } from "@/components/ui";
import { DiscoveryCard } from "./DiscoveryCard";
import { BroadcastDiscoveryCard, FmDiscoveryCard } from "./DiscoveryListeningCards";
import { HorizontalScroller } from "./HorizontalScroller";
import { DiscoveryGlassHero } from "./DiscoveryGlassHero";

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
  const favoriteCover = useFavoritePlaylistCover();
  const codex = useAppearanceStore((s) => s.preference.uiTheme === "codex");

  return (
    <section aria-label={translate("discovery.title")} className="@container mx-6">
      <PageHeader
        className="px-0 pb-2.5 pt-3.5"
        title={translate("discovery.title")}
        actions={<p className="text-xs text-muted-foreground">{translate("discovery.source", { source: props.sourceLabel })}</p>}
      />
      {codex ? (
        <HorizontalScroller variant="discovery" codexGrid>
          <DiscoveryCard title={translate("discovery.favorites.title")} icon={Heart} tone="plum"
            cover={favoriteCover}
            description={translate("discovery.favorites.description")} subtitle={translate("discovery.favorites.subtitle")}
            onOpen={() => { void navigate({ to: "/my/playlists" }); }} />
          <DiscoveryCard title={translate("nav.dailyRecommend")} icon={CalendarDays} tone="sage"
            cover={props.playlists[0]?.picUrl}
            description={translate("discovery.daily.description")} subtitle={translate("discovery.daily.subtitle")}
            onOpen={() => { void navigate({ to: "/daily-recommend" }); }} />
          <FmDiscoveryCard />
          <BroadcastDiscoveryCard />
          {props.showLatest ? (
            <DiscoveryCard title={translate("nav.dailyNew")} icon={Sparkles} tone="clay"
              cover={props.songs[0]?.picUrl}
              description={props.songs[0]?.title || translate("discovery.latest.description")}
              subtitle={translate("discovery.latest.subtitle")}
              onOpen={() => { void navigate({ to: "/daily" }); }} />
          ) : null}
          {props.showPlaylists ? (
            <DiscoveryCard title={translate("nav.playlists")} icon={Disc3} tone="olive"
              cover={props.playlists[1]?.picUrl ?? props.playlists[0]?.picUrl}
              description={translate("discovery.playlists.description")} subtitle={translate("discovery.playlists.subtitle")}
              onOpen={() => { void navigate({ to: "/playlists" }); }} />
          ) : null}
          {props.showCharts ? (
            <DiscoveryCard title={translate("nav.charts")} icon={Flame} tone="slate"
              cover={props.charts[0]?.picUrl}
              description={translate("discovery.charts.description")} subtitle={translate("discovery.charts.subtitle")}
              onOpen={() => { void navigate({ to: "/charts" }); }} />
          ) : null}
          <DiscoveryCard title={translate("nav.library")} icon={FileMusic} tone="charcoal"
            description={translate("discovery.library.description")} subtitle={translate("discovery.library.subtitle")}
            onOpen={() => { void navigate({ to: "/library" }); }} />
        </HorizontalScroller>
      ) : (
        <DiscoveryGlassHero {...props} favoriteCover={favoriteCover} />
      )}
    </section>
  );
}
