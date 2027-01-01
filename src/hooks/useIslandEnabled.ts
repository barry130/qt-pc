import { useEffect, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { getIslandEnabled } from "@/services/island";

/** 先监听再读取，托盘或小窗在读取期间的操作优先于迟到的快照。 */
export function useIslandEnabled() {
  const [enabled, setEnabled] = useState<boolean | null>(null);
  useEffect(() => {
    let disposed = false;
    let changed = false;
    let off: (() => void) | undefined;
    async function init() {
      try {
        off = await listen<boolean>("island-window-changed", ({ payload }) => {
          changed = true;
          if (!disposed) setEnabled(payload);
        });
      } catch {
        // 监听不可用时仍读取当前值，允许用户从设置直接开关。
      }
      if (disposed) {
        off?.();
        return;
      }
      const initial = await getIslandEnabled().catch(() => false);
      if (!disposed && !changed) setEnabled(initial);
    }
    void init();
    return () => {
      disposed = true;
      off?.();
    };
  }, []);
  return { enabled, setEnabled };
}
