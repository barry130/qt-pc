import { useEffect } from "react";
import { capturePauseGeneration, capturePlayActionGeneration, currentLiveRevision, usePlayerStore } from "@/stores/player";
import { consumeResumeOnRestart, readLiveFmSession, readResumeFlag, writeResumeFlag } from "@/lib/fm-resume-flag";
import { STARTUP_AUTOPLAY_KEY } from "@/lib/storageKeys";
import { trackKey } from "@/lib/text";
import type { PlaybackState, Track } from "@/types";
import * as ipc from "@/services/ipc";
import { log } from "@/lib/logger";

function emptyEngine(state: PlaybackState): boolean {
  return state.status === "stopped" && state.trackId === null && state.queueLen === 0;
}

/** 订阅播放事件；附属窗口只拉实时快照，主窗口负责启动时恢复会话。 */
export function usePlaybackEvents(
  options: { restoreSession?: boolean } = {},
): void {
  const restoreSession = options.restoreSession ?? true;
  const applySnapshot = usePlayerStore((s) => s.applySnapshot);
  const applyTick = usePlayerStore((s) => s.applyTick);
  const applyQueue = usePlayerStore((s) => s.applyQueue);

  useEffect(() => {
    const unlisteners: Array<() => void> = [];
    let disposed = false;
    let finishFmRestore: (() => void) | undefined;
    let stateEventApplied = false;
    let queueEventApplied = false;
    let watchRestoreIntent = false;
    const restoreAbort = new AbortController();
    const pendingFm = restoreSession && readResumeFlag();
    const savedFmKeys = new Set(pendingFm ? readLiveFmSession()?.usedKeys : []);
    const playIntent = capturePlayActionGeneration();
    const pauseIntent = capturePauseGeneration();
    const restoreCancelled = (): boolean => disposed || restoreAbort.signal.aborted;
    const canRestorePlayback = (): boolean => !restoreCancelled()
      && capturePlayActionGeneration() === playIntent && capturePauseGeneration() === pauseIntent;
    const canRestoreFm = (): boolean => canRestorePlayback() && pendingFm && readResumeFlag();
    const cancelObsoleteFmRestore = (tracks?: Track[]): void => {
      if (!watchRestoreIntent || restoreCancelled()) return;
      const replaced = savedFmKeys.size > 0 && tracks?.some(track => !savedFmKeys.has(trackKey(track)));
      if (!replaced && canRestorePlayback()) return;
      watchRestoreIntent = false;
      writeResumeFlag(false);
      restoreAbort.abort();
    };
    const subscribe = async (pending: Promise<() => void>): Promise<boolean> => {
      const unlisten = await pending;
      if (disposed) {
        unlisten();
        return false;
      }
      unlisteners.push(unlisten);
      return true;
    };

    const track = async (): Promise<void> => {
      if (pendingFm) {
        const { beginFmRestore, useRadioStore } = await import("@/stores/radio");
        if (disposed) return;
        const radio = useRadioStore.getState();
        if (!radio.active && !radio.loading) {
          finishFmRestore = beginFmRestore(restoreAbort);
          watchRestoreIntent = true;
        }
      }
      // 四个监听互不依赖，一次并发注册（此前逐个 await，首帧多付三次 IPC 往返）
      const registered = await Promise.all([
        subscribe(ipc.onPlaybackStateChanged((s) => {
          stateEventApplied = true;
          if (!disposed) {
            applySnapshot(s);
            cancelObsoleteFmRestore(s.track ? [s.track] : undefined);
          }
        })),
        subscribe(ipc.onPositionChanged((t) => {
          if (!disposed) {
            applyTick(t);
            cancelObsoleteFmRestore();
          }
        })),
        subscribe(ipc.onQueueChanged((q) => {
          queueEventApplied = true;
          if (!disposed) {
            applyQueue(q);
            cancelObsoleteFmRestore(q.tracks);
          }
        })),
        subscribe(ipc.onAudioError((e) => {
          const detail = `[audio-error] ${e.kind} ${e.trackId ?? "-"}：${e.message}`;
          if (e.stalled) log.warn(detail);
          else log.error(detail);
        })),
      ]);
      cancelObsoleteFmRestore();
      if (restoreCancelled() || registered.some((ok) => !ok)) return;
      let autoPlay = false;
      let fm: "reconnect" | "restart" | null = null;
      let fmSnapshot: PlaybackState | null = null;
      let queueRevision: number | undefined;
      try {
        // 恢复只是 fallback：请求发出后只要收到过实时事件（快照 / tick / 队列），
        // 迟到的恢复响应就是旧值。纯原生路径（SMTC / 热键 / 自动切歌）不经过
        // JS 的播放动作代次，所以这里用实时事件版本号而不是 id 比较（ABA 也安全）。
        const revisionAtRequest = currentLiveRevision();
        const before = pendingFm ? await ipc.getPlaybackState() : null;
        cancelObsoleteFmRestore();
        if (restoreCancelled()) return;
        const live = before && !emptyEngine(before) ? before : null;
        if (restoreSession && !live) {
          autoPlay = await ipc.getSetting(STARTUP_AUTOPLAY_KEY)
            .then((value) => value === "true")
            .catch(() => false);
          cancelObsoleteFmRestore();
          if (restoreCancelled()) return;
        }
        const restored = restoreSession && !live
          ? await ipc.restoreLastSession(autoPlay && !pendingFm && canRestorePlayback()) : null;
        cancelObsoleteFmRestore();
        if (restoreCancelled()) return;
        const snap = live ?? (restored?.track ? restored : await ipc.getPlaybackState());
        cancelObsoleteFmRestore();
        if (restoreCancelled()) return;
        if (pendingFm) {
          fmSnapshot = snap;
          if (live) fm = "reconnect";
          else if (restored?.status === "paused" || emptyEngine(snap)) fm = "restart";
        }
        // 事件是真值，不能被请求发出后才返回的旧快照覆盖。
        if (
          !disposed &&
          !stateEventApplied &&
          currentLiveRevision() === revisionAtRequest
        ) {
          applySnapshot(snap);
        }
      } catch (err) {
        log.warn(restoreSession ? "restore_last_session failed" : "get_playback_state failed", err);
      }
      if (restoreCancelled()) return;
      try {
        if (!disposed && !queueEventApplied) {
          const queue = await ipc.getQueue();
          cancelObsoleteFmRestore();
          if (restoreCancelled()) return;
          queueRevision = queue.queueRevision;
          if (!disposed && !queueEventApplied) applyQueue(queue);
          cancelObsoleteFmRestore(queue.tracks);
        } else if (!disposed && pendingFm) {
          queueRevision = (await ipc.getQueue()).queueRevision;
        }
      } catch (err) {
        log.warn("get_queue failed", err);
        return;
      }
      cancelObsoleteFmRestore();
      if (fm && canRestoreFm()) {
        const { useRadioStore, reconnectLiveFm, restorePausedFmQueue } = await import("@/stores/radio");
        if (fm === "restart") {
          const latest = await ipc.getPlaybackState();
          if (latest.status !== fmSnapshot?.status || latest.trackId !== fmSnapshot.trackId
            || latest.track?.platform !== fmSnapshot.track?.platform || latest.queueLen !== fmSnapshot.queueLen
            || latest.positionMs !== fmSnapshot.positionMs) return;
        }
        const radio = useRadioStore.getState();
        if (!canRestoreFm() || radio.active || radio.loading) return;
        if (fm === "reconnect") await reconnectLiveFm(canRestoreFm);
        else {
          if (!autoPlay && (queueRevision === undefined || !Number.isSafeInteger(queueRevision) || queueRevision < 0)) return;
          const resume = consumeResumeOnRestart();
          if (resume) {
            watchRestoreIntent = false;
            if (autoPlay) await radio.start(null, { resumeStash: resume.stash });
            else await restorePausedFmQueue(resume.stash, queueRevision!, () => !restoreCancelled(), restoreAbort.signal);
          }
        }
      }
    };
    void track().catch((err: unknown) => log.warn("playback event subscription failed", err)).finally(() => {
      watchRestoreIntent = false;
      finishFmRestore?.();
    });
    return () => {
      disposed = true;
      restoreAbort.abort();
      finishFmRestore?.();
      for (const u of unlisteners) u();
    };
  }, [applySnapshot, applyTick, applyQueue, restoreSession]);
}
