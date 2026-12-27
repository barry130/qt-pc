import { useEffect, useRef, useState } from "react";
import { t } from "@/lib/i18n";
import {
  classifyNativeAnalysisPayload,
  fuseSongStyleWindowRecords,
  hasIdentifiedSongStyle,
  needsSongStyleRefresh,
  songStyleAnalysisTargets,
  songStyleKeyOf,
} from "@/lib/song-style";
import {
  currentRecommendAccountId,
  flushRecommendQueue,
  getActivePlayAttribution,
  resetRecommendUploadBackoff,
  subscribeActivePlayAttribution,
} from "@/lib/server-recommend";
import * as ipc from "@/services/ipc";
import { sessionValidForMs, useAuthStore } from "@/stores/auth";
import { usePlayerStore } from "@/stores/player";
import { useRadioStore } from "@/stores/radio";
import type { Track } from "@/types";
import {
  clearPendingManualTrack,
  formatStyleAnalysisError,
  isStyleModelReady,
  isUnsupportedStylePlatform,
  rejectManualWaiter,
  resolveManualWaiter,
  takePendingManualTrack,
  useSongStyleStore,
  waitingForStyleCache,
} from "@/stores/song-style";
import { log } from "@/lib/logger";

/**
 * 全局曲风识别与推荐上下文协调器（挂在 `AppShell` 一处）：
 * - 启动加载 `track_styles` 缓存与 `AUTO_STYLE_EQ_KEY`；
 * - 同步登录账号与 FM 上下文给 Rust 播放结算器（`recommend_set_play_context`）；
 * - 启动时检查并后台安装 Discogs-EffNet，切歌后只使用该模型识别 400 类曲风。
 */
export function useSongStyleCoordinator(): void {
  const hydrate = useSongStyleStore((s) => s.hydrate);
  const loaded = useSongStyleStore((s) => s.loaded);
  const styleAnalysisEnabled = useSongStyleStore((s) => s.styleAnalysisEnabled);
  const modelStatus = useSongStyleStore((s) => s.modelStatus);
  const autoStyleEq = useSongStyleStore((s) => s.autoStyleEq);
  const trackKey = usePlayerStore((s) => songStyleKeyOf(s.state?.track));
  const playbackTrack = usePlayerStore((s) => s.state?.track ?? null);
  const status = usePlayerStore((s) => s.state?.status ?? "stopped");
  const awaitingCache = usePlayerStore((player) => waitingForStyleCache(player.state, trackKey));
  const cachedWhilePaused = usePlayerStore((player) => player.state?.status === "paused" && player.state.streamCacheComplete === true);
  const casting = usePlayerStore((player) => Boolean(player.state?.cast));
  const currentStyleRecord = useSongStyleStore((s) => s.records[trackKey] ?? null);
  const session = useAuthStore((s) => s.session);
  const profile = useAuthStore((s) => s.profile);
  const radioActive = useRadioStore((s) => s.active);
  const radioRecommendationId = useRadioStore((s) => s.serverRecommendationId);

  const recommendAccountId = currentRecommendAccountId();
  const flushTimerRef = useRef<number | null>(null);
  const prevTrackKeyRef = useRef<string>("");
  const previousTrackRef = useRef<Track | null>(null);
  const latestTrackRef = useRef<Track | null>(null);
  latestTrackRef.current = playbackTrack;
  const modelReadyRef = useRef(false);
  const modelVersionRef = useRef("");
  const autoInstallRequestedRef = useRef(false);
  const retryStateRef = useRef(new Map<string, { attempts: number; nextPositionMs: number }>());
  const cacheFallbackKeysRef = useRef(new Set<string>());
  const lastEvaluateLogRef = useRef<string>("");
  const [cacheFallbackTick, setCacheFallbackTick] = useState(0);
  const modelReady = styleAnalysisEnabled && isStyleModelReady(modelStatus);
  const modelVersion = modelReady ? (modelStatus?.modelVersion ?? "") : "";
  modelReadyRef.current = modelReady;
  modelVersionRef.current = modelVersion;

  useEffect(() => {
    void hydrate();
  }, [hydrate]);

  useEffect(() => {
    if (!loaded || !styleAnalysisEnabled) return;
    let active = true;
    let observedProgressEvent = false;
    let unlisten: (() => void) | null = null;
    try {
      const queryStatus =
        typeof ipc.styleModelVerify === "function"
          ? ipc.styleModelVerify()
          : ipc.styleModelStatus();
      void queryStatus
        .then((next) => {
          if (!active || !useSongStyleStore.getState().styleAnalysisEnabled) return;
          if (!observedProgressEvent) useSongStyleStore.getState().setModelStatus(next);
          if ((!next.installed || !next.runtimeReady) && !next.downloading && !autoInstallRequestedRef.current) {
            autoInstallRequestedRef.current = true;
            void ipc.styleModelInstall()
              .then(async (installed) => {
                if (!active || !useSongStyleStore.getState().styleAnalysisEnabled) return;
                let finalStatus = installed;
                if (
                  !installed.downloading &&
                  !isStyleModelReady(installed) &&
                  typeof ipc.styleModelVerify === "function"
                ) {
                  finalStatus = await ipc.styleModelVerify().catch(() => installed);
                }
                if (active && useSongStyleStore.getState().styleAnalysisEnabled) {
                  useSongStyleStore.getState().setModelStatus(finalStatus);
                }
              })
              .catch((error) => {
                log.warn("[style-analysis] background model install failed", error);
              });
          }
        })
        .catch((error) => log.warn("[style-analysis] model status query failed", error));
    } catch (error) {
      log.warn("[style-analysis] model status query unavailable", error);
    }
    try {
      void ipc.onStyleModelProgress((next) => {
        observedProgressEvent = true;
        if (active && useSongStyleStore.getState().styleAnalysisEnabled) {
          useSongStyleStore.getState().setModelStatus(next);
        }
      })
        .then((stop) => {
          if (active) unlisten = stop;
          else stop();
        })
        .catch((error) => log.warn("[style-analysis] model status listener failed", error));
    } catch (error) {
      log.warn("[style-analysis] model status listener unavailable", error);
    }
    return () => {
      active = false;
      unlisten?.();
    };
  }, [loaded, styleAnalysisEnabled]);

  useEffect(() => {
    const pushContext = (): void => {
      const attribution = getActivePlayAttribution();
      const playSource = radioActive
        ? "fm"
        : attribution.playSource === "other"
          ? "manual"
          : attribution.playSource;
      const recommendationId = radioActive
        ? radioRecommendationId
        : attribution.recommendationId;
      try {
        void ipc
          .recommendSetPlayContext({
            playSource,
            recommendationId,
            accountId: currentRecommendAccountId(),
          })
          .catch(() => {});
      } catch {
        // 测试环境中部分 ipc mock 未声明该命令时静默忽略
      }
    };
    pushContext();
    const unsubscribe = subscribeActivePlayAttribution(pushContext);
    // 播放上报仍受会话写入时限约束。页面可继续读取推荐，原生结算器需及时切换归属。
    if (!sessionValidForMs(session)) return unsubscribe;
    let timer: number;
    const checkExpiry = (): void => {
      window.clearTimeout(timer);
      const remaining = sessionValidForMs(session);
      if (remaining > 0) {
        timer = window.setTimeout(checkExpiry, Math.min(remaining, 2_147_483_647));
      } else {
        window.removeEventListener("focus", checkExpiry);
        pushContext();
      }
    };
    window.addEventListener("focus", checkExpiry);
    checkExpiry();
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("focus", checkExpiry);
      unsubscribe();
    };
  }, [recommendAccountId, radioActive, radioRecommendationId, session, profile]);

  useEffect(() => {
    resetRecommendUploadBackoff();
    const triggerFlush = (): void => {
      try {
        void flushRecommendQueue().catch(() => {});
      } catch {
        // 忽略测试环境部分 mock
      }
    };
    const initialTimer = window.setTimeout(triggerFlush, 5_000);
    const intervalTimer = window.setInterval(triggerFlush, 120_000);
    return () => {
      window.clearTimeout(initialTimer);
      window.clearInterval(intervalTimer);
    };
  }, [recommendAccountId, session, profile]);

  useEffect(() => {
    return () => {
      if (flushTimerRef.current !== null) {
        window.clearTimeout(flushTimerRef.current);
        flushTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    let active = true;
    let unlistenResult: (() => void) | null = null;
    let unlistenError: (() => void) | null = null;

    try {
      void ipc
        .onStyleAnalysisResult((payload) => {
          if (!active || !useSongStyleStore.getState().styleAnalysisEnabled) return;
          const mode = payload.mode ?? "playback-tap";
          log.debug(`[style-analysis] result session=${payload.sessionId} key=${payload.trackKey} mode=${mode} engine=${payload.engine} modelStatus=${payload.modelAttemptStatus ?? "unreported"} modelVersion=${payload.modelAttemptedVersion ?? "none"}`);
          const scheduleRecommendFlush = (): void => {
            if (flushTimerRef.current !== null) {
              window.clearTimeout(flushTimerRef.current);
            }
            flushTimerRef.current = window.setTimeout(() => {
              flushTimerRef.current = null;
              void flushRecommendQueue().catch(() => {});
            }, 3_000);
          };

          if (mode === "offline-manual") {
            const store = useSongStyleStore.getState();
            const currentTrack = usePlayerStore.getState().state?.track ?? null;
            const targetTrack =
              takePendingManualTrack(payload.trackKey) ??
              (songStyleKeyOf(currentTrack) === payload.trackKey ? currentTrack : null);
            const fullRecord = classifyNativeAnalysisPayload(
              { ...payload, fullTrack: true },
              0,
              Date.now(),
              { offsetMs: payload.offsetMs },
            );
            if (fullRecord && targetTrack) {
              const finalized = {
                ...fullRecord,
                analysisComplete: true,
                analysisWindowCount: 1,
              };
              void store.saveRecord(targetTrack, finalized, { cacheFeature: true });
              resolveManualWaiter(payload.sessionId, finalized);
              scheduleRecommendFlush();
            } else {
              const message = t("songStyle.attempt.empty", { model: "Discogs-EffNet" });
              if (store.manualAnalyzingKey === payload.trackKey) {
                store.setManualAnalyzingKey(null);
              }
              store.setManualError({ trackKey: payload.trackKey, message });
              rejectManualWaiter(payload.sessionId, message);
            }
            return;
          }

          const current = usePlayerStore.getState().state?.track ?? null;
          const currentKey = songStyleKeyOf(current);
          if (!current || currentKey !== payload.trackKey) {
            log.debug(`[style-analysis] stale result key=${payload.trackKey} current=${currentKey}`);
            const store = useSongStyleStore.getState();
            if (store.analyzingKey === payload.trackKey) store.setAnalyzingKey(null);
            return;
          }

          if (mode === "playback-cache" || payload.fullTrack === true) {
            const store = useSongStyleStore.getState();
            const fullRecord = classifyNativeAnalysisPayload(
              { ...payload, fullTrack: true },
              0,
              Date.now(),
              { offsetMs: payload.offsetMs },
            );
            if (fullRecord) {
              const finalized = {
                ...fullRecord,
                analysisComplete: true,
                analysisWindowCount: 1,
              };
              retryStateRef.current.delete(payload.trackKey);
              cacheFallbackKeysRef.current.delete(payload.trackKey);
              void store.saveRecord(current, finalized, { cacheFeature: true });
              scheduleRecommendFlush();
            } else {
              cacheFallbackKeysRef.current.add(payload.trackKey);
              if (store.analyzingKey === payload.trackKey) store.setAnalyzingKey(null);
              setCacheFallbackTick((tick) => tick + 1);
            }
            return;
          }

          const scheduleRetry = (): void => {
            const playback = usePlayerStore.getState();
            const previous = retryStateRef.current.get(payload.trackKey);
            retryStateRef.current.set(payload.trackKey, {
              attempts: (previous?.attempts ?? 0) + 1,
              nextPositionMs: playback.positionMs + 12_000,
            });
          };
          const windowRecord = classifyNativeAnalysisPayload(payload, 0, Date.now(), {
            offsetMs: payload.offsetMs,
          });
          if (windowRecord) {
            const store = useSongStyleStore.getState();
            const previous = store.records[payload.trackKey];
            const windows = previous?.analysisWindows?.length
              ? previous.analysisWindows.length
              : previous && previous.analysisComplete !== true && previous.modelVersion
                ? previous.analysisWindowCount ?? 1
                : 0;
            const canAppendPrevious = previous?.source === "model" &&
              previous.modelVersion === windowRecord.modelVersion &&
              previous.analysisComplete !== true &&
              windows > 0;
            const combined = fuseSongStyleWindowRecords(
              canAppendPrevious
                ? [previous, windowRecord]
                : [windowRecord],
              current.duration <= 0 ||
                windows + 1 >= songStyleAnalysisTargets(current.duration).length,
            );
            if (!combined) {
              scheduleRetry();
              store.setAnalyzingKey(null);
              return;
            }
            retryStateRef.current.delete(payload.trackKey);
            void store.saveRecord(current, combined, {
              cacheFeature: combined.analysisComplete === true,
            });
            scheduleRecommendFlush();
          } else {
            log.warn(`[style-analysis] result rejected locally key=${payload.trackKey} reason=missing-discogs-model-result`);
            scheduleRetry();
            const store = useSongStyleStore.getState();
            if (store.analyzingKey === payload.trackKey) store.setAnalyzingKey(null);
          }
        })
        .then((unlisten) => {
          log.debug("[style-analysis] result listener ready");
          if (active) unlistenResult = unlisten;
          else unlisten();
        })
        .catch((error) => log.warn("[style-analysis] result listener failed", error));
    } catch (error) {
      log.warn("[style-analysis] result listener unavailable", error);
    }

    try {
      void ipc
        .onStyleAnalysisError((payload) => {
          if (!active || !useSongStyleStore.getState().styleAnalysisEnabled) return;
          const mode = payload.mode ?? "playback-tap";
          log.warn(`[style-analysis] capture failed session=${payload.sessionId} key=${payload.trackKey} mode=${mode} reason=${payload.reason}`);
          if (mode === "offline-manual") {
            const message = formatStyleAnalysisError(payload.reason);
            const store = useSongStyleStore.getState();
            if (store.manualAnalyzingKey === payload.trackKey) {
              store.setManualAnalyzingKey(null);
            }
            store.setManualError({ trackKey: payload.trackKey, message });
            clearPendingManualTrack(payload.trackKey);
            rejectManualWaiter(payload.sessionId, message);
            return;
          }
          if (mode === "playback-cache") {
            const store = useSongStyleStore.getState();
            if (store.analyzingKey === payload.trackKey) {
              store.setAnalyzingKey(null);
            }
            if (
              payload.reason !== "model-not-installed" &&
              payload.reason !== "model-runtime-unavailable"
            ) {
              cacheFallbackKeysRef.current.add(payload.trackKey);
              setCacheFallbackTick((tick) => tick + 1);
            }
            return;
          }
          const playback = usePlayerStore.getState();
          if (songStyleKeyOf(playback.state?.track) !== payload.trackKey) {
            const staleStore = useSongStyleStore.getState();
            if (staleStore.analyzingKey === payload.trackKey) staleStore.setAnalyzingKey(null);
            return;
          }
          const previous = retryStateRef.current.get(payload.trackKey);
          retryStateRef.current.set(payload.trackKey, {
            attempts: (previous?.attempts ?? 0) + 1,
            nextPositionMs: playback.positionMs + 12_000,
          });
          const store = useSongStyleStore.getState();
          if (store.analyzingKey === payload.trackKey) {
            store.setAnalyzingKey(null);
          }
        })
        .then((unlisten) => {
          log.debug("[style-analysis] error listener ready");
          if (active) unlistenError = unlisten;
          else unlisten();
        })
        .catch((error) => log.warn("[style-analysis] error listener failed", error));
    } catch (error) {
      log.warn("[style-analysis] error listener unavailable", error);
    }

    return () => {
      active = false;
      if (unlistenResult) unlistenResult();
      if (unlistenError) unlistenError();
    };
  }, []);

  useEffect(() => {
    const track = usePlayerStore.getState().state?.track ?? null;
    const isCached = Boolean(useSongStyleStore.getState().records[trackKey]);
    const evaluateSummary = `${trackKey}|${status}|${loaded}|${isCached}|${styleAnalysisEnabled}`;
    if (lastEvaluateLogRef.current !== evaluateSummary) {
      lastEvaluateLogRef.current = evaluateSummary;
      log.debug(`[style-analysis] evaluate key=${trackKey} status=${status} loaded=${loaded} cached=${isCached}`);
    }

    if (!styleAnalysisEnabled) {
      try {
        void ipc.styleAnalysisStop().catch(() => {});
      } catch {
        log.debug("[style-analysis] stop unavailable");
      }
      useSongStyleStore.getState().setAnalyzingKey(null);
      return;
    }

    if (prevTrackKeyRef.current !== trackKey) {
      const hadPreviousTrack = prevTrackKeyRef.current.length > 0;
      const previousTrack = previousTrackRef.current;
      const previousKey = prevTrackKeyRef.current;
      prevTrackKeyRef.current = trackKey;
      previousTrackRef.current = latestTrackRef.current;
      if (hadPreviousTrack && previousTrack && songStyleKeyOf(previousTrack) === previousKey) {
        const previousRecord = useSongStyleStore.getState().records[previousKey];
        const previousWindowCount = previousRecord
          ? previousRecord.analysisWindowCount ?? previousRecord.analysisWindows?.length ?? 0
          : 0;
        const requiredEarlyWindows = Math.min(2, songStyleAnalysisTargets(previousTrack.duration).length);
        if (previousRecord && previousRecord.analysisComplete !== true &&
            previousWindowCount >= requiredEarlyWindows) {
          void useSongStyleStore.getState().saveRecord(previousTrack, {
            ...previousRecord,
            analysisComplete: true,
          }, {
            cacheFeature: true,
          });
        }
      }
      try {
        void ipc.styleAnalysisStop().catch(() => {});
      } catch {
        // 忽略测试部分 mock
      }
      useSongStyleStore.getState().setAnalyzingKey(null);
      if (hadPreviousTrack) {
        if (flushTimerRef.current !== null) {
          window.clearTimeout(flushTimerRef.current);
        }
        flushTimerRef.current = window.setTimeout(() => {
          flushTimerRef.current = null;
          void flushRecommendQueue().catch(() => {});
        }, 3_000);
      }
    }

    if (!loaded || !track || !trackKey || isUnsupportedStylePlatform(track.platform)) {
      return;
    }

    const store = useSongStyleStore.getState();
    const cached = store.records[trackKey];
    if (cached) {
      if (autoStyleEq && store.lastAutoEqTrackKey !== trackKey && hasIdentifiedSongStyle(cached)) {
        void store.applyAutoStyleEq(cached.style, trackKey);
      }
      const targetCount = songStyleAnalysisTargets(track.duration).length;
      if (track.duration > 0 && cached.analysisComplete !== true &&
          (cached.analysisWindowCount ?? cached.analysisWindows?.length ?? 0) >= targetCount) {
        void useSongStyleStore.getState().saveRecord(track, { ...cached, analysisComplete: true }, {
          cacheFeature: true,
        });
        return;
      }
      if (!needsSongStyleRefresh(cached, modelReady, modelVersion)) return;
    }

    if (awaitingCache || casting || (status !== "playing" && !cachedWhilePaused)) return;
    if (!modelReady) return;
    const activeStyleStore = useSongStyleStore.getState();
    if (activeStyleStore.analyzingKey === trackKey || activeStyleStore.manualAnalyzingKey === trackKey) {
      return;
    }

    const latestPlaybackState = usePlayerStore.getState().state;
    if (
      !latestPlaybackState ||
      waitingForStyleCache(latestPlaybackState, trackKey) ||
      songStyleKeyOf(latestPlaybackState.track) !== trackKey
    ) {
      return;
    }

    const canUseCachedAnalysis =
      typeof ipc.styleAnalysisStartCached === "function" &&
      !latestPlaybackState.cast &&
      !cacheFallbackKeysRef.current.has(trackKey);
    if (canUseCachedAnalysis) {
      useSongStyleStore.getState().setAnalyzingKey(trackKey);
      log.debug(`[style-analysis] cached full-track start requested key=${trackKey}`);
      void ipc
        .styleAnalysisStartCached(track)
        .then((sessionId) => log.debug(`[style-analysis] cached start accepted key=${trackKey} session=${sessionId}`))
        .catch((error) => {
          log.warn(`[style-analysis] cached start failed key=${trackKey}`, error);
          const currentStore = useSongStyleStore.getState();
          if (currentStore.analyzingKey === trackKey) currentStore.setAnalyzingKey(null);
          if (String(error) === "cache-incomplete" || String(error) === "cache-unavailable") return;
          cacheFallbackKeysRef.current.add(trackKey);
          setCacheFallbackTick((tick) => tick + 1);
        });
      return;
    }

    const targets = songStyleAnalysisTargets(track.duration);
    const windowCount = cached?.analysisWindowCount ?? cached?.analysisWindows?.length ?? 0;
    if (windowCount >= targets.length) return;
    const previousWindows = cached?.analysisWindows ?? [];
    const savedOffsetSec = previousWindows.length > 0
      ? previousWindows[previousWindows.length - 1].offsetSec
      : targets[Math.min(windowCount - 1, targets.length - 1)] ?? 0;
    const lastWindowOffsetMs = Number.isFinite(savedOffsetSec)
      ? Math.max(0, savedOffsetSec * 1000)
      : 0;
    const targetMs = Math.max(
      targets[windowCount] * 1000,
      windowCount > 0 ? lastWindowOffsetMs + 12_000 : 0,
    );
    const tryStartPlaybackTap = (): void => {
      const currentStyleStore = useSongStyleStore.getState();
      if (
        !currentStyleStore.styleAnalysisEnabled ||
        currentStyleStore.analyzingKey === trackKey ||
        currentStyleStore.manualAnalyzingKey === trackKey
      ) {
        return;
      }
      const playerSnapshot = usePlayerStore.getState();
      const latestState = playerSnapshot.state;
      if (!latestState || latestState.status !== "playing" || songStyleKeyOf(latestState.track) !== trackKey) {
        return;
      }
      const retryState = retryStateRef.current.get(trackKey);
      if (retryState && retryState.attempts >= 3) return;
      const requiredPositionMs = Math.max(targetMs, retryState?.nextPositionMs ?? 0);
      const currentPositionMs = playerSnapshot.positionMs;
      if (currentPositionMs < requiredPositionMs) return;

      currentStyleStore.setAnalyzingKey(trackKey);
      log.debug(`[style-analysis] start requested key=${trackKey} window=${windowCount + 1}/${targets.length} offsetMs=${Math.round(currentPositionMs)}`);
      void ipc
        .styleAnalysisStart(trackKey, Math.max(0, Math.round(currentPositionMs)))
        .then((sessionId) => log.debug(`[style-analysis] start accepted key=${trackKey} session=${sessionId}`))
        .catch((error) => {
          log.warn(`[style-analysis] start failed key=${trackKey}`, error);
          const previous = retryStateRef.current.get(trackKey);
          const attempts = (previous?.attempts ?? 0) + 1;
          retryStateRef.current.set(trackKey, {
            attempts,
            nextPositionMs: usePlayerStore.getState().positionMs + 12_000,
          });
          const activeStore = useSongStyleStore.getState();
          if (activeStore.analyzingKey === trackKey) activeStore.setAnalyzingKey(null);
        });
    };

    tryStartPlaybackTap();
    const unsubscribePosition = usePlayerStore.subscribe((nextPlayerState, previousPlayerState) => {
      if (nextPlayerState.positionMs === previousPlayerState.positionMs) return;
      tryStartPlaybackTap();
    });
    return () => {
      unsubscribePosition();
    };
  }, [loaded, styleAnalysisEnabled, trackKey, status, awaitingCache, cachedWhilePaused, casting, autoStyleEq, modelReady, modelVersion, currentStyleRecord, cacheFallbackTick]);
}
