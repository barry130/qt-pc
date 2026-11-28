import type { AccountFmOptions, AccountFmSelection } from "@/types";

const preferenceKey = (sourceId: string): string => "qt.account-fm.v1." + encodeURIComponent(sourceId);

/** Resolve only catalog IDs, including scene defaults belonging to the chosen mode. */
export function resolveAccountFmSelection(options: AccountFmOptions | undefined, raw?: unknown): AccountFmSelection | undefined {
  if (!options || !Array.isArray(options.modes)) return undefined;
  const value = raw && typeof raw === "object" ? raw as Record<string, unknown> : {};
  const mode = options.modes.find(item => item.id === value.mode) ?? options.modes.find(item => item.id === options.defaultMode);
  if (!mode) return undefined;
  const scene = mode.scenes?.find(item => item.id === value.scene)?.id ?? mode.scenes?.find(item => item.id === mode.defaultScene)?.id;
  return { mode: mode.id, ...(scene === undefined ? {} : { scene }) };
}

export function readAccountFmSelection(sourceId: string, options: AccountFmOptions | undefined): AccountFmSelection | undefined {
  let raw: unknown;
  try { raw = JSON.parse(localStorage.getItem(preferenceKey(sourceId)) ?? "null"); } catch { /* Unavailable/corrupt storage uses the live default. */ }
  return resolveAccountFmSelection(options, raw);
}

export function saveAccountFmSelection(sourceId: string, selection: AccountFmSelection): void {
  try { localStorage.setItem(preferenceKey(sourceId), JSON.stringify({ mode: selection.mode, ...(selection.scene === undefined ? {} : { scene: selection.scene }) })); }
  catch { /* The current session can still use its selected mode. */ }
}
