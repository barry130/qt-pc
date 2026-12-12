import * as ipc from "@/services/ipc";
import { t } from "@/lib/i18n";
import { authDailyCheckIn } from "@/source-scripts";
import { prepareSourceMetaAuth, readSourceAuthAccounts, readSourceAuthTogglesFor, sourceMetaAuthRevision, sourceMetaAuthSnapshotIsCurrent } from "@/lib/source-auth";
import { sourceEnabled, sourcePolicyRevision, waitSourcePolicy } from "@/lib/source-policy";
import { useSourceRegistryStore } from "@/stores/sourceRegistry";

const STATE_KEY = "source-daily-checkin-v1";
const RETRY_MS = 30 * 60 * 1000;
export const SOURCE_CHECKIN_CHANGED_EVENT = "qt:source-checkin-changed";

export interface SourceCheckInState {
  enabled: boolean;
  accountId: string;
  day: string;
  status: "claimed" | "unavailable" | "failed" | "idle";
  message: string;
  attemptedAt: number;
}

let states: Record<string, SourceCheckInState> | undefined;
let loading: Promise<void> | undefined;
let writes: Promise<unknown> = Promise.resolve();
const inFlight = new Map<string, { context: string; task: Promise<void> }>();
const versions = new Map<string, number>();

export function sourceCheckInDay(now = Date.now()): string {
  return new Date(now + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

function emptyState(): SourceCheckInState {
  return { enabled: true, accountId: "", day: "", status: "idle", message: t("sourceCheckIn.waiting"), attemptedAt: 0 };
}

function emitChange(): void {
  if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent(SOURCE_CHECKIN_CHANGED_EVENT));
}

export function sourceCheckInState(source: string, accountId: string): SourceCheckInState {
  const state = states?.[source] ?? emptyState();
  if (state.accountId === accountId && state.day === sourceCheckInDay()) return state;
  return { ...emptyState(), enabled: state.enabled };
}

export async function loadSourceCheckIns(): Promise<void> {
  if (states !== undefined) return;
  if (loading !== undefined) return loading;
  loading = (async () => {
    const raw = await ipc.getSetting(STATE_KEY);
    const next: Record<string, SourceCheckInState> = {};
    try {
      const value: unknown = JSON.parse(raw ?? "{}");
      if (value !== null && typeof value === "object" && !Array.isArray(value)) {
        for (const [source, record] of Object.entries(value)) {
          if (!/^[A-Za-z0-9_-]{1,32}$/.test(source) || record === null || typeof record !== "object") continue;
          const item = record as Record<string, unknown>;
          if (typeof item.enabled !== "boolean") continue;
          next[source] = {
            enabled: item.enabled,
            accountId: typeof item.accountId === "string" ? item.accountId : "",
            day: typeof item.day === "string" ? item.day : "",
            status: item.status === "claimed" || item.status === "unavailable" || item.status === "failed" ? item.status : "idle",
            message: typeof item.message === "string" ? item.message : t("sourceCheckIn.waiting"),
            attemptedAt: typeof item.attemptedAt === "number" && Number.isFinite(item.attemptedAt) ? item.attemptedAt : 0,
          };
        }
      }
    } catch {
      states = {};
    }
    states = next;
    emitChange();
  })().finally(() => { loading = undefined; });
  return loading;
}

function persist(): Promise<void> {
  const raw = JSON.stringify(states ?? {});
  const task = writes.then(() => ipc.setSetting(STATE_KEY, raw));
  writes = task.catch(() => undefined);
  emitChange();
  return task;
}

export async function setSourceAutoCheckIn(source: string, enabled: boolean): Promise<void> {
  await loadSourceCheckIns();
  const version = (versions.get(source) ?? 0) + 1;
  versions.set(source, version);
  const previous = states![source] ?? emptyState();
  states![source] = { ...previous, enabled };
  try {
    await persist();
  } catch (error) {
    if (versions.get(source) === version) {
      states![source] = previous;
      emitChange();
    }
    throw error;
  }
}

export function sourceCheckInBusy(source: string): boolean {
  return inFlight.has(source);
}

export function runSourceCheckIn(source: string, manual = false): Promise<void> {
  const context = `${sourceMetaAuthRevision(source)}:${sourcePolicyRevision()}:${versions.get(source) ?? 0}:${sourceCheckInDay()}`;
  const existing = inFlight.get(source);
  if (existing?.context === context) return existing.task;
  const task = performCheckIn(source, manual).finally(() => {
    if (inFlight.get(source)?.task === task) inFlight.delete(source);
    emitChange();
  });
  inFlight.set(source, { context, task });
  emitChange();
  return task;
}

async function performCheckIn(source: string, manual: boolean): Promise<void> {
  await waitSourcePolicy();
  await loadSourceCheckIns();
  if (!sourceEnabled(source) || !useSourceRegistryStore.getState().catalog.some((item) => item.id === source && item.auth?.dailyCheckIn === true)) return;
  const policy = sourcePolicyRevision();
  const version = versions.get(source) ?? 0;
  const revision = sourceMetaAuthRevision(source);
  const account = (await readSourceAuthAccounts())[source];
  if (account === undefined || account.expired) return;
  if (!(await readSourceAuthTogglesFor(source)).useMeta) return;
  const state = sourceCheckInState(source, account.user.id);
  if (!manual && (!state.enabled || (state.status !== "idle" && state.status !== "failed") ||
    (state.attemptedAt > 0 && Date.now() - state.attemptedAt < RETRY_MS))) return;
  const snapshot = { sourceId: source, accountId: account.user.id, nickname: account.user.nickname,
    accountSession: account.savedAt, authRevision: revision };
  const day = sourceCheckInDay();
  const current = (): boolean => sourceEnabled(source) && sourcePolicyRevision() === policy &&
    sourceMetaAuthSnapshotIsCurrent(snapshot) && version === (versions.get(source) ?? 0) &&
    useSourceRegistryStore.getState().catalog.some((item) => item.id === source && item.auth?.dailyCheckIn === true);
  let result: Awaited<ReturnType<typeof authDailyCheckIn>>;
  try {
    if (!current()) return;
    await prepareSourceMetaAuth(source);
    if (!current()) return;
    result = await authDailyCheckIn(source, account.cookie);
  } catch (error) {
    if (!current()) return;
    states![source] = { ...state, accountId: account.user.id, day, status: "failed", message: t("sourceCheckIn.failedMessage"), attemptedAt: Date.now() };
    await persist();
    if (manual) throw error;
    return;
  }
  if (!current()) return;
  states![source] = { ...state, accountId: account.user.id, day, status: result.status, message: result.message, attemptedAt: Date.now() };
  await persist();
}

export async function runAutoSourceCheckIns(): Promise<void> {
  await loadSourceCheckIns();
  for (const source of useSourceRegistryStore.getState().catalog) {
    if (source.auth?.dailyCheckIn === true) await runSourceCheckIn(source.id).catch(() => undefined);
  }
}
