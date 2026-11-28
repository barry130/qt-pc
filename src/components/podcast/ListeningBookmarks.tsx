import { t as translate, useT } from "@/lib/i18n";
import { useEffect, useState } from "react";
import { Bookmark, Trash2 } from "lucide-react";
import { Button, Input } from "@/components/ui";
import { Modal } from "@/components/ui/modal";
import { capturePlayActionGeneration, usePlayerStore } from "@/stores/player";
import { bookmarkPosition, type ListeningBookmark } from "@/lib/listening-tools";
import { readListeningBookmarks, updateListeningBookmark } from "@/services/listeningBookmarks";
import { formatTime } from "@/lib/lrc";
import { errMsg } from "@/lib/utils";

export function ListeningBookmarks({ audioUrl }: { audioUrl: string }): React.JSX.Element {
  const tr = useT();
  const [open, setOpen] = useState(false);
  useEffect(() => setOpen(false), [audioUrl]);
  return <>
    <Button size="xs" variant="outline" icon={<Bookmark />} onClick={() => setOpen(true)}>{tr("tools.bookmarks.open")}</Button>
    {open && <BookmarkDialog key={audioUrl} audioUrl={audioUrl} onClose={() => setOpen(false)} />}
  </>;
}
function BookmarkDialog({ audioUrl, onClose }: { audioUrl: string; onClose: () => void }): React.JSX.Element {
  const tr = useT();
  const [list, setList] = useState<ListeningBookmark[]>([]);
  const [label, setLabel] = useState("");
  const [busy, setBusy] = useState(true);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState("");
  const state = usePlayerStore((s) => s.state);
  const isCurrent = state?.track?.platform === "podcast" && state.track.id === audioUrl &&
    (state.status === "playing" || state.status === "paused");
  const canSeek = isCurrent && state.playTarget?.id === audioUrl &&
    state.playTarget.platform === "podcast" && state.cast?.capabilities.seek !== false;
  useEffect(() => {
    let alive = true;
    void readListeningBookmarks(audioUrl).then((rows) => { if (alive) { setList(rows); setLoaded(true); } })
      .catch((e) => { if (alive) setError(errMsg(e)); }).finally(() => { if (alive) setBusy(false); });
    return () => { alive = false; };
  }, [audioUrl]);
  async function seek(position: number): Promise<void> {
    const player = usePlayerStore.getState();
    const live = player.state;
    if (live?.track?.id !== audioUrl || live.track.platform !== "podcast" ||
        live.playTarget?.id !== audioUrl || live.playTarget.platform !== "podcast" ||
        live.cast?.capabilities.seek === false || !["playing", "paused"].includes(live.status)) return;
    try {
      const duration = player.durationMs;
      const target = Math.max(0, duration > 0 ? Math.min(position, duration - 1) : position);
      if (!await player.seekTo(target, capturePlayActionGeneration(), live.playTarget)) throw new Error(translate("tools.bookmarks.seekUnsupported"));
      setError("");
    } catch (e) { setError(errMsg(e)); }
  }
  async function update(position: number, text: string | null): Promise<void> {
    if (busy || !loaded) return;
    setBusy(true); setError("");
    try { setList(await updateListeningBookmark(audioUrl, position, text)); setLabel(""); }
    catch (e) { setError(errMsg(e)); }
    finally { setBusy(false); }
  }
  function add(): void {
    const player = usePlayerStore.getState();
    if (player.state?.track?.id !== audioUrl || player.state.track.platform !== "podcast" ||
        !["playing", "paused"].includes(player.state.status)) return;
    try { void update(bookmarkPosition(player.interpolatedPositionMs(), player.durationMs), label); }
    catch (e) { setError(errMsg(e)); }
  }
  return <Modal open title={tr("tools.bookmarks.title")} onClose={onClose} dismissible={!busy} closeOnBackdrop={!busy}
    description={tr("tools.bookmarks.description")}>
    <div className="flex flex-wrap gap-2">
      <Button size="sm" variant="outline" disabled={!canSeek} onClick={() => void seek(usePlayerStore.getState().interpolatedPositionMs() - 15000)}>{tr("listening.podcast.rewind")}</Button>
      <Button size="sm" variant="outline" disabled={!canSeek} onClick={() => void seek(usePlayerStore.getState().interpolatedPositionMs() + 30000)}>{tr("listening.podcast.forward")}</Button>
    </div>
    <div className="my-3 flex gap-2">
      <Input aria-label={tr("tools.bookmarks.noteLabel")} placeholder={tr("tools.bookmarks.notePlaceholder")} maxLength={120} value={label} onChange={(e) => setLabel(e.target.value)} />
      <Button disabled={busy || !loaded || !isCurrent} onClick={add}>{tr("tools.bookmarks.add")}</Button>
    </div>
    {error && <p role="alert" className="mb-2 text-sm text-destructive">{error}</p>}
    {!isCurrent && <p className="mb-2 text-xs text-muted-foreground">{tr("tools.bookmarks.playToUse")}</p>}
    {isCurrent && !canSeek && <p className="mb-2 text-xs text-muted-foreground">{tr("tools.bookmarks.seekUnsupportedHint")}</p>}
    {loaded && list.length === 0 && <p className="text-sm text-muted-foreground">{tr("tools.bookmarks.empty")}</p>}
    <ul className="space-y-2">{list.map((item) => <li key={item.positionMs} className="flex items-center gap-2">
      <Button variant="secondary" disabled={!canSeek} onClick={() => void seek(item.positionMs)}>{formatTime(item.positionMs)}</Button>
      <span className="min-w-0 flex-1 break-words text-sm">{item.label || tr("tools.bookmarks.defaultLabel")}</span>
      <Button variant="ghost" size="xs" disabled={busy} aria-label={tr("tools.bookmarks.delete", { time: formatTime(item.positionMs) })} onClick={() => void update(item.positionMs, null)}><Trash2 className="h-4 w-4" /></Button>
    </li>)}</ul>
  </Modal>;
}
