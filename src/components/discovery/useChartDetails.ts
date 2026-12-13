import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useKeepAliveActive } from "@/components/layout/keepAliveActive";
import { loadChartDetail } from "@/lib/chart-detail";
import {
  abandonPreparedPlayAction, bindPreparedPlayDependency, capturePauseGeneration,
  reservePlayAction, usePlayerStore,
} from "@/stores/player";
import { toastError } from "@/stores/toast";
import type { Chart, Track } from "@/types";

type ChartResults = Record<string, Track[] | null | undefined>;

export function useChartDetails(source: string, generation: number) {
  const [results, setResults] = useState<ChartResults>({});
  const requests = useRef(new Map<string, Promise<Track[] | null>>());
  const playQueue = usePlayerStore((store) => store.playQueue);
  const active = useKeepAliveActive();

  useLayoutEffect(() => {
    const current = requests.current;
    setResults({});
    return () => current.clear();
  }, [source, generation]);

  const load = useCallback((chart: Chart, force = false) => {
    if (chart.contentType === "programs" || chart.platform !== source) return Promise.resolve(null);
    const key = `${chart.platform}:${chart.id}`;
    const existing = requests.current.get(key);
    if (existing && !force) return existing;
    const request = loadChartDetail(chart, force, generation).catch(() => null);
    requests.current.set(key, request);
    void request.then((tracks) => {
      if (requests.current.get(key) !== request) return;
      setResults((previous) => ({ ...previous, [key]: tracks }));
    });
    return request;
  }, [source, generation]);

  const scheduler = useMemo(() => {
    const queue = new Map<string, Chart>();
    let running = 0;
    const drain = () => {
      while (running < 4 && queue.size) {
        const next = queue.entries().next().value;
        if (!next) return;
        queue.delete(next[0]);
        if (requests.current.has(next[0])) continue;
        running++;
        void load(next[1]).finally(() => {
          running--;
          drain();
        });
      }
    };
    const prefetch = (chart: Chart) => {
      if (!active || chart.platform !== source || chart.contentType === "programs") return;
      const key = `${chart.platform}:${chart.id}`;
      if (requests.current.has(key)) return;
      queue.set(key, chart);
      drain();
    };
    return { prefetch, clear: () => queue.clear() };
  }, [active, source, load]);
  useLayoutEffect(() => scheduler.clear, [scheduler]);

  const retry = (chart: Chart) => {
    const key = `${chart.platform}:${chart.id}`;
    setResults((previous) => ({ ...previous, [key]: undefined }));
    return load(chart, true);
  };

  const playChart = async (chart: Chart): Promise<void> => {
    const key = `${chart.platform}:${chart.id}`;
    if (chart.contentType === "programs" || results[key]?.length === 0) return;
    const pauseGeneration = capturePauseGeneration();
    const reservation = reservePlayAction();
    const request = results[key] === null ? retry(chart) : load(chart);
    const current = () => requests.current.get(key) === request && capturePauseGeneration() === pauseGeneration;
    const action = await reservation;
    if (!action) return;
    try {
      const tracks = await request;
      if (!tracks?.length || !current()) return;
      const dependency = Promise.resolve();
      if (!bindPreparedPlayDependency(action, dependency)) return;
      await playQueue(tracks, 0, dependency, current);
    } catch {
      if (current()) toastError("播放榜单失败，请重试");
    } finally {
      abandonPreparedPlayAction(action);
    }
  };

  return { results, load, prefetch: scheduler.prefetch, retry, playChart };
}
