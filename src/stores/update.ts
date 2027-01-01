import { create } from "zustand";
import type { AppUpdateInfo } from "@/types";

const DEFERRED_AT_KEY = "qt-app-update-deferred-at";
const DEFER_MS = 7 * 24 * 60 * 60 * 1000;
const SKIPPED_KEY = "qt-app-update-skipped-version";

function versionKey(info: AppUpdateInfo): string {
  return JSON.stringify([info.channel, info.versionCode]);
}

function readSkippedVersion(): string | null {
  try {
    return localStorage.getItem(SKIPPED_KEY);
  } catch {
    return null;
  }
}

function readDeferredAt(): number {
  try {
    return Number(localStorage.getItem(DEFERRED_AT_KEY)) || 0;
  } catch {
    return 0;
  }
}

interface UpdateStore {
  info: AppUpdateInfo | null;
  dismissed: boolean;
  deferredAt: number;
  skippedVersion: string | null;
  officialValid: boolean | null;
  setUpdate: (info: AppUpdateInfo | null, automatic?: boolean) => void;
  dismiss: (reason: "later" | "skip" | "installed") => void;
  setOfficialValid: (valid: boolean | null) => void;
}

export const useUpdateStore = create<UpdateStore>((set) => ({
  info: null,
  dismissed: false,
  deferredAt: readDeferredAt(),
  skippedVersion: readSkippedVersion(),
  officialValid: null,
  setUpdate: (info, automatic = false) => set(({ deferredAt, skippedVersion }) => {
    if (automatic && info && info.isForce !== 1 && versionKey(info) === skippedVersion) {
      return { info: null, dismissed: true };
    }
    const age = Date.now() - deferredAt;
    const deferred = deferredAt > 0 && age >= 0 && age < DEFER_MS;
    const dismissed = automatic && info != null && info.isForce !== 1 &&
      (info.updateType !== "1" || deferred);
    return { info, dismissed };
  }),
  dismiss: (reason) => set(({ info }) => {
    if (!info || info.isForce === 1) return {};
    if (reason === "installed") return { info: null, dismissed: true };
    if (reason === "skip") {
      const skippedVersion = versionKey(info);
      try {
        localStorage.setItem(SKIPPED_KEY, skippedVersion);
      } catch {
        // 存储不可用时仍在当前会话里跳过。
      }
      return { info: null, dismissed: true, skippedVersion };
    }
    const deferredAt = Date.now();
    try {
      localStorage.setItem(DEFERRED_AT_KEY, String(deferredAt));
    } catch {
      // 无法持久化时仍在本次运行中生效。
    }
    return { dismissed: true, deferredAt };
  }),
  setOfficialValid: (officialValid) => set({ officialValid }),
}));
