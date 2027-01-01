import { useEffect } from "react";
import * as ipc from "@/services/ipc";
import { useUpdateStore } from "@/stores/update";
import type { AppUpdateInfo } from "@/types";

export function useUpdateCheck(): void {
  const setUpdate = useUpdateStore((s) => s.setUpdate);
  const setOfficialValid = useUpdateStore((s) => s.setOfficialValid);

  useEffect(() => {
    // 官方版本校验与检查更新互相独立。自动检查失败时保留上次状态。
    void ipc.astralCheckOfficialVersion().then(
      (result) => setOfficialValid(result != null),
      () => setOfficialValid(null),
    );
    void runCheck(setUpdate, true).catch(() => {});
  }, [setUpdate, setOfficialValid]);
}

async function fetchUpdate(): Promise<AppUpdateInfo | null> {
  const [update, current] = await Promise.all([ipc.astralAppUpdate(), ipc.getAppVersion()]);
  if (!update?.versionName?.trim()) return null;
  const versionCode = Number(update.versionCode);
  if (!Number.isSafeInteger(versionCode) || versionCode <= current.versionCode) return null;
  return {
    ...update,
    versionCode,
    versionInfo: update.versionInfo ?? "",
    browserUrl: update.browserUrl?.trim() ?? "",
    downloadUrl: update.downloadUrl?.trim() ?? "",
    updateType: String(update.updateType ?? "1"),
    isForce: Number(update.isForce) === 1 ? 1 : 0,
  };
}

let checking: { result: Promise<AppUpdateInfo | null>; automatic: boolean } | null = null;

/** 同时发生的启动检查与手动检查复用请求，手动展示优先。 */
export function runCheck(
  setUpdate: (info: AppUpdateInfo | null, automatic: boolean) => void,
  automatic = false,
): Promise<AppUpdateInfo | null> {
  if (checking) {
    if (!automatic) checking.automatic = false;
    return checking.result;
  }
  const result = fetchUpdate().then((info) => {
    setUpdate(info, checking?.automatic ?? automatic);
    return info;
  }).finally(() => {
    checking = null;
  });
  checking = { result, automatic };
  return result;
}
