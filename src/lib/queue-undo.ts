import * as ipc from "@/services/ipc";
import { trackSelectionKey } from "@/lib/track-selection";
import { useAuthStore } from "@/stores/auth";
import { capturePauseGeneration, capturePlayActionGeneration, usePlayerStore } from "@/stores/player";
import { toastUndo } from "@/stores/toast";

export async function editQueueWithUndo(operation: "clear" | "after" | "dedupe") {
  const session = useAuthStore.getState().session;
  const generation = capturePlayActionGeneration();
  const pause = capturePauseGeneration();
  const before = usePlayerStore.getState();
  const valid = () => useAuthStore.getState().session === session && capturePlayActionGeneration() === generation && capturePauseGeneration() === pause;
  const snapshot = await ipc.getQueue();
  if (!valid() || snapshot.index !== before.queueIndex || snapshot.tracks.length !== before.queue.length ||
    snapshot.tracks.some((track, index) => trackSelectionKey(track) !== trackSelectionKey(before.queue[index]))) {
    throw new Error("队列或播放状态已改变，请重新操作");
  }
  if (operation === "clear") await ipc.clearQueue();
  else if (operation === "after") await ipc.queueClearAfter();
  else await ipc.queueDeduplicate();
  if (snapshot.queueRevision === undefined || !snapshot.tracks.length) return;
  const revision = snapshot.queueRevision + 1;
  const index = snapshot.index ?? 0;
  toastUndo(operation === "clear" ? "已清空队列" : operation === "after" ? "已清空后续" : "队列已去重", async () => {
    const latest = await ipc.getQueue();
    const current = latest.index === null ? null : latest.tracks[latest.index];
    if (!valid() || latest.queueRevision !== revision || (operation === "clear" ? latest.tracks.length > 0 :
      !current || trackSelectionKey(current) !== trackSelectionKey(snapshot.tracks[index]))) {
      throw new Error("队列或播放状态已改变，未覆盖新选择");
    }
    const position = operation === "clear" ? before.positionMs : usePlayerStore.getState().positionMs;
    const result = await usePlayerStore.getState().playQueue(snapshot.tracks, index, undefined,
      () => useAuthStore.getState().session === session && capturePauseGeneration() === pause, undefined, revision, position);
    if (!result.applied) throw new Error("队列已更新，未恢复旧队列");
    if (before.state?.status === "playing" && capturePlayActionGeneration() === result.ticket && capturePauseGeneration() === pause && useAuthStore.getState().session === session) {
      await ipc.resume();
    }
  });
}
