const SWITCHING_CLASS = "qt-theme-switching";

let pendingFrameOne: number | null = null;
let pendingFrameTwo: number | null = null;

export function cancelPendingThemeSwitch(): void {
  if (typeof window === "undefined") return;
  if (pendingFrameOne !== null) {
    window.cancelAnimationFrame(pendingFrameOne);
    pendingFrameOne = null;
  }
  if (pendingFrameTwo !== null) {
    window.cancelAnimationFrame(pendingFrameTwo);
    pendingFrameTwo = null;
  }
}

export function flushThemeSurfaceSwitch(): void {
  if (typeof document === "undefined" || typeof window === "undefined") return;
  const root = document.documentElement;
  cancelPendingThemeSwitch();
  root.classList.add(SWITCHING_CLASS);
  void root.offsetHeight;
  pendingFrameOne = window.requestAnimationFrame(() => {
    pendingFrameOne = null;
    pendingFrameTwo = window.requestAnimationFrame(() => {
      pendingFrameTwo = null;
      root.classList.remove(SWITCHING_CLASS);
    });
  });
}
