import { useEffect, useRef, useState } from "react";
import { useNavigate } from "@tanstack/react-router";
import { FolderOpen, Heart, History, Music, Pause, Play, Search, Shuffle } from "lucide-react";
import { useKeepAliveActive } from "@/components/layout/keepAliveActive";
import { Button, PageHeader } from "@/components/ui";
import { LocalMixSection } from "@/components/mine/LocalMixSection";
import { songSearchDestination } from "@/lib/search-params";
import { useT } from "@/lib/i18n";
import { getLocalTracks, listHistory, listMyPlaylists, recentLocalTracks } from "@/services/ipc";
import { capturePauseGeneration, capturePlayActionGeneration, usePlayerStore } from "@/stores/player";
import { toastError } from "@/stores/toast";
import type { MyPlaylistSummary, Track } from "@/types";
import { SectionTitle } from "./CoverCard";
import { TrackList } from "./TrackList";

export function LocalHome(): React.JSX.Element {
  const active = useKeepAliveActive();
  const navigate = useNavigate();
  const tr = useT();
  const [recent, setRecent] = useState<Track[]>([]);
  const [artists, setArtists] = useState<string[]>([]);
  const [added, setAdded] = useState<Track[]>([]);
  const [playlists, setPlaylists] = useState<MyPlaylistSummary[]>([]);
  const [choosing, setChoosing] = useState(false);
  const [empty, setEmpty] = useState(false);
  const request = useRef<symbol | null>(null);
  const current = usePlayerStore((store) => store.state?.track?.platform === "local" ? store.state.track : null);
  const playing = usePlayerStore((store) => store.state?.status === "playing");
  const toggle = usePlayerStore((store) => store.toggle);

  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    setChoosing(false);
    setEmpty(false);
    void listHistory(60).then((items) => {
      if (cancelled) return;
      const local = items.map((item) => item.track).filter((track) => track.platform === "local");
      setRecent(local.slice(0, 8));
      const counts = new Map<string, number>();
      for (const track of local) if (track.singer) counts.set(track.singer, (counts.get(track.singer) ?? 0) + 1);
      setArtists([...counts].filter(([, count]) => count > 1).sort((first, next) => next[1] - first[1]).slice(0, 6).map(([name]) => name));
    }).catch(() => { if (!cancelled) { setRecent([]); setArtists([]); } });
    void recentLocalTracks().then((tracks) => { if (!cancelled) setAdded(tracks ?? []); })
      .catch(() => { if (!cancelled) setAdded([]); });
    void listMyPlaylists().then((items) => { if (!cancelled) setPlaylists(items.filter((item) => item.isLocal).slice(0, 6)); })
      .catch(() => { if (!cancelled) setPlaylists([]); });
    return () => {
      cancelled = true;
      request.current = null;
    };
  }, [active]);

  const pickSong = async (): Promise<void> => {
    if (request.current) return;
    const ticket = Symbol();
    request.current = ticket;
    const generation = capturePlayActionGeneration();
    const pause = capturePauseGeneration();
    setChoosing(true);
    try {
      const tracks = await getLocalTracks();
      if (request.current !== ticket || generation !== capturePlayActionGeneration() || pause !== capturePauseGeneration()) return;
      setEmpty(!tracks.length);
      if (tracks.length) {
        const index = Math.floor(Math.random() * tracks.length);
        await usePlayerStore.getState().play(tracks[index]);
      }
    } catch {
      if (request.current === ticket) toastError(tr("discovery.local.error"));
    } finally {
      if (request.current === ticket) {
        request.current = null;
        setChoosing(false);
      }
    }
  };

  return (
    <div className="h-full min-w-0 overflow-y-auto pb-5 codex:mx-auto codex:max-w-[1440px]">
      <PageHeader title={tr("nav.library")} actions={
        <Button variant="outline" icon={<Search className="h-4 w-4" />} onClick={() => void navigate(songSearchDestination(true))}>{tr("sidebar.search")}</Button>
      } />
      <section className="mx-6 flex flex-wrap items-center gap-4 rounded-2xl border border-border/60 bg-gradient-to-br from-primary/10 to-card p-5">
        <div className="flex h-16 w-16 shrink-0 items-center justify-center rounded-xl bg-primary/10 text-primary"><Music className="h-7 w-7" /></div>
        <div className="min-w-0 flex-1 basis-48">
          <h2 className="truncate text-lg font-semibold" title={current?.title}>{current?.title || tr("discovery.local.library")}</h2>
          <p className="mt-1 truncate text-xs text-muted-foreground" title={current?.singer}>{empty ? tr("discovery.local.empty") : current?.singer || tr("discovery.local.description")}</p>
        </div>
        <div className="flex flex-wrap gap-2">
          {current && <Button variant="primary" icon={playing ? <Pause className="h-4 w-4" /> : <Play className="h-4 w-4" />} onClick={() => void toggle()}>{tr(playing ? "discovery.local.pause" : "discovery.local.resume")}</Button>}
          <Button variant="primary" icon={<FolderOpen className="h-4 w-4" />} onClick={() => void navigate({ to: "/library" })}>{tr("discovery.local.open")}</Button>
          <Button variant="outline" icon={<Shuffle className="h-4 w-4" />} loading={choosing} onClick={() => void pickSong()}>{tr("discovery.local.pick")}</Button>
        </div>
      </section>
      <div className="mx-6 mt-3 flex flex-wrap gap-2">
        <Button icon={<Heart className="h-4 w-4" />} onClick={() => void navigate({ to: "/my/playlists" })}>{tr("discovery.favorites.title")}</Button>
        <Button icon={<History className="h-4 w-4" />} onClick={() => void navigate({ to: "/history" })}>{tr("nav.history")}</Button>
        <Button variant="ghost" onClick={() => void navigate({ to: "/settings/$section", params: { section: "source-package" } })}>{tr("settings.section.sourcePackage")}</Button>
      </div>
      {artists.length > 0 && <section className="mt-5 px-6"><SectionTitle title="最近常听歌手" />
        <div className="flex flex-wrap gap-2">{artists.map((artist) => <Button key={artist} variant="outline" onClick={() => void navigate(songSearchDestination(true, artist))}>{artist}</Button>)}</div>
      </section>}
      {playlists.length > 0 && <section className="mt-5 px-6"><SectionTitle title="本地歌单" />
        <div className="flex flex-wrap gap-2">{playlists.map((playlist) => <Button key={playlist.pid} variant="outline" onClick={() => void navigate({ to: "/my/playlist/$id", params: { id: playlist.pid } })}><span className="max-w-40 truncate" title={playlist.name}>{playlist.name}</span></Button>)}</div>
      </section>}
      {added.length > 0 && <section className="mt-6 px-6"><SectionTitle title="最近添加" /><TrackList tracks={added} /></section>}
      {recent.length > 0 && <section className="mt-6 px-6">
        <SectionTitle title={tr("discovery.local.recent")} />
        <TrackList tracks={recent} />
      </section>}
      <LocalMixSection />
    </div>
  );
}
