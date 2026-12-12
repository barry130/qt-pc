import * as ipc from "@/services/ipc";
import { buildFeatureReport, trackStyleRowToRecord } from "@/lib/song-style";
import { t } from "@/lib/i18n";
import { log } from "@/lib/logger";

export interface UploadRejection {
  itemId: string;
  code: string;
  message: string;
}

interface UploadState {
  received: string[];
  repaired?: string[];
  rejected: Record<string, UploadRejection & { item: ipc.RecommendQueueItem; at: number }>;
}

const stateKey = (accountId: string): string => `qt-recommend-upload-state-v3:${accountId}`;
const MAX_REJECTED_ITEMS = 500;
const scans = new Map<string, { at: number; cursor: number }>();

export function resetFeatureRecoverySchedule(): void {
  scans.clear();
}

export async function readRecommendUploadState(accountId: string): Promise<UploadState> {
  const raw = await ipc.getSetting(stateKey(accountId));
  if (!raw) return { received: [], rejected: {} };
  const state = JSON.parse(raw) as UploadState;
  if (
    !state ||
    typeof state !== "object" ||
    Array.isArray(state) ||
    !Array.isArray(state.received) ||
    !state.rejected ||
    typeof state.rejected !== "object" ||
    Array.isArray(state.rejected)
  ) {
    throw new Error(t("serverRecommend.upload.stateCorrupt"));
  }
  return state;
}

/** Persist receipts/rejections BEFORE deleting queue entries. Storage failure leaves the queue intact. */
export async function settleRecommendUploads(
  accountId: string,
  items: ipc.RecommendQueueItem[],
  ackedIds: string[],
  rejected: UploadRejection[],
  isCurrent: () => boolean,
): Promise<number> {
  if (!isCurrent() || (ackedIds.length === 0 && rejected.length === 0)) return 0;
  const state = await readRecommendUploadState(accountId);
  const received = new Set(state.received);
  const acknowledged = new Set(ackedIds);
  for (const item of items) {
    if (item.kind === "feature" && acknowledged.has(item.itemId)) {
      const payload = JSON.parse(item.payloadJson) as { reportId?: string };
      if (payload.reportId) received.add(payload.reportId);
    }
    const failure = rejected.find((entry) => entry.itemId === item.itemId);
    if (failure) state.rejected[item.itemId] = { ...failure, item, at: Date.now() };
    else if (acknowledged.has(item.itemId)) delete state.rejected[item.itemId];
  }
  state.received = [...received].slice(-10000);
  const rejectedEntries = Object.entries(state.rejected);
  if (rejectedEntries.length > MAX_REJECTED_ITEMS) {
    rejectedEntries.sort((left, right) => (right[1]?.at ?? 0) - (left[1]?.at ?? 0));
    state.rejected = Object.fromEntries(rejectedEntries.slice(0, MAX_REJECTED_ITEMS));
  }
  if (!isCurrent()) return 0;
  await ipc.setSetting(stateKey(accountId), JSON.stringify(state));
  if (!isCurrent()) return 0;
  await ipc.recommendQueueAck([...ackedIds, ...rejected.map((entry) => entry.itemId)]);
  return ackedIds.length;
}

/** At most 100 local cache keys per scan; shared caches never constitute listening eligibility. */
export async function recoverCachedFeatureReports(
  accountId: string,
  isCurrent: () => boolean,
  prepare: (raw: Record<string, unknown>) => Record<string, unknown> | null,
): Promise<void> {
  const previous = scans.get(accountId);
  if (previous && Date.now() - previous.at < 120000) return;
  const state = await readRecommendUploadState(accountId);
  const received = new Set(state.received);
  const blocked = new Set<string>();
  const repairable = new Set<string>();
  for (const failure of Object.values(state.rejected)) {
    if (failure.code === "qualified_play_required") continue;
    try {
      const report = JSON.parse(failure.item.payloadJson) as { reportId?: string; style?: { source?: string | null; candidates?: unknown[] } };
      if (!report.reportId) continue;
      if (failure.code === "invalid_item" && failure.message.includes("invalid automatic source") &&
          report.style?.source == null && report.style?.candidates?.length === 0 &&
          !(state.repaired ?? []).includes(report.reportId)) repairable.add(report.reportId);
      else blocked.add(report.reportId);
    } catch { /* Invalid local payload remains available in the rejection record. */ }
  }
  const rows = await ipc.styleGetAll();
  if (!isCurrent()) return;
  const reports = rows.flatMap((row) => {
    const record = trackStyleRowToRecord(row);
    if (!record || record.updatedAt <= 0) return [];
    const report = buildFeatureReport({ id: row.trackId, platform: row.platform, title: "", singer: "", picUrl: "" }, record);
    if (!report || received.has(report.reportId) || blocked.has(report.reportId)) return [];
    const clean = prepare(report as unknown as Record<string, unknown>);
    return clean ? [{ ref: { platform: report.platform, trackId: report.trackId, reportId: report.reportId }, clean }] : [];
  });
  const cursor = reports.length > 0 ? (previous?.cursor ?? 0) % reports.length : 0;
  const page = [...reports.slice(cursor), ...reports.slice(0, cursor)].slice(0, 100);
  log.debug(`[recommend-upload] recovery cached=${rows.length} pending=${reports.length} page=${page.length} blocked=${blocked.size}`);
  scans.set(accountId, { at: Date.now(), cursor: cursor + page.length });
  if (!page.length || !isCurrent()) return;
  const statuses = await ipc.astralRecommendFeatureStatus(page.map((entry) => entry.ref));
  if (!isCurrent() || !Array.isArray(statuses)) return;
  for (const entry of page) {
    const status = statuses.find((value) => value.platform === entry.ref.platform && value.trackId === entry.ref.trackId && value.reportId === entry.ref.reportId);
    if (!status) continue;
    if (status.received === true) received.add(entry.ref.reportId);
    else if (status.qualified === true && isCurrent()) {
      // Only a backend with this reconciliation endpoint supports empty style sources.
      // Retry this known old-backend rejection once, retaining the same report ID.
      if (repairable.has(entry.ref.reportId)) {
        state.repaired = [...(state.repaired ?? []), entry.ref.reportId];
        await ipc.setSetting(stateKey(accountId), JSON.stringify(state));
        if (!isCurrent()) return;
      }
      await ipc.recommendQueueEnqueueFeature({ ...entry.ref, accountId, payloadJson: JSON.stringify(entry.clean) });
      log.debug(`[recommend-upload] feature queued key=${entry.ref.platform}:${entry.ref.trackId} report=${entry.ref.reportId}`);
    }
  }
  if (!isCurrent()) return;
  state.received = [...received].slice(-10000);
  await ipc.setSetting(stateKey(accountId), JSON.stringify(state));
}
