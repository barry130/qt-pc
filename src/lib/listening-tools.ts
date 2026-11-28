import { t as translate } from "@/lib/i18n";
/** Multiple words may match different metadata fields. */
export function matchesListeningQuery(query: string, fields: string[]): boolean {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const text = fields.join("\n").toLowerCase();
  return words.every((word) => text.includes(word));
}
export type EpisodeFilter = "all" | "unfinished" | "progress" | "played";
export function matchesEpisodeFilter(played: boolean, positionMs: number, filter: EpisodeFilter): boolean {
  return filter === "all" || (filter === "played" ? played :
    !played && (filter === "unfinished" || positionMs > 0));
}
export type ListeningBookmark = { positionMs: number; label: string };
export const BOOKMARK_LIMIT = 200;
export function bookmarkPosition(positionMs: number, durationMs: number): number {
  if (!Number.isFinite(positionMs) || positionMs < 0) throw new Error(translate("tools.bookmarks.positionNotReady"));
  const end = Number.isFinite(durationMs) && durationMs > 0 ? Math.max(0, durationMs - 1) : positionMs;
  return Math.floor(Math.min(positionMs, end) / 1000) * 1000;
}
export function putListeningBookmark(list: ListeningBookmark[], positionMs: number, label: string): ListeningBookmark[] {
  if (!list.some((item) => item.positionMs === positionMs) && list.length >= BOOKMARK_LIMIT) throw new Error(translate("tools.bookmarks.limit", { limit: BOOKMARK_LIMIT }));
  return [...list.filter((item) => item.positionMs !== positionMs), { positionMs, label: label.trim().slice(0, 120) }]
    .sort((a, b) => a.positionMs - b.positionMs);
}
