import { beforeEach, describe, expect, it, vi } from "vitest";
import { bookmarkPosition, matchesEpisodeFilter, matchesListeningQuery, putListeningBookmark } from "@/lib/listening-tools";
const data = new Map<string, string>();
vi.mock("@/services/ipc", () => ({
  getSetting: vi.fn(async (key: string) => data.get(key) ?? null),
  setSetting: vi.fn(async (key: string, value: string) => { data.set(key, value); }),
}));
import * as ipc from "@/services/ipc";
import { readListeningBookmarks, updateListeningBookmark } from "@/services/listeningBookmarks";

beforeEach(() => { data.clear(); vi.clearAllMocks(); });
describe("收听工具", () => {
  it("跨字段匹配多个词，忽略大小写/空格，不误匹配缺失关键词", () => {
    expect(matchesListeningQuery("  live  林 ", ["LIVE 现场", "林", "专辑"])).toBe(true);
    expect(matchesListeningQuery("live 周", ["LIVE", "林"])).toBe(false);
    expect(matchesListeningQuery("", [""])).toBe(true);
  });
  it("继续听排除已听完与尚未开始的集", () => {
    expect(matchesEpisodeFilter(false, 123000, "progress")).toBe(true);
    expect(matchesEpisodeFilter(false, 0, "progress")).toBe(false);
    expect(matchesEpisodeFilter(true, 123000, "progress")).toBe(false);
    expect(matchesEpisodeFilter(false, 0, "unfinished")).toBe(true);
  });
  it("书签有界、同秒更新、定位不超过末尾", () => {
    expect(bookmarkPosition(25000, 20000)).toBe(19000);
    expect(() => bookmarkPosition(NaN, 0)).toThrow();
    expect(putListeningBookmark([{ positionMs: 1000, label: "旧" }], 1000, "新")).toEqual([{ positionMs: 1000, label: "新" }]);
    expect(() => putListeningBookmark(Array.from({ length: 200 }, (_, i) => ({ positionMs: i * 1000, label: "" })), 999000, "")).toThrow();
  });
  it("快速保存不丢更新，不同集互不覆盖，删除后重读一致", async () => {
    await Promise.all([
      updateListeningBookmark("a", 2000, "second"),
      updateListeningBookmark("a", 1000, "first"),
      updateListeningBookmark("b", 1000, "other"),
    ]);
    expect(await readListeningBookmarks("a")).toEqual([{ positionMs: 1000, label: "first" }, { positionMs: 2000, label: "second" }]);
    await updateListeningBookmark("a", 1000, null);
    expect(await readListeningBookmarks("a")).toEqual([{ positionMs: 2000, label: "second" }]);
    expect(await readListeningBookmarks("b")).toEqual([{ positionMs: 1000, label: "other" }]);
  });
  it("存储故障不会虚报成功，重试能恢复", async () => {
    vi.mocked(ipc.setSetting).mockRejectedValueOnce(new Error("disk full"));
    await expect(updateListeningBookmark("a", 1000, "one")).rejects.toThrow("disk full");
    expect(await readListeningBookmarks("a")).toEqual([]);
    await updateListeningBookmark("a", 1000, "retry");
    expect(await readListeningBookmarks("a")).toEqual([{ positionMs: 1000, label: "retry" }]);
  });
  it("损坏的记录不被一次新增静默覆盖", async () => {
    data.set("podcast.bookmarks.v1:a", "{broken");
    await expect(updateListeningBookmark("a", 1000, "one")).rejects.toThrow();
    expect(ipc.setSetting).not.toHaveBeenCalled();
  });
});
