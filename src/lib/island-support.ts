/** Tauri identifies the target at build time. The regular Vite preview uses the browser OS. */
export function supportsIsland(): boolean {
  const platform = import.meta.env.TAURI_ENV_PLATFORM;
  return platform ? platform === "windows" : /\bWindows NT\b/.test(globalThis.navigator?.userAgent ?? "");
}
