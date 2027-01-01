import { create } from "zustand";
import type { AppUpdateInfo } from "@/types";

const DEFERRED_AT_KEY = "qt-app-update-deferred-at";
const DEFER_MS = 7 * 24 * 60 * 60 * 1000;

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
  officialValid: boolean | null;
  setUpdate: (info: AppUpdateInfo | null, automatic?: boolean) => void;
  dismiss: (reason: "later" | "installed") => void;
  setOfficialValid: (valid: boolean | null) => void;
}

export const useUpdateStore = create<UpdateStore>((set) => ({
  info: null,
  dismissed: false,
  deferredAt: readDeferredAt(),
  officialValid: null,
  setUpdate: (info, automatic = false) => set(({ deferredAt }) => {
    const age = Date.now() - deferredAt;
    const deferred = deferredAt > 0 && age >= 0 && age < DEFER_MS;
    const dismissed = automatic && info != null && info.isForce !== 1 &&
      (info.updateType !== "1" || deferred);
    return { info, dismissed };
  }),
  dismiss: (reason) => set(({ info }) => {
    if (!info || info.isForce === 1) return {};
    if (reason === "installed") return { info: null, dismissed: true };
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
