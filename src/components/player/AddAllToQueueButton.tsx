import { useState } from "react";
import { ListPlus } from "lucide-react";
import type { Track } from "@/types";
import * as ipc from "@/services/ipc";
import { useT } from "@/lib/i18n";
import { cn, errMsg } from "@/lib/utils";
import { toastError, toastSuccess } from "@/stores/toast";
import { IconButton, Spinner } from "@/components/ui";

/**
 * 页头「全部添加到播放列表」：与「播放全部」并排的次级动作。
 *
 * 只把曲目追加到队尾，不打断当前播放（`queue_append`）；成功后走全局右上角
 * 轻提示回执，不在页头里塞文案把整排按钮推来推去（同 BatchBar 的 report 口径）。
 * 外观与歌单详情页其它次级按钮一致：outline / lg / h-9 w-9 / rounded-lg。
 */
export function AddAllToQueueButton(props: {
  tracks: Track[];
  disabled?: boolean;
  filtered?: boolean;
  className?: string;
}): React.JSX.Element {
  const { tracks, disabled = false } = props;
  const tr = useT();
  const [busy, setBusy] = useState(false);

  const addAll = async (): Promise<void> => {
    if (busy || tracks.length === 0) return;
    setBusy(true);
    try {
      await ipc.queueAppend(tracks);
      toastSuccess(tr("queueAction.addedToast", { count: tracks.length }));
    } catch (err) {
      toastError(tr("queueAction.addFailedToast", { error: errMsg(err) }));
    } finally {
      setBusy(false);
    }
  };

  return (
    <IconButton
      label={busy ? tr("queueAction.addingAll") : props.filtered
        ? tr("queueAction.addFiltered", { count: tracks.length })
        : tr("queueAction.addAll")}
      variant="outline"
      size="lg"
      hover="secondary"
      disabled={disabled || busy || tracks.length === 0}
      className={cn("h-9 w-9 rounded-lg", props.className)}
      onClick={() => void addAll()}
    >
      {busy ? <Spinner size="sm" /> : <ListPlus className="h-4 w-4" />}
    </IconButton>
  );
}
