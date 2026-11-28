import { t as translate } from "@/lib/i18n";
import { getSetting, setSetting } from "@/services/ipc";
import { putListeningBookmark, type ListeningBookmark } from "@/lib/listening-tools";

const writes = new Map<string, Promise<ListeningBookmark[]>>();
const keyOf = (url: string): string => `podcast.bookmarks.v1:${encodeURIComponent(url)}`;
/** Device-local, like podcast subscriptions. Every episode has its own storage record. */
export async function readListeningBookmarks(url: string): Promise<ListeningBookmark[]> {
  const raw = await getSetting(keyOf(url));
  if (!raw) return [];
  const value: unknown = JSON.parse(raw);
  if (!Array.isArray(value)) throw new Error(translate("tools.bookmarks.unreadable"));
  return value.filter((item): item is ListeningBookmark => item !== null && typeof item === "object" &&
    Number.isSafeInteger(item.positionMs) && item.positionMs >= 0 && typeof item.label === "string")
    .slice(0, 200).sort((a, b) => a.positionMs - b.positionMs);
}
export function updateListeningBookmark(url: string, positionMs: number, label: string | null): Promise<ListeningBookmark[]> {
  const key = keyOf(url);
  const task = (writes.get(key) ?? Promise.resolve([])).catch(() => []).then(async () => {
    const list = await readListeningBookmarks(url);
    const next = label === null ? list.filter((item) => item.positionMs !== positionMs) : putListeningBookmark(list, positionMs, label);
    await setSetting(key, JSON.stringify(next));
    return next;
  });
  writes.set(key, task);
  void task.finally(() => { if (writes.get(key) === task) writes.delete(key); }).catch(() => {});
  return task;
}
