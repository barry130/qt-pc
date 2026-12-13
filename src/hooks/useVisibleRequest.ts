import { useEffect, useRef } from "react";
import { useKeepAliveActive } from "@/components/layout/keepAliveActive";

export function useVisibleRequest(start: () => void | (() => void), revision: string | number = 0) {
  const active = useKeepAliveActive();
  const current = useRef<{ start: typeof start; revision: string | number; dispose: void | (() => void) } | null>(null);
  useEffect(() => {
    if (current.current?.start === start && current.current.revision === revision) return;
    current.current?.dispose?.();
    current.current = active ? { start, revision, dispose: start() } : null;
  }, [active, start, revision]);
  useEffect(() => () => {
    current.current?.dispose?.();
    current.current = null;
  }, []);
}
