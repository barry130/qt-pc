import { useCallback, useEffect, useState } from "react";
import { errMsg } from "@/lib/utils";
import { FolderOpen, RefreshCw, Trash2 } from "lucide-react";
import * as ipc from "@/services/ipc";
import { toast, toastError, toastSuccess } from "@/stores/toast";
import { BackButton } from "@/components/layout/BackButton";
import { AddDirButtons } from "./AddDirButtons";
import { IconButton } from "@/components/common/IconButton";

import { EmptyState, PageHeader, RowsSkeleton } from "@/components/ui";
/**
 * 本地音乐文件夹管理（路由 /library/folders，DESIGN §13）。
 * 目录选择走 tauri-plugin-dialog 的目录选择器，路径落在 scan_dirs 表；
 * 改完点「立即扫描」才真正把音频文件读进本地曲库。
 *
 * 回执 / 失败走右上角 Toast：这一页的提示都是「知道一下就行」的一次性文案，
 * 页面上没有可以承载它们的表单，原先那行会随文案长度伸缩的灰底条反而挤布局。
 */
export function LibraryFoldersPage(): React.JSX.Element {
  const [dirs, setDirs] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);

  const refresh = useCallback(async () => {
    const list = await ipc.getScanDirs();
    setDirs(Array.isArray(list) ? list : []);
  }, []);

  useEffect(() => {
    void (async () => {
      setLoading(true);
      try {
        await refresh();
      } catch (err) {
        // 列表读不出来时页面会一直空着，必须有个说法
        toastError(`读取音乐文件夹失败：${errMsg(err)}`);
      } finally {
        setLoading(false);
      }
    })();
  }, [refresh]);

  const add = async (path: string): Promise<void> => {
    const p = path.trim();
    if (!p || dirs.includes(p)) return;
    setBusy(true);
    try {
      await ipc.addScanDir(p);
      await refresh();
      toastSuccess(`已添加：${p}`);
    } catch (err) {
      toastError(`添加失败：${errMsg(err)}`);
    } finally {
      setBusy(false);
    }
  };

  const remove = async (path: string): Promise<void> => {
    setBusy(true);
    try {
      await ipc.removeScanDir(path);
      await refresh();
    } catch (err) {
      toastError(`移除失败：${errMsg(err)}`);
    } finally {
      setBusy(false);
    }
  };

  const rescan = async (): Promise<void> => {
    if (dirs.length === 0) {
      // 按钮在无文件夹时本来就是 disabled，这里只是兜底
      toast("先添加一个文件夹");
      return;
    }
    setBusy(true);
    try {
      // 与本地音乐页共用同一份扫描配置（忽略短音频 / 过小文件），避免两个入口行为不一致
      const [minSecs, minSize] = await Promise.all([
        ipc.getScanMinDuration().catch(() => 60),
        ipc.getScanMinSize().catch(() => ipc.DEFAULT_SCAN_MIN_SIZE),
      ]);
      const tracks = await ipc.scanLibrary(dirs, minSecs, minSize);
      toastSuccess(`扫描完成，共 ${tracks.length} 首`);
    } catch (err) {
      toastError(`扫描失败：${errMsg(err)}`);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="h-full min-w-0 overflow-y-auto px-6 pb-6">
      <PageHeader
        className="px-0"
        title={<span className="flex items-center gap-2"><BackButton />音乐文件夹</span>}
        description="添加音乐文件夹，点击「立即扫描」更新本地曲库。"
        actions={<>
        <AddDirButtons onPick={(p) => void add(p)} disabled={busy} />
        <IconButton
          label={busy ? "处理中…" : "立即扫描"}
          variant="outline"
          size="lg"
          hover="secondary"
          disabled={busy || dirs.length === 0}
          onClick={() => void rescan()}
        >
          <RefreshCw />
        </IconButton>
        </>}
      />

      {loading ? (
        <RowsSkeleton rows={5} cover="none" className="-mx-4" />
      ) : dirs.length === 0 ? (
        <EmptyState icon={FolderOpen} title="还没有添加任何文件夹" description="添加存放音乐的文件夹，即可开始扫描。" />
      ) : (
        <ul className="mt-2">
          {dirs.map((dir) => (
            <li
              key={dir}
              className="flex items-center gap-3 border-b border-border/50 py-4 last:border-b-0"
            >
              <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-secondary text-muted-foreground"><FolderOpen className="h-5 w-5" /></span>
              <span className="min-w-0 flex-1 truncate text-sm" title={dir}>{dir}</span>
              <IconButton
                label="移除"
                size="lg"
                hover="secondary"
                danger
                disabled={busy}
                onClick={() => void remove(dir)}
              >
                <Trash2 />
              </IconButton>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
