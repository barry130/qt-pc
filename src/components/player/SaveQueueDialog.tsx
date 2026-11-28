import { t as translate, useT } from "@/lib/i18n";
import { useEffect, useRef, useState } from "react";
import type { MyPlaylistSummary, Track } from "@/types";
import * as ipc from "@/services/ipc";
import { Button, Input, Select } from "@/components/ui";
import { Modal } from "@/components/ui/modal";
import { CollectChoice } from "@/components/mine/CollectChoice";
import { buildCollectChoiceAsync, type CollectChoicePlan } from "@/lib/collect-choice";
import { applyCollectChoice } from "@/lib/apply-collect-choice";
import { errMsg } from "@/lib/utils";
import { useFavoritesStore } from "@/stores/favorites";
import { toastSuccess } from "@/stores/toast";

/** The snapshot belongs to the explicit save action; playback may continue while naming it. */
export function SaveQueueDialog({ tracks, onClose }: { tracks: Track[]; onClose: () => void }): React.JSX.Element {
  const tr = useT();
  const [lists, setLists] = useState<MyPlaylistSummary[]>([]);
  const [target, setTarget] = useState("");
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState("");
  const [pending, setPending] = useState<{ pid: string; name: string; baseline: Track[]; plan: CollectChoicePlan } | null>(null);
  const epoch = useRef<number | null>(null);
  const alive = useRef(false);
  // If writing tracks fails, retry against the already created playlist.
  const created = useRef<{ pid: string; name: string } | null>(null);
  useEffect(() => {
    let cancelled = false;
    alive.current = true;
    void (async () => {
      const session = await ipc.likeSessionEpoch();
      if (cancelled) return;
      const list = await ipc.listMyPlaylists();
      if (cancelled) return;
      const currentSession = await ipc.likeSessionEpoch();
      if (cancelled) return;
      if (currentSession !== session) throw new Error(translate("tools.saveQueue.accountChanged"));
      epoch.current = session;
      setLists(list.filter((p) => p.platform === ipc.LOCAL_PLATFORM));
    })().catch((e) => { if (!cancelled) setError(errMsg(e)); })
      .finally(() => { if (!cancelled) setBusy(false); });
    return () => { cancelled = true; alive.current = false; };
  }, []);

  async function commit(value: NonNullable<typeof pending>, plan = value.plan): Promise<void> {
    if (epoch.current === null) return;
    await applyCollectChoice(value.pid, plan, value.baseline, epoch.current, () => alive.current);
    useFavoritesStore.getState().bump();
    toastSuccess(translate("tools.saveQueue.saved", { name: value.name }));
    if (alive.current) onClose();
  }
  async function save(plan?: CollectChoicePlan): Promise<void> {
    if (busy || epoch.current === null) return;
    setBusy(true); setError("");
    try {
      if (plan && pending) { await commit(pending, plan); return; }
      if (await ipc.likeSessionEpoch() !== epoch.current) throw new Error(translate("tools.saveQueue.accountChanged"));
      const chosen = lists.find((p) => p.pid === target);
      const title = chosen?.name ?? name.trim();
      if (!title) throw new Error(translate("tools.saveQueue.nameRequired"));
      if (!chosen && !created.current && lists.some((p) => p.name === title)) throw new Error(translate("tools.saveQueue.duplicateName"));
      if (!chosen && !created.current) created.current = { pid: await ipc.createPlaylist(title, epoch.current), name: title };
      const pid = chosen?.pid ?? created.current!.pid;
      const actualName = chosen?.name ?? created.current!.name;
      const baseline = await ipc.getPlaylistTracks(pid);
      const choice = await buildCollectChoiceAsync(baseline, tracks, () => alive.current);
      if (!choice || !alive.current) return;
      const value = { pid, name: actualName, baseline, plan: choice };
      if (choice.groups.length > 0) setPending(value);
      else await commit(value);
    } catch (e) { if (alive.current) setError(errMsg(e)); }
    finally { if (alive.current) setBusy(false); }
  }
  return <Modal open onClose={onClose} dismissible={!busy} closeOnBackdrop={!busy} title={tr("tools.saveQueue.title")}
    description={tr("tools.saveQueue.description", { count: tracks.length })}
    footer={!pending ? <><Button variant="ghost" disabled={busy} onClick={onClose}>{tr("tools.common.cancel")}</Button>
      <Button disabled={busy || epoch.current === null || (!target && !name.trim())} onClick={() => void save()}>{busy ? tr("tools.saveQueue.saving") : tr("tools.saveQueue.save")}</Button></> : undefined}>
    {error && <p role="alert" className="mb-3 text-sm text-destructive">{error}</p>}
    {pending ? <CollectChoice plan={pending.plan} busy={busy} onCancel={() => setPending(null)} onSave={(plan) => void save(plan)} /> :
      <div className="space-y-3">
        <Select aria-label={tr("tools.saveQueue.target")} value={target} disabled={busy} onChange={(e) => setTarget(e.target.value)}>
          <option value="">{tr("tools.saveQueue.newPlaylist")}</option>
          {lists.map((p) => <option key={p.pid} value={p.pid}>{p.name}</option>)}
        </Select>
        {!target && <Input aria-label={tr("tools.saveQueue.nameLabel")} placeholder={tr("tools.saveQueue.namePlaceholder")} maxLength={20}
          value={created.current?.name ?? name} disabled={busy || created.current !== null} onChange={(e) => setName(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter") void save(); }} />}
      </div>}
  </Modal>;
}
