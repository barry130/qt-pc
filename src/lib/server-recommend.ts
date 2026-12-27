import {
  MAX_RAW_TAGS,
  isValidSongStyleGroupId,
  validStyleCandidates,
  type SongStyleCandidate,
} from "@/lib/song-style";
import { t } from "@/lib/i18n";
import {
  RECOMMEND_INSTALLATION_ID_KEY,
  SERVER_DAILY_CACHE_KEY,
} from "@/lib/storageKeys";
import * as ipc from "@/services/ipc";
import type {
  AstralRecommendAckItem,
  AstralRecommendBatchAck,
  AstralRecommendationResponse,
  AstralRecommendedSong,
  RecommendQueueItem,
} from "@/services/ipc";
import { isSessionValid, useAuthStore } from "@/stores/auth";
import { canReadServerRecommendations, canWriteServerRecommendations } from "@/lib/recommend-permissions";
import { currentAccountId as profileAccountId } from "@/stores/song-style";
import { registrySourceIds } from "@/stores/sourceRegistry";
import type { AuthSession, SourceId, Track } from "@/types";
import { log } from "@/lib/logger";
import { recoverCachedFeatureReports, resetFeatureRecoverySchedule, settleRecommendUploads, type UploadRejection } from "@/lib/recommend-upload-recovery";

export type ServerRecommendTaste = "heart" | "familiar" | "explore";
export type ServerPlaySource =
  | "manual"
  | "playlist"
  | "daily_recommend"
  | "fm"
  | "other";
export type ServerPreferenceValue = "like" | "block" | "neutral";

const EXCLUDED_PLATFORMS = new Set(["local", "podcast", "broadcast"]);
const VALID_END_REASONS = new Set([
  "completed",
  "user_next",
  "user_stop",
  "playback_error",
  "interrupted",
]);
const VALID_PLAY_SOURCES = new Set<ServerPlaySource>([
  "manual",
  "playlist",
  "daily_recommend",
  "fm",
  "other",
]);
const STYLE_MODEL_ID = "discogs-effnet";
export const ANONYMOUS_RECOMMEND_ACCOUNT_ID = "anonymous";

const MAX_PLAYS_PER_BATCH = 200;
const MAX_TRACKS_PER_BATCH = 200;
const MAX_FEATURES_PER_BATCH = 100;
const MAX_BATCH_BYTES = 480 * 1024;
const MIN_QUALIFIED_LISTEN_MS = 30_000;
const MAX_LISTEN_MS = 86_400_000;
const MIN_TIMESTAMP_MS = Date.UTC(2000, 0, 1);
const FUTURE_TOLERANCE_MS = 5 * 60 * 1000;
const MAX_BACKOFF_MS = 5 * 60 * 1000;
const BASE_BACKOFF_MS = 15 * 1000;

export function isServerRecommendPlatform(platform: string | null | undefined): boolean {
  if (typeof platform !== "string") return false;
  const trimmed = platform.trim();
  return trimmed.length > 0 && trimmed.length <= 16 && !trimmed.includes(":") && !EXCLUDED_PLATFORMS.has(trimmed.toLowerCase());
}

export function enabledServerRecommendPlatforms(): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  for (const sourceId of registrySourceIds()) {
    const trimmed = sourceId.trim();
    if (!isServerRecommendPlatform(trimmed)) continue;
    if (seen.has(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed);
  }
  return result;
}

export function normalizeServerTaste(raw: string | null | undefined): ServerRecommendTaste {
  if (raw === "familiar" || raw === "explore") return raw;
  return "heart";
}

export function isServerRecommendLoggedIn(session: AuthSession | null): boolean {
  return Boolean(session);
}

/** 跨异步操作核对发起时的会话和账号，允许同一账号刷新资料。 */
export function captureRecommendAccount(): () => boolean {
  const { session } = useAuthStore.getState();
  const accountId = profileAccountId();
  return () => useAuthStore.getState().session === session && profileAccountId() === accountId;
}

export function canUseServerRecommend(
  session: AuthSession | null,
  profile: Record<string, unknown> | null,
  styleAnalysisEnabled = true,
): boolean {
  return canReadServerRecommendations(session, profile, styleAnalysisEnabled);
}

export function serverRecommendReasonLabel(reason: string | null | undefined): string {
  switch (reason) {
    case "favorite":
      return t("serverRecommend.reason.favorite");
    case "familiar_artist":
      return t("serverRecommend.reason.familiarArtist");
    case "taste":
      return t("serverRecommend.reason.taste");
    case "co_listen":
      return t("serverRecommend.reason.coListen");
    case "popular":
      return t("serverRecommend.reason.popular");
    case "explore":
      return t("serverRecommend.reason.explore");
    default:
      return t("serverRecommend.reason.default");
  }
}

export function generateRecommendUuid(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  const randPart = Math.random().toString(16).slice(2, 10);
  const timePart = Date.now().toString(16);
  return `qt-${timePart}-${randPart}`;
}

export function currentRecommendAccountId(): string {
  const auth = useAuthStore.getState();
  if (!canWriteServerRecommendations(auth.session, auth.profile)) {
    return ANONYMOUS_RECOMMEND_ACCOUNT_ID;
  }
  return profileAccountId() || ANONYMOUS_RECOMMEND_ACCOUNT_ID;
}

function isHttpImageUrl(raw: unknown): raw is string {
  if (typeof raw !== "string") return false;
  try {
    const url = new URL(raw.trim());
    return (url.protocol === "http:" || url.protocol === "https:") && url.hostname.length > 0;
  } catch {
    return false;
  }
}

let cachedInstallationId: string | null = null;

export async function getOrCreateInstallationId(): Promise<string> {
  if (cachedInstallationId) return cachedInstallationId;
  try {
    const stored = await ipc.getSetting(RECOMMEND_INSTALLATION_ID_KEY);
    if (typeof stored === "string" && stored.trim().length > 0 && stored.trim().length <= 64) {
      cachedInstallationId = stored.trim();
      return cachedInstallationId;
    }
  } catch {
    // ignore read error
  }
  const created = generateRecommendUuid().slice(0, 64);
  cachedInstallationId = created;
  try {
    await ipc.setSetting(RECOMMEND_INSTALLATION_ID_KEY, created);
  } catch {
    // ignore write error
  }
  return created;
}

function currentTimeZone(): string {
  try {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (typeof zone === "string" && zone.trim().length > 0) return zone.trim();
  } catch {
    // fallback
  }
  return "Asia/Shanghai";
}

function shanghaiDateKey(nowMs: number = Date.now()): string {
  try {
    const formatter = new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Shanghai",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    });
    return formatter.format(new Date(nowMs));
  } catch {
    const shifted = new Date(nowMs + 8 * 3_600_000);
    return shifted.toISOString().slice(0, 10);
  }
}

function clampText(raw: unknown, maxLen: number): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  return trimmed.length > maxLen ? trimmed.slice(0, maxLen) : trimmed;
}

function parseValidIsoMs(raw: unknown, nowMs: number): { iso: string; ms: number } | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  const parsed = Date.parse(trimmed);
  if (!Number.isFinite(parsed)) return null;
  if (parsed < MIN_TIMESTAMP_MS || parsed > nowMs + FUTURE_TOLERANCE_MS) return null;
  return { iso: trimmed, ms: parsed };
}

function normalizeDurationMs(raw: unknown): number | null {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return null;
  const rounded = Math.round(raw);
  if (rounded < 1 || rounded > MAX_LISTEN_MS) return null;
  return rounded;
}

function sanitizePlay(
  raw: Record<string, unknown>,
  nowMs: number,
): Record<string, unknown> | null {
  const eventId = clampText(raw.eventId, 64);
  const platform = clampText(raw.platform, 16);
  const trackId = clampText(raw.trackId, 256);
  if (!eventId || !platform || !trackId || !isServerRecommendPlatform(platform)) {
    return null;
  }
  const started = parseValidIsoMs(raw.startedAt, nowMs);
  const ended = parseValidIsoMs(raw.endedAt, nowMs);
  if (!started || !ended || ended.ms < started.ms) return null;

  const rawListened = raw.listenedMs;
  if (typeof rawListened !== "number" || !Number.isFinite(rawListened)) return null;
  const listenedMs = Math.round(rawListened);
  if (listenedMs < MIN_QUALIFIED_LISTEN_MS || listenedMs > MAX_LISTEN_MS) return null;
  if (listenedMs > ended.ms - started.ms + 2000) return null;

  const rawEndReason = typeof raw.endReason === "string" ? raw.endReason.trim() : "";
  const endReason = VALID_END_REASONS.has(rawEndReason) ? rawEndReason : "user_stop";

  const rawPlaySource = typeof raw.playSource === "string" ? raw.playSource.trim() : "";
  const playSource = VALID_PLAY_SOURCES.has(rawPlaySource as ServerPlaySource)
    ? rawPlaySource
    : "other";

  return {
    eventId,
    platform,
    trackId,
    startedAt: started.iso,
    endedAt: ended.iso,
    listenedMs,
    trackDurationMs: normalizeDurationMs(raw.trackDurationMs),
    endReason,
    playSource,
    recommendationId: clampText(raw.recommendationId, 64),
  };
}

function sanitizeTrack(raw: Record<string, unknown>): Record<string, unknown> | null {
  const platform = clampText(raw.platform, 16);
  const trackId = clampText(raw.trackId, 256);
  if (!platform || !trackId || !isServerRecommendPlatform(platform)) return null;

  const artists: string[] = [];
  if (Array.isArray(raw.artists)) {
    for (const item of raw.artists) {
      const artist = clampText(item, 256);
      if (artist) artists.push(artist);
      if (artists.length >= 20) break;
    }
  }

  return {
    platform,
    trackId,
    title: clampText(raw.title, 512),
    artists,
    album: clampText(raw.album, 512),
    picUrl: isHttpImageUrl(raw.picUrl) ? clampText(raw.picUrl, 2048) : null,
    durationMs: normalizeDurationMs(raw.durationMs),
    recordingVersion: clampText(raw.recordingVersion, 128),
    isrc: clampText(raw.isrc, 32),
  };
}

function clampUnit(raw: unknown): number | null {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return null;
  if (raw < 0 || raw > 1) return null;
  return Math.round(raw * 10000) / 10000;
}

function sanitizeFeatureReport(
  raw: Record<string, unknown>,
  nowMs: number,
): Record<string, unknown> | null {
  if (raw.source === "manual" || raw.source === "server") return null;
  const reportId = clampText(raw.reportId, 64);
  const platform = clampText(raw.platform, 16);
  const trackId = clampText(raw.trackId, 256);
  const analyzed = parseValidIsoMs(raw.analyzedAt, nowMs);
  if (!reportId || !platform || !trackId || !analyzed || !isServerRecommendPlatform(platform)) {
    return null;
  }

  const modelId = clampText(raw.modelId, 64);
  const modelVersion = clampText(raw.modelVersion, 128);
  if (modelId !== STYLE_MODEL_ID || modelVersion === null) return null;

  const rawStyle =
    raw.style && typeof raw.style === "object"
      ? (raw.style as Record<string, unknown>)
      : null;
  const styleSourceRaw =
    rawStyle && typeof rawStyle.source === "string" ? rawStyle.source.trim() : "";
  if (styleSourceRaw === "manual" || styleSourceRaw === "server") return null;

  if (styleSourceRaw !== "model") return null;

  const parsedCandidates: SongStyleCandidate[] = [];
  if (rawStyle && Array.isArray(rawStyle.candidates)) {
    for (const item of rawStyle.candidates) {
      if (!item || typeof item !== "object") continue;
      const entry = item as Record<string, unknown>;
      const value = typeof entry.value === "string" ? entry.value.trim() : "";
      const score = clampUnit(entry.score);
      if (!isValidSongStyleGroupId(value) || score === null) continue;
      parsedCandidates.push({ value, score });
    }
  }

  const candidates = validStyleCandidates(parsedCandidates);
  if (candidates.length === 0) return null;
  const rawTags: Array<{ id?: string; value: string; score: number }> = [];
  if (Array.isArray(raw.rawTags)) {
    for (const item of raw.rawTags) {
      if (!item || typeof item !== "object") continue;
      const entry = item as Record<string, unknown>;
      const value = clampText(entry.value, 128);
      const score = clampUnit(entry.score);
      if (!value || score === null) continue;
      const tagId = clampText(entry.id, 64);
      rawTags.push(tagId ? { id: tagId, value, score } : { value, score });
      if (rawTags.length >= MAX_RAW_TAGS) break;
    }
  }

  const cleaned: Record<string, unknown> = {
    reportId,
    platform,
    trackId,
    analyzedAt: analyzed.iso,
    featureVersion: null,
    modelId,
    modelVersion,
    style: { source: "model", candidates },
  };
  if (isHttpImageUrl(raw.picUrl)) cleaned.picUrl = clampText(raw.picUrl, 2048);
  if (rawTags.length > 0) {
    cleaned.rawTags = rawTags;
  }
  return cleaned;
}

export interface BuiltListensBatch {
  batch: Record<string, unknown>;
  playItemIds: string[];
  featureItemIds: string[];
  droppedItemIds: string[];
}

function byteLengthUtf8(text: string): number {
  if (typeof TextEncoder !== "undefined") {
    return new TextEncoder().encode(text).length;
  }
  return text.length * 2;
}

export function buildListensBatch(
  items: RecommendQueueItem[],
  options: {
    installationId: string;
    batchId?: string;
    nowMs?: number;
    timeZone?: string;
    maxBytes?: number;
  },
): BuiltListensBatch {
  const nowMs = options.nowMs ?? Date.now();
  const maxBytes = options.maxBytes ?? MAX_BATCH_BYTES;
  const batchId = (options.batchId ?? generateRecommendUuid()).slice(0, 64);
  const installationId = options.installationId.slice(0, 64);
  const sentAt = new Date(nowMs).toISOString();
  const timeZone = options.timeZone ?? currentTimeZone();

  const plays: Record<string, unknown>[] = [];
  const tracks: Record<string, unknown>[] = [];
  const featureReports: Record<string, unknown>[] = [];
  const playItemIds: string[] = [];
  const featureItemIds: string[] = [];
  const droppedItemIds: string[] = [];
  const seenTracks = new Set<string>();

  const baseBatch: Record<string, unknown> = {
    schemaVersion: 2,
    batchId,
    installationId,
    sentAt,
    timeZone,
    plays,
    tracks,
    featureReports,
  };
  let currentBytes = byteLengthUtf8(JSON.stringify(baseBatch));

  const playQueueItems = items.filter((item) => item.kind === "play");
  const featureQueueItems = items.filter((item) => item.kind === "feature");
  const unknownQueueItems = items.filter(
    (item) => item.kind !== "play" && item.kind !== "feature",
  );
  for (const unknownItem of unknownQueueItems) {
    droppedItemIds.push(unknownItem.itemId);
  }

  for (const item of playQueueItems) {
    if (plays.length >= MAX_PLAYS_PER_BATCH) break;
    let parsed: unknown;
    try {
      parsed = JSON.parse(item.payloadJson);
    } catch {
      droppedItemIds.push(item.itemId);
      continue;
    }
    if (!parsed || typeof parsed !== "object") {
      droppedItemIds.push(item.itemId);
      continue;
    }
    const envelope = parsed as Record<string, unknown>;
    const rawPlay =
      envelope.play && typeof envelope.play === "object"
        ? (envelope.play as Record<string, unknown>)
        : envelope;
    const playObj = sanitizePlay(rawPlay, nowMs);
    if (!playObj) {
      droppedItemIds.push(item.itemId);
      continue;
    }

    let trackObj: Record<string, unknown> | null = null;
    let trackKey: string | null = null;
    if (envelope.track && typeof envelope.track === "object") {
      const candidateTrack = sanitizeTrack(envelope.track as Record<string, unknown>);
      if (candidateTrack && tracks.length < MAX_TRACKS_PER_BATCH) {
        const key = `${String(candidateTrack.platform)}\0${String(candidateTrack.trackId)}`;
        if (!seenTracks.has(key)) {
          trackObj = candidateTrack;
          trackKey = key;
        }
      }
    }

    const deltaBytes =
      byteLengthUtf8(JSON.stringify(playObj)) +
      1 +
      (trackObj ? byteLengthUtf8(JSON.stringify(trackObj)) + 1 : 0);
    if (currentBytes + deltaBytes > maxBytes) {
      if (plays.length === 0 && featureReports.length === 0) {
        droppedItemIds.push(item.itemId);
      }
      break;
    }

    plays.push(playObj);
    playItemIds.push(item.itemId);
    if (trackObj && trackKey) {
      tracks.push(trackObj);
      seenTracks.add(trackKey);
    }
    currentBytes += deltaBytes;
  }

  for (const item of featureQueueItems) {
    if (featureReports.length >= MAX_FEATURES_PER_BATCH) break;
    let parsed: unknown;
    try {
      parsed = JSON.parse(item.payloadJson);
    } catch {
      droppedItemIds.push(item.itemId);
      continue;
    }
    if (!parsed || typeof parsed !== "object") {
      droppedItemIds.push(item.itemId);
      continue;
    }
    const reportObj = sanitizeFeatureReport(parsed as Record<string, unknown>, nowMs);
    if (!reportObj) {
      droppedItemIds.push(item.itemId);
      continue;
    }

    const deltaBytes = byteLengthUtf8(JSON.stringify(reportObj)) + 1;
    if (currentBytes + deltaBytes > maxBytes) {
      if (plays.length === 0 && featureReports.length === 0) {
        droppedItemIds.push(item.itemId);
      }
      break;
    }

    featureReports.push(reportObj);
    featureItemIds.push(item.itemId);
    currentBytes += deltaBytes;
  }

  return {
    batch: baseBatch,
    playItemIds,
    featureItemIds,
    droppedItemIds,
  };
}

function shouldAckItem(ackItem: AstralRecommendAckItem): boolean {
  return ackItem.status === "accepted" || ackItem.status === "duplicate";
}

export function collectAckedItemIds(
  ack: AstralRecommendBatchAck,
  playItemIds: string[],
  featureItemIds: string[],
  expected?: { plays: string[]; features: string[] },
): { ackedIds: string[]; retryIds: string[]; rejected: UploadRejection[] } {
  const ackedIds: string[] = [];
  const retryIds: string[] = [];
  const rejected: UploadRejection[] = [];

  const handleList = (
    ackItems: AstralRecommendAckItem[] | undefined,
    sourceItemIds: string[],
    wireIds?: string[],
  ): void => {
    const handledIndices = new Set<number>();
    if (Array.isArray(ackItems)) {
      for (const entry of ackItems) {
        if (
          !Number.isInteger(entry.index) ||
          entry.index < 0 ||
          entry.index >= sourceItemIds.length ||
          ackItems.filter((other) => other.index === entry.index).length !== 1 ||
          (wireIds !== undefined && entry.id !== wireIds[entry.index])
        ) {
          continue;
        }
        handledIndices.add(entry.index);
        const targetId = sourceItemIds[entry.index];
        if (shouldAckItem(entry)) {
          ackedIds.push(targetId);
        } else if (entry.status === "rejected" || entry.code === "qualified_play_required") {
          rejected.push({ itemId: targetId, code: entry.code ?? "rejected", message: (entry.message ?? "").slice(0, 512) });
        } else {
          retryIds.push(targetId);
        }
      }
    }
    for (let idx = 0; idx < sourceItemIds.length; idx += 1) {
      if (!handledIndices.has(idx)) {
        retryIds.push(sourceItemIds[idx]);
      }
    }
  };

  handleList(ack.plays, playItemIds, expected?.plays);
  handleList(ack.featureReports, featureItemIds, expected?.features);
  return { ackedIds, retryIds, rejected };
}

let inflightFlush: Promise<number> | null = null;
let consecutiveFailures = 0;
let nextRetryAfterMs = 0;
let writePermissionBlockedAccount: string | null = null;

export function resetRecommendUploadBackoff(): void {
  resetFeatureRecoverySchedule();
  consecutiveFailures = 0;
  nextRetryAfterMs = 0;
  writePermissionBlockedAccount = null;
}

function isPermissionDeniedError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? "");
  return message.includes("403") || message.includes("COMMON005") || message.includes("\u6743\u9650");
}

export async function flushRecommendQueue(options?: {
  force?: boolean;
  limit?: number;
  anonymousOnly?: boolean;
}): Promise<number> {
  const auth = useAuthStore.getState();
  const anonymousOnly = options?.anonymousOnly === true;
  const accountId = anonymousOnly ? ANONYMOUS_RECOMMEND_ACCOUNT_ID : currentRecommendAccountId();
  const anonymous = accountId === ANONYMOUS_RECOMMEND_ACCOUNT_ID;
  if (inflightFlush) return inflightFlush;

  if (!anonymousOnly && isSessionValid(auth.session) && !canWriteServerRecommendations(auth.session, auth.profile)) return 0;

  const flushAccount = async (targetAccountId: string, targetAnonymous: boolean, isAnonymousSubtask: boolean): Promise<number> => {
    if (writePermissionBlockedAccount === targetAccountId && !options?.force) return 0;
    const nowMs = Date.now();
    if (!options?.force && nowMs < nextRetryAfterMs) return 0;
    const isCurrent = (): boolean => {
      const latest = useAuthStore.getState();
      return (isAnonymousSubtask || currentRecommendAccountId() === targetAccountId) && latest.session === auth.session &&
        (targetAnonymous || canWriteServerRecommendations(latest.session, latest.profile));
    };
    // A missing/older status endpoint must not block valid playback uploads.
    if (!targetAnonymous) {
      await recoverCachedFeatureReports(targetAccountId, isCurrent, (raw) => sanitizeFeatureReport(raw, Date.now()))
        .catch((error) => log.warn("[recommend-upload] feature recovery failed", error));
    }
    if (!isCurrent()) return 0;
    const listLimit = options?.limit ?? 150;
    const items = await ipc.recommendQueueList(targetAccountId, listLimit);
    if (items.length === 0) return 0;
    if (!isCurrent()) return 0;

    const installationId = await getOrCreateInstallationId();
    if (!isCurrent()) return 0;

    const built = buildListensBatch(items, { installationId });
    log.debug(`[recommend-upload] batch=${built.batch.batchId} plays=${built.playItemIds.length} features=${built.featureItemIds.length} invalid=${built.droppedItemIds.length}`);
    let totalAcked = 0;
    if (built.droppedItemIds.length > 0) {
      await settleRecommendUploads(targetAccountId, items, [], built.droppedItemIds.map((itemId) => ({ itemId, code: "invalid_local_payload", message: t("serverRecommend.upload.invalidLocalPayload") })), isCurrent);
    }

    if (built.playItemIds.length === 0 && built.featureItemIds.length === 0) {
      return totalAcked;
    }

    try {
      const ack = targetAnonymous
        ? await ipc.astralRecommendAnonymousListensBatch(built.batch)
        : await ipc.astralRecommendListensBatch(built.batch);
      if (!isCurrent()) return totalAcked;
      if (ack.batchId !== built.batch.batchId) throw new Error(t("serverRecommend.upload.batchIdMismatch"));
      consecutiveFailures = 0;
      nextRetryAfterMs = 0;
      const settled = collectAckedItemIds(ack, built.playItemIds, built.featureItemIds, {
        plays: (built.batch.plays as { eventId: string }[]).map((play) => play.eventId),
        features: (built.batch.featureReports as { reportId: string }[]).map((report) => report.reportId),
      });
      log.debug(`[recommend-upload] ack batch=${ack.batchId} accepted=${settled.ackedIds.length} retry=${settled.retryIds.length} rejected=${settled.rejected.length}`);
      for (const failure of settled.rejected) {
        log.warn(`[recommend-upload] rejected item=${failure.itemId} code=${failure.code}`, failure.message);
      }
      totalAcked += await settleRecommendUploads(targetAccountId, items, settled.ackedIds, settled.rejected, isCurrent);
      if (settled.retryIds.length) nextRetryAfterMs = Date.now() + BASE_BACKOFF_MS;
      return totalAcked;
    } catch (error) {
      if (!isCurrent()) return totalAcked;
      log.warn(`[recommend-upload] batch failed batch=${built.batch.batchId}`, error);
      if (isPermissionDeniedError(error)) {
        writePermissionBlockedAccount = targetAccountId;
      } else {
        consecutiveFailures += 1;
        const delay = Math.min(
          MAX_BACKOFF_MS,
          BASE_BACKOFF_MS * Math.pow(2, consecutiveFailures - 1),
        );
        nextRetryAfterMs = Date.now() + delay;
      }
      return totalAcked;
    }
  };

  const run = async (): Promise<number> => {
    if (!anonymous && !anonymousOnly) {
      const pendingAnonymous = await ipc.recommendQueueList(ANONYMOUS_RECOMMEND_ACCOUNT_ID, 1).catch(() => []);
      if (pendingAnonymous.length > 0) {
        await flushAccount(ANONYMOUS_RECOMMEND_ACCOUNT_ID, true, true);
      }
    }
    return flushAccount(accountId, anonymous, anonymousOnly);
  };

  inflightFlush = run().finally(() => {
    inflightFlush = null;
  });
  return inflightFlush;
}

export function convertServerSongToTrack(song: AstralRecommendedSong): Track {
  const durationSec =
    typeof song.durationMs === "number" && Number.isFinite(song.durationMs) && song.durationMs > 0
      ? Math.round(song.durationMs / 1000)
      : 0;
  const singer = Array.isArray(song.artists)
    ? song.artists.filter((name) => typeof name === "string" && name.trim().length > 0).join(" / ")
    : "";
  return {
    id: song.trackId,
    platform: song.platform as SourceId,
    title: song.title,
    singer,
    album: song.album ?? "",
    picUrl: song.picUrl ?? "",
    duration: durationSec,
    version: song.recordingVersion ?? undefined,
    isrc: song.isrc ?? undefined,
  };
}

export interface ServerRecommendPayload {
  recommendationId: string;
  taste: ServerRecommendTaste;
  date: string;
  ruleVersion: number;
  coldStart: boolean;
  status: "ready" | "insufficient_candidates" | string;
  expiresAt: number;
  tracks: Track[];
  songIds: string[];
  reasons: Record<string, string>;
}

function mapRecommendationResponse(
  response: AstralRecommendationResponse,
  fallbackTaste: ServerRecommendTaste,
): ServerRecommendPayload {
  const items = Array.isArray(response.items) ? response.items : [];
  const tracks: Track[] = [];
  const songIds: string[] = [];
  const reasons: Record<string, string> = {};

  for (const item of items) {
    if (!item || !isServerRecommendPlatform(item.platform) || !item.trackId) continue;
    const track = convertServerSongToTrack(item);
    tracks.push(track);
    if (typeof item.songId === "string" && item.songId.trim().length > 0) {
      songIds.push(item.songId.trim());
    }
    reasons[`${track.platform}:${track.id}`] = serverRecommendReasonLabel(item.reason);
  }

  return {
    recommendationId: response.recommendationId ?? "",
    taste: normalizeServerTaste(response.taste ?? fallbackTaste),
    date: response.date ?? shanghaiDateKey(),
    ruleVersion: typeof response.ruleVersion === "number" ? response.ruleVersion : 1,
    coldStart: Boolean(response.coldStart),
    status: response.status ?? (tracks.length > 0 ? "ready" : "insufficient_candidates"),
    expiresAt: typeof response.expiresAt === "number" ? response.expiresAt : 0,
    tracks,
    songIds,
    reasons,
  };
}

interface ServerDailyCacheEntry extends ServerRecommendPayload {
  platformsKey: string;
  savedAt: number;
}

function platformsCacheKey(platforms: string[]): string {
  return [...platforms].sort().join(",");
}

function dailyCacheSlotKey(accountId: string, taste: ServerRecommendTaste): string {
  return `${accountId}:${taste}`;
}

async function readAllServerDailyCache(): Promise<Record<string, ServerDailyCacheEntry>> {
  try {
    const raw = await ipc.getSetting(SERVER_DAILY_CACHE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, ServerDailyCacheEntry>;
    }
  } catch {
    // ignore corrupted cache
  }
  return {};
}

export async function readServerDailyCache(options: {
  accountId: string;
  taste: ServerRecommendTaste;
  platforms: string[];
  nowMs?: number;
}): Promise<ServerRecommendPayload | null> {
  if (!options.accountId) return null;
  const nowMs = options.nowMs ?? Date.now();
  const all = await readAllServerDailyCache();
  const entry = all[dailyCacheSlotKey(options.accountId, options.taste)];
  if (!entry) return null;
  if (entry.date !== shanghaiDateKey(nowMs)) return null;
  if (entry.expiresAt > 0 && nowMs >= entry.expiresAt) return null;
  if (entry.platformsKey !== platformsCacheKey(options.platforms)) return null;
  if (!Array.isArray(entry.tracks) || entry.tracks.length === 0) return null;
  return entry;
}

export async function writeServerDailyCache(options: {
  accountId: string;
  taste: ServerRecommendTaste;
  platforms: string[];
  payload: ServerRecommendPayload;
  isCurrent?: () => boolean;
}): Promise<void> {
  if (!options.accountId || options.payload.tracks.length === 0) return;
  const all = await readAllServerDailyCache();
  if (options.isCurrent?.() === false) return;
  all[dailyCacheSlotKey(options.accountId, options.taste)] = {
    ...options.payload,
    platformsKey: platformsCacheKey(options.platforms),
    savedAt: Date.now(),
  };
  await ipc.setSetting(SERVER_DAILY_CACHE_KEY, JSON.stringify(all)).catch(() => {});
}

export async function fetchServerDailyRecommend(options?: {
  taste?: ServerRecommendTaste;
  platforms?: string[];
  limit?: number;
}): Promise<ServerRecommendPayload> {
  const taste = normalizeServerTaste(options?.taste);
  const platforms = options?.platforms ?? enabledServerRecommendPlatforms();
  const response = await ipc.astralRecommendDaily({
    platforms: platforms.length > 0 ? platforms : undefined,
    limit: options?.limit ?? 30,
    taste,
  });
  return mapRecommendationResponse(response, taste);
}

export async function fetchServerFmBatch(options?: {
  requestId?: string;
  taste?: ServerRecommendTaste;
  platforms?: string[];
  limit?: number;
  excludeSongIds?: string[];
}): Promise<ServerRecommendPayload> {
  const taste = normalizeServerTaste(options?.taste);
  const platforms = options?.platforms ?? enabledServerRecommendPlatforms();
  const requestId = (options?.requestId ?? generateRecommendUuid()).slice(0, 64);
  const excludeSongIds = (options?.excludeSongIds ?? [])
    .filter((songId) => typeof songId === "string" && songId.trim().length > 0)
    .slice(-200);
  const response = await ipc.astralRecommendFm({
    requestId,
    platforms: platforms.length > 0 ? platforms : undefined,
    limit: options?.limit ?? 12,
    excludeSongIds,
    taste,
  });
  return mapRecommendationResponse(response, taste);
}

export async function syncServerRecommendPreference(
  track: Pick<Track, "platform" | "id"> | null | undefined,
  value: ServerPreferenceValue,
): Promise<void> {
  if (!track || !isServerRecommendPlatform(track.platform)) return;
  const trackId = track.id.trim();
  if (!trackId) return;
  const auth = useAuthStore.getState();
  if (!canWriteServerRecommendations(auth.session, auth.profile)) return;
  const accountId = profileAccountId();
  if (!accountId || writePermissionBlockedAccount === accountId) return;

  try {
    await ipc.astralRecommendPreference({
      platform: track.platform.trim(),
      trackId,
      value,
    });
  } catch (error) {
    if (isPermissionDeniedError(error)) {
      writePermissionBlockedAccount = accountId;
    }
  }
}

export interface ActivePlayAttribution {
  playSource: ServerPlaySource;
  recommendationId: string | null;
}

let activePlayAttribution: ActivePlayAttribution = {
  playSource: "other",
  recommendationId: null,
};
const attributionListeners = new Set<(next: ActivePlayAttribution) => void>();

export function getActivePlayAttribution(): ActivePlayAttribution {
  return activePlayAttribution;
}

export function setActivePlayAttribution(
  playSource: ServerPlaySource,
  recommendationId: string | null = null,
): void {
  const normalizedId =
    typeof recommendationId === "string" && recommendationId.trim().length > 0
      ? recommendationId.trim().slice(0, 64)
      : null;
  activePlayAttribution = {
    playSource,
    recommendationId: normalizedId,
  };
  for (const listener of attributionListeners) {
    listener(activePlayAttribution);
  }
  const accountId = currentRecommendAccountId();
  void ipc
    .recommendSetPlayContext({
      playSource,
      recommendationId: normalizedId,
      accountId,
    })
    .catch(() => {});
}

export function subscribeActivePlayAttribution(
  listener: (next: ActivePlayAttribution) => void,
): () => void {
  attributionListeners.add(listener);
  return () => {
    attributionListeners.delete(listener);
  };
}
