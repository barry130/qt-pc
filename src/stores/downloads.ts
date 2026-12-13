import { create } from "zustand";
import * as ipc from "@/services/ipc";
import type { DownloadTask, Track } from "@/types";

/**
 * 下载任务与「已下载」标记的全局镜像（DESIGN §5.3 下载 2.0）。
 *
 * Rust 侧是唯一真值：任务状态变化会广播 `downloads-changed`，
 * AppShell 收到后调用 `refresh()`，列表与曲目行的「已下载」标一起更新。
 */

/** db 主键口径，与 Rust `db_track_id` 一致（`platform:id`） */
export function trackDbId(t: Pick<Track, "platform" | "id">): string {
  return `${t.platform}:${t.id}`;
}

/** 仍在进行中的状态（占位「下载中」标用；完成/失败/取消不算） */
const ACTIVE_STATUSES: DownloadTask["status"][] = [
  "pending",
  "downloading",
  "paused",
];

interface DownloadsStore {
  tasks: DownloadTask[];
  completed: DownloadTask[];
  loadFailed: boolean;
  /** 已下载完成的 db 主键集合 */
  downloaded: Set<string>;
  /** 正在下载 / 等待 / 暂停中的曲目 db 主键 */
  active: Set<string>;
  loaded: boolean;
  refresh: () => Promise<void>;
  isDownloaded: (t: Pick<Track, "platform" | "id">) => boolean;
  isActive: (t: Pick<Track, "platform" | "id">) => boolean;
}

let refreshing: Promise<void> | undefined;
let queued: Promise<void> | undefined;

function completedTasks(previous: DownloadTask[], tasks: DownloadTask[]) {
  const completed = tasks.filter((task) => task.status === "done" && task.filePath);
  return previous.length === completed.length && completed.every((task, index) => {
    const old = previous[index];
    return old.id === task.id && old.updatedAt === task.updatedAt && old.filePath === task.filePath &&
      old.track.id === task.track.id && old.track.platform === task.track.platform &&
      old.track.title === task.track.title && old.track.singer === task.track.singer && old.track.album === task.track.album;
  }) ? previous : completed;
}

function reuseSet(previous: Set<string>, next: Set<string>): Set<string> {
  return previous.size === next.size && [...next].every((key) => previous.has(key)) ? previous : next;
}

export const useDownloadsStore = create<DownloadsStore>((set, get) => ({
  tasks: [],
  completed: [],
  loadFailed: false,
  downloaded: new Set<string>(),
  active: new Set<string>(),
  loaded: false,

  refresh: () => {
    if (refreshing) {
      queued ??= refreshing.then(() => {
        queued = undefined;
        return get().refresh();
      });
      return queued;
    }
    const load = async () => {
      try {
        const [tasks, ids] = await Promise.all([
          ipc.listDownloads(),
          ipc.listDownloadedTrackIds().catch(() => null),
        ]);
        if (!Array.isArray(tasks)) throw new Error("下载列表读取失败");
        const active = new Set<string>();
        for (const task of tasks) {
          if (ACTIVE_STATUSES.includes(task.status)) active.add(trackDbId(task.track));
        }
        set({
          tasks,
          completed: completedTasks(get().completed, tasks),
          downloaded: Array.isArray(ids) ? reuseSet(get().downloaded, new Set(ids)) : get().downloaded,
          active: reuseSet(get().active, active),
          loaded: true,
          loadFailed: false,
        });
      } catch {
        set({ loaded: true, loadFailed: true });
      }
    };
    refreshing = load().finally(() => { refreshing = undefined; });
    return refreshing;
  },

  isDownloaded: (t) => get().downloaded.has(trackDbId(t)),
  isActive: (t) => get().active.has(trackDbId(t)),
}));
