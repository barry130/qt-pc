/**
 * 网络广播电台板块的状态机（功能②，LX-FM 泷芯流光模式）。
 *
 * ## 与私人 FM（radio.ts）的隔离
 * 广播完全不经播放器队列：播放走 broadcast.rs 的独立直播音路（下载线程 + spool +
 * 阻塞尾巴解码），所以「下一首/队列/统计」都不掺广播；起播前只把音乐播放器
 * 暂停让路，停止广播后不自动恢复音乐（用户自己按播放）。
 *
 * ## 播放韧性（对齐 LX-FM 源码语义）
 * 失败 → **顺序换线**（lineIndex+1，不回绕）→ 线路耗尽且是云听台 → **强制刷新
 * 列表**拿新 token 的线路从头再试 → 最多 MAX_REFRESH_ATTEMPTS(2) 轮 → 放弃并报错。
 * 每次换线/刷新都换 attemptSerial，旧尝试的迟到错误事件按序号丢弃，绝不连锁。
 *
 * ## 收藏
 * 收藏存整台电台（含线路快照），localStorage 持久化；线路过期时播放路径会自动
 * 走刷新，收藏本身不保存「当时能否播」的判断。
 */
import { create } from "zustand";
import { t } from "@/lib/i18n";
import * as ipc from "@/services/ipc";
import type { BroadcastCategory, BroadcastLine, BroadcastProvince, BroadcastStation, BroadcastStatus } from "@/services/ipc";
import { usePlayerStore } from "@/stores/player";

export type BroadcastTab = "cloud" | "browser" | "cctv" | "favorites";

const FAVORITES_KEY = "quietmusic.broadcast.favorites";
/** 云听线路耗尽后的强制刷新轮数上限（LX-FM MAX_AUTO_RETRIES 同值） */
const MAX_REFRESH_ATTEMPTS = 2;

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

const IDLE_STATUS: BroadcastStatus = {
  state: "idle",
  stationId: null,
  stationName: null,
  lineName: null,
  error: null,
};

function readFavorites(): BroadcastStation[] {
  try {
    const raw = window.localStorage.getItem(FAVORITES_KEY);
    if (raw === null) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is BroadcastStation =>
        !!item && typeof item === "object" &&
        typeof (item as BroadcastStation).id === "string" &&
        Array.isArray((item as BroadcastStation).lines),
    );
  } catch {
    return [];
  }
}

function writeFavorites(list: BroadcastStation[]): void {
  try {
    window.localStorage.setItem(FAVORITES_KEY, JSON.stringify(list));
  } catch {
    // 存不进去（隐私模式）就只留在内存里：收藏功能可用，重启丢失
  }
}

/** 当前播放尝试的账本（模块级：不进 React 状态，避免每步重渲染） */
interface Attempt {
  station: BroadcastStation;
  lines: BroadcastLine[];
  lineIndex: number;
  refreshCount: number;
}

let attempt: Attempt | null = null;
/** 每次起播/换线/刷新递增；迟到的错误事件按它丢弃 */
let attemptSerial = 0;
/** 已处理过的错误事件序号（同一条线 invoke 拒绝与事件双报时去重） */
let handledSerial = 0;

interface BroadcastState {
  tab: BroadcastTab;
  categories: BroadcastCategory[];
  provinces: BroadcastProvince[];
  categoryId: number;
  provinceCode: number;
  cloudStations: BroadcastStation[];
  cloudLoading: boolean;
  cloudError: string | null;
  browserProvinceCode: number;
  browserStations: BroadcastStation[];
  browserLoading: boolean;
  browserError: string | null;
  cctvStations: BroadcastStation[];
  favorites: BroadcastStation[];
  status: BroadcastStatus;
  currentStation: BroadcastStation | null;
  /** 前端自产的最后一次播放错误（后端错误在 status.error 里） */
  playbackError: string | null;
  volume: number;

  setTab: (tab: BroadcastTab) => void;
  ensureCatalog: () => Promise<void>;
  loadCloud: (force?: boolean) => Promise<void>;
  setCategory: (id: number) => void;
  setProvince: (code: number) => void;
  loadBrowser: (code: number) => Promise<void>;
  ensureCctv: () => Promise<void>;
  toggleFavorite: (station: BroadcastStation) => void;
  play: (station: BroadcastStation, lineIndex?: number) => Promise<void>;
  retry: () => Promise<void>;
  hydratePlayback: () => Promise<void>;
  pause: () => Promise<void>;
  resume: () => Promise<void>;
  stop: () => void;
  setVolume: (volume: number) => void;
  /** 全局监听转发 `broadcast://status`，与目录页生命周期无关 */
  onStatus: (status: BroadcastStatus) => void;
}

export const useBroadcastStore = create<BroadcastState>((set, get) => {
  let cloudSerial = 0;
  let browserSerial = 0;

  function discardCancelledRequest(serial: number, message: string): boolean {
    if (serial !== attemptSerial) return true;
    if (message !== "broadcast_playback_cancelled") return false;
    attemptSerial += 1;
    attempt = null;
    set({ status: IDLE_STATUS, currentStation: null, playbackError: null });
    return true;
  }

  /** 起播当前 attempt 的当前线路 */
  async function tryPlay(serial: number): Promise<void> {
    if (!attempt || serial !== attemptSerial) return;
    const line = attempt.lines[attempt.lineIndex];
    if (!line) return;
    const station = attempt.station;
    set({
      playbackError: null,
      status: {
        state: "buffering",
        stationId: station.id,
        stationName: station.name,
        lineName: line.name,
        error: null,
      },
    });
    try {
      await usePlayerStore.getState().pauseForAction();
    } catch (error) {
      if (serial !== attemptSerial) return;
      attempt = null;
      const message = errMsg(error);
      set({
        playbackError: message,
        status: { ...get().status, state: "error", error: message },
      });
      return;
    }
    if (serial !== attemptSerial) return;
    try {
      const status = await ipc.broadcastPlay({
        stationId: station.id,
        stationName: station.name,
        lineName: line.name,
        url: line.url,
        volume: get().volume,
      });
      if (serial !== attemptSerial) return; // 期间用户换了台/停了：丢弃
      set({ status });
    } catch (err) {
      void handleFailure(serial, errMsg(err));
    }
  }

  /** 一次失败的全部出路：换线 → 刷新线路 → 放弃 */
  async function handleFailure(serial: number, message: string): Promise<void> {
    if (discardCancelledRequest(serial, message)) return;
    if (!attempt || serial !== attemptSerial) return;
    if (serial <= handledSerial) return; // 同一条线的重复错误只处理一次
    handledSerial = serial;
    const nextIndex = attempt.lineIndex + 1;
    if (nextIndex < attempt.lines.length) {
      attempt.lineIndex = nextIndex;
      attemptSerial += 1;
      await tryPlay(attemptSerial);
      return;
    }
    if (attempt.station.source === "cloud" && attempt.refreshCount < MAX_REFRESH_ATTEMPTS) {
      attempt.refreshCount += 1;
      const { categoryId, provinceCode } = get();
      try {
        const fresh = await ipc.broadcastRefreshLines(attempt.station.id, categoryId, provinceCode);
        if (!attempt || serial !== attemptSerial) return;
        if (fresh.length > 0) {
          attempt.lines = fresh;
          attempt.lineIndex = 0;
          attemptSerial += 1;
          await tryPlay(attemptSerial);
          return;
        }
      } catch {
        if (!attempt || serial !== attemptSerial) return;
      }
    }
    const station = attempt.station;
    attempt = null;
    set({
      playbackError: message || t("broadcast.errorTitle"),
      status: {
        state: "error",
        stationId: station.id,
        stationName: station.name,
        lineName: null,
        error: message || null,
      },
    });
  }

  return {
    tab: "cloud",
    categories: [],
    provinces: [],
    categoryId: 0,
    provinceCode: 0,
    cloudStations: [],
    cloudLoading: false,
    cloudError: null,
    browserProvinceCode: 0,
    browserStations: [],
    browserLoading: false,
    browserError: null,
    cctvStations: [],
    favorites: readFavorites(),
    status: IDLE_STATUS,
    currentStation: null,
    playbackError: null,
    volume: 0.9,

    setTab: (tab) => {
      set({ tab });
      if (tab === "cloud") {
        if (get().cloudStations.length === 0) void get().loadCloud();
      } else if (tab === "browser") {
        void get().ensureCatalog();
        if (get().browserStations.length === 0) void get().loadBrowser(get().browserProvinceCode);
      } else if (tab === "cctv") {
        void get().ensureCctv();
      }
    },

    ensureCatalog: async () => {
      if (get().categories.length > 0 && get().provinces.length > 0) return;
      try {
        const [categories, provinces] = await Promise.all([
          ipc.broadcastCategories(),
          ipc.broadcastProvinces(),
        ]);
        const availableCategories = categories.filter(item => item.id !== 0 && item.name !== "全部" && item.name !== "全部分类");
        const availableProvinces = [
          { code: 0, name: t("broadcast.provinceNational") },
          ...provinces.filter(item => item.code !== 0),
        ];
        set({
          categories: availableCategories, provinces: availableProvinces,
          categoryId: availableCategories.some(item => item.id === get().categoryId) ? get().categoryId : availableCategories[0]?.id ?? 0,
          provinceCode: availableProvinces.some(item => item.code === get().provinceCode) ? get().provinceCode : 0,
        });
      } catch (err) {
        set({ cloudError: errMsg(err) });
      }
    },

    loadCloud: async (force) => {
      const serial = ++cloudSerial;
      set({ cloudLoading: true, cloudError: null });
      try {
        if (get().categories.length === 0 || get().provinces.length === 0) await get().ensureCatalog();
        if (serial !== cloudSerial) return;
        const { categoryId, provinceCode, provinces } = get();
        if (!categoryId || !provinces.some(province => province.code === provinceCode)) {
          throw new Error(t("broadcast.catalogUnavailable"));
        }
        const stations = await ipc.broadcastStations(categoryId, provinceCode, force === true);
        if (serial !== cloudSerial) return;
        set({ cloudStations: stations, cloudLoading: false });
      } catch (err) {
        if (serial !== cloudSerial) return;
        set({ cloudLoading: false, cloudError: errMsg(err) });
      }
    },

    setCategory: (id) => {
      if (get().categoryId === id) return;
      set({ categoryId: id, cloudStations: [] });
      void get().loadCloud();
    },

    setProvince: (code) => {
      if (get().provinceCode === code) return;
      set({ provinceCode: code, cloudStations: [] });
      void get().loadCloud();
    },

    loadBrowser: async (code) => {
      const serial = ++browserSerial;
      set({
        browserStations: code === get().browserProvinceCode ? get().browserStations : [],
        browserProvinceCode: code, browserLoading: true, browserError: null,
      });
      try {
        await get().ensureCatalog();
        if (serial !== browserSerial) return;
        const provinceName =
          code === 0 ? null : get().provinces.find((p) => p.code === code)?.name ?? null;
        const stations = await ipc.broadcastPublicStations(provinceName, 200);
        if (serial !== browserSerial) return;
        set({ browserStations: stations, browserLoading: false });
      } catch (err) {
        if (serial !== browserSerial) return;
        set({ browserLoading: false, browserError: errMsg(err) });
      }
    },

    ensureCctv: async () => {
      if (get().cctvStations.length > 0) return;
      try {
        const presets = await ipc.broadcastCctvPresets();
        set({ cctvStations: presets });
      } catch {
        // 预置是本地常量，失败几乎不可能；静默即可
      }
    },

    toggleFavorite: (station) => {
      const list = get().favorites;
      const exists = list.some((item) => item.id === station.id);
      const next = exists ? list.filter((item) => item.id !== station.id) : [...list, station];
      writeFavorites(next);
      set({ favorites: next });
    },

    play: async (station, lineIndex) => {
      const index = lineIndex ?? 0;
      const line = station.lines[index];
      if (!line) {
        // Selecting an unavailable station still ends the previous live session.
        // Otherwise its audio and late replies can survive behind the error page.
        get().stop();
        const message = t("broadcast.noLines");
        set({
          currentStation: station,
          playbackError: message,
          status: {
            state: "error",
            stationId: station.id,
            stationName: station.name,
            lineName: null,
            error: message,
          },
        });
        return;
      }
      set({ currentStation: station });
      attempt = { station, lines: station.lines, lineIndex: index, refreshCount: 0 };
      attemptSerial += 1;
      await tryPlay(attemptSerial);
    },

    retry: async () => {
      const station = get().currentStation;
      if (station) await get().play(station);
    },

    hydratePlayback: async () => {
      if (get().status.state !== "idle") return;
      const serial = attemptSerial;
      try {
        const status = await ipc.broadcastStatus();
        if (serial !== attemptSerial || get().status.state !== "idle" || !status || status.state === "idle") return;
        const { favorites, cloudStations, browserStations, cctvStations } = get();
        const station = [...favorites, ...cloudStations, ...browserStations, ...cctvStations]
          .find(item => item.id === status.stationId) ?? null;
        set({ status, currentStation: station });
      } catch {
        // The live output may not exist yet. Future events still update the session.
      }
    },

    pause: async () => {
      const serial = attemptSerial;
      try {
        const status = await ipc.broadcastPause();
        if (serial === attemptSerial) set({ status });
      } catch (err) {
        if (serial === attemptSerial) set({ playbackError: errMsg(err) });
      }
    },

    resume: async () => {
      const serial = attemptSerial;
      try {
        await usePlayerStore.getState().pauseForAction();
        if (serial !== attemptSerial) return;
        const status = await ipc.broadcastResume();
        if (serial === attemptSerial) set({ status, playbackError: null });
      } catch (err) {
        if (discardCancelledRequest(serial, errMsg(err))) return;
        if (serial === attemptSerial) set({ playbackError: errMsg(err) });
      }
    },

    stop: () => {
      attemptSerial += 1; // 让在途的换线/刷新全部失效
      attempt = null;
      set({ playbackError: null, status: IDLE_STATUS, currentStation: null });
      void ipc.broadcastStop().catch(() => undefined);
    },

    setVolume: (volume) => {
      set({ volume });
      if (get().status.state !== "idle") {
        void ipc.broadcastSetVolume(volume).catch(() => undefined);
      }
    },

    onStatus: (status) => {
      const current = get().status;
      // broadcast_play stops its previous native stream first and emits idle.
      if (status.state === "idle" && attempt !== null) return;
      if (attempt === null && current.state === "error") return;
      // Delayed native events must not resurrect a stopped station or replace a new one.
      if (status.stationId && status.stationId !== current.stationId) return;
      if (status.lineName && current.lineName && status.lineName !== current.lineName) return;
      set({ status });
      if (status.state === "error") {
        void handleFailure(attemptSerial, status.error ?? "");
      }
    },
  };
});

/** 便捷选择器：当前台是否正在播（含缓冲/暂停） */
export function broadcastIsActive(status: BroadcastStatus): boolean {
  return status.state === "buffering" || status.state === "playing" || status.state === "paused";
}
