import { useCallback, useEffect, useRef, useState } from "react";
import { errMsg } from "@/lib/utils";
import { getIslandOptions, previewIslandOptions, setIslandOptions, type IslandOptions } from "@/services/island";
import { toastError } from "@/stores/toast";

// 主窗口只有一份设置。切页后再次打开也要等上一次写入，避免读到滑块拖动中的值。
let writes = Promise.resolve();
let failed: { options: IslandOptions; message: string } | null = null;

export function useIslandOptions() {
  const [draft, setDraft] = useState<IslandOptions | null>(null);
  const [error, setError] = useState("");
  const [loadAttempt, setLoadAttempt] = useState(0);
  const active = useRef(false);
  const latest = useRef<IslandOptions | null>(null);
  const revision = useRef(0);
  const previewTimer = useRef<number | undefined>(undefined);
  const saveTimer = useRef<number | undefined>(undefined);

  const flush = useCallback(() => {
    window.clearTimeout(previewTimer.current);
    window.clearTimeout(saveTimer.current);
    previewTimer.current = undefined;
    saveTimer.current = undefined;
    const options = latest.current;
    if (!options) return;
    latest.current = null;
    const saving = revision.current;
    writes = writes.then(async () => {
      try {
        await setIslandOptions(options);
        failed = null;
        if (active.current) setError("");
      } catch (reason) {
        if (saving !== revision.current) return;
        const message = errMsg(reason);
        failed = { options, message };
        if (!active.current) toastError(message);
        else setError(message);
      }
    });
  }, []);

  useEffect(() => {
    let disposed = false;
    active.current = true;
    void writes.then(async () => {
      if (disposed) return;
      const options = failed?.options ?? await getIslandOptions();
      if (disposed) return;
      setDraft(options);
      setError(failed?.message ?? "");
    }).catch(reason => {
      if (!disposed) setError(errMsg(reason));
    });
    window.addEventListener("pagehide", flush);
    return () => {
      disposed = true;
      active.current = false;
      window.removeEventListener("pagehide", flush);
      flush();
    };
  }, [loadAttempt, flush]);

  function change(options: IslandOptions, sliding = false) {
    setDraft(options);
    setError("");
    revision.current++;
    latest.current = options;
    if (!sliding) {
      flush();
      return;
    }

    // 拖动时最多约 30 次/秒，只发送尚未过时的值。停下、切页或失焦时一次写库。
    if (previewTimer.current === undefined) {
      previewTimer.current = window.setTimeout(() => {
        previewTimer.current = undefined;
        const snapshot = latest.current;
        writes = writes.then(async () => {
          if (!snapshot || snapshot !== latest.current) return;
          // 预览失败时最终写入仍会尝试调整窗口，并向用户报告错误。
          await previewIslandOptions(snapshot).catch(() => {});
        });
      }, 32);
    }
    window.clearTimeout(saveTimer.current);
    saveTimer.current = window.setTimeout(flush, 250);
  }

  function retry() {
    if (draft) change(draft);
    else {
      setError("");
      setLoadAttempt(value => value + 1);
    }
  }

  return { draft, change, error, retry, flush };
}
