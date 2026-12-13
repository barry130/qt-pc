import type { Chart, Track } from "@/types";
import * as sourceApi from "@/source-scripts";

/**
 * 榜单详情缓存（进程内，键 = `音源:榜单 id`）。
 *
 * 卡片只要前 3 首，但 chartDetail 契约没有 limit 参数、只能整榜拉回来
 * （酷我/咪咕在脚本侧还是翻页取的），既然拉都拉了就留着：重渲染、切走再切回、
 * 以及「播放整榜」都直接命中，不至于为同一个榜反复打源站。
 *
 * 缓存**跨页面共用** —— 首页「榜单精选」与 /charts 展示的是同一批榜单，从首页点
 * 「全部榜单」进来时，两个页面看到的前几首正因为读同一份缓存才是同一批数据；
 * 各留一份的话换个页面就要把整榜重拉一遍。
 */
const chartDetailCache = new Map<string, { chart: Chart; request: Promise<Track[]> }>();
let cacheGeneration = 0;
const lists = new Map<string, Promise<Chart[]>>();
const detailLimit = 80;

export function loadChartList(source: string, generation: number): Promise<Chart[]> {
  const key = JSON.stringify([source, generation]);
  const existing = lists.get(key);
  if (existing) return existing;
  const request = sourceApi.getCharts(source).finally(() => {
    if (lists.get(key) === request) lists.delete(key);
  });
  lists.set(key, request);
  return request;
}

export function getCachedChart(platform: string, id: string, generation: number): Chart | undefined {
  if (generation !== cacheGeneration) return undefined;
  return chartDetailCache.get(`${platform}:${id}`)?.chart;
}

/** 清空进程内榜单详情缓存，返回被清理的榜单数。 */
export function clearChartDetailCache(): number {
  const count = chartDetailCache.size;
  lists.clear();
  chartDetailCache.clear();
  return count;
}

/** 榜单详情（带进程内缓存）；`force` 绕过缓存重打源站 */
export function loadChartDetail(chart: Chart, force = false, generation = cacheGeneration): Promise<Track[]> {
  if (generation !== cacheGeneration) {
    clearChartDetailCache();
    cacheGeneration = generation;
  }
  const key = `${chart.platform}:${chart.id}`;
  const hit = chartDetailCache.get(key);
  if (!force && hit) {
    chartDetailCache.delete(key);
    chartDetailCache.set(key, hit);
    return hit.request;
  }
  const request = sourceApi.getChartDetail(chart).then((rows) => Array.isArray(rows) ? rows : [])
    .catch((error: unknown) => {
      if (chartDetailCache.get(key)?.request === request) chartDetailCache.delete(key);
      throw error;
    });
  chartDetailCache.set(key, { chart, request });
  if (chartDetailCache.size > detailLimit) {
    const oldest = chartDetailCache.keys().next().value;
    if (oldest !== undefined) chartDetailCache.delete(oldest);
  }
  return request;
}
