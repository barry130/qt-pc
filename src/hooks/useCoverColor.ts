import { useEffect } from "react";
import { useAppearanceStore } from "@/stores/appearance";
import { usePlayerStore } from "@/stores/player";
import { useNowPlayingCover } from "@/hooks/useNowPlayingLocalMedia";
import {
  deriveCoverPalette,
  extractCoverColor,
  parseCssColor,
  type CoverThemePalette,
} from "@/lib/skins";

let currentCoverPalette: CoverThemePalette | null = null;
const paletteListeners = new Set<() => void>();

function palettesEqual(
  left: CoverThemePalette | null,
  right: CoverThemePalette | null,
): boolean {
  if (left === right) return true;
  if (left === null || right === null) return false;
  return (
    left.primaryLight === right.primaryLight &&
    left.primaryDark === right.primaryDark &&
    left.bgLight === right.bgLight &&
    left.bgDark === right.bgDark &&
    left.sidebarLight === right.sidebarLight &&
    left.sidebarDark === right.sidebarDark
  );
}

function setCoverPalette(nextPalette: CoverThemePalette | null): void {
  if (palettesEqual(currentCoverPalette, nextPalette)) return;
  currentCoverPalette = nextPalette;
  for (const listener of paletteListeners) {
    listener();
  }
}

export function getCoverPalette(): CoverThemePalette | null {
  return currentCoverPalette;
}

export function subscribeCoverPalette(listener: () => void): () => void {
  paletteListeners.add(listener);
  return () => {
    paletteListeners.delete(listener);
  };
}

export function resetCoverPalette(): void {
  setCoverPalette(null);
}

/**
 * 跟随封面取色（R7 followCoverColor）：
 * 当 followCoverColor 开启且有播放曲目时，提取当前封面（含在线封面与本地内嵌封面）主色，
 * 派生出浅/深双模式的完整封面色板，交由 useAppearanceEffect 统一应用到主色、底色与侧栏。
 */
export function useCoverColor(): void {
  const followCoverColor = useAppearanceStore(
    (state) => state.preference.uiTheme !== "codex" && state.preference.followCoverColor,
  );
  const resolvedCover = useNowPlayingCover();
  const rawPicUrl = usePlayerStore((state) => state.state?.track?.picUrl ?? null);
  const coverUrl =
    resolvedCover ?? (rawPicUrl && /^(data:|blob:)/i.test(rawPicUrl) ? rawPicUrl : null);

  useEffect(() => {
    if (!followCoverColor || !coverUrl) {
      setCoverPalette(null);
      return;
    }

    let cancelled = false;

    void extractCoverColor(coverUrl).then((color) => {
      if (cancelled) return;
      if (!color) {
        setCoverPalette(null);
        return;
      }
      const rgb = parseCssColor(color);
      setCoverPalette(rgb ? deriveCoverPalette(rgb) : null);
    });

    return () => {
      cancelled = true;
    };
  }, [followCoverColor, coverUrl]);
}
