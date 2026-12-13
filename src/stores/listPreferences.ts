import { create } from "zustand";

export const homeSections = {
  shortcuts: "discovery.title", mix: "discovery.section.mix", latest: "discovery.section.latest",
  playlists: "discovery.section.playlists", charts: "discovery.section.charts",
} as const;
export type HomeSection = keyof typeof homeSections;
export const homeSectionIds = Object.keys(homeSections) as HomeSection[];
const defaultShortcuts = ["favorites", "local", "history", "daily", "fm", "broadcast", "podcast"] as const;
export const homeShortcutIds = [...defaultShortcuts, "latest", "playlists", "charts", "recognition"] as const;
export type HomeShortcut = typeof homeShortcutIds[number];
export type Density = "compact" | "standard" | "comfortable";
interface Preferences {
  density: Density;
  doubleClick: boolean;
  hideGuide: boolean;
  order: HomeSection[];
  hidden: HomeSection[];
  shortcuts: HomeShortcut[];
}
const key = ["quietmusic", "list-preferences", "v1"].join(".");

function readShortcuts(saved: unknown): HomeShortcut[] {
  if (!Array.isArray(saved)) return [...defaultShortcuts];
  const valid = saved.filter((id): id is HomeShortcut => homeShortcutIds.includes(id));
  return valid.length || saved.length === 0 ? [...new Set(valid)] : [...defaultShortcuts];
}

function read(): Preferences {
  const defaults: Preferences = {
    density: "standard", doubleClick: false, hideGuide: false,
    order: homeSectionIds, hidden: [], shortcuts: [...defaultShortcuts],
  };
  try {
    const value = JSON.parse(localStorage.getItem(key) ?? "{}") as Partial<Preferences>;
    const order = Array.isArray(value.order) ? value.order.filter((section) => homeSectionIds.includes(section)) : [];
    return {
      density: value.density === "compact" || value.density === "comfortable" ? value.density : "standard",
      doubleClick: value.doubleClick === true,
      hideGuide: value.hideGuide === true,
      order: [...new Set([...order, ...homeSectionIds])],
      hidden: homeSectionIds.filter((section) => Array.isArray(value.hidden) && value.hidden.includes(section)),
      shortcuts: readShortcuts(value.shortcuts),
    };
  } catch { return defaults; }
}
export const useListPreferences = create<Preferences>(() => read());
useListPreferences.subscribe((prefs) => {
  try { localStorage.setItem(key, JSON.stringify(prefs)); } catch { return; }
});

export function setHomeShortcut(id: HomeShortcut, action: "show" | "hide" | "pin"): void {
  useListPreferences.setState(({ shortcuts }) => {
    const others = shortcuts.filter((item) => item !== id);
    if (action === "pin") return { shortcuts: [id, ...others] };
    return { shortcuts: action === "show" ? [...others, id] : others };
  });
}

export function resetHomeShortcuts(): void {
  useListPreferences.setState({ shortcuts: [...defaultShortcuts] });
}

export function playOnClick(detail: number) {
  return detail === 0 || detail === (useListPreferences.getState().doubleClick ? 2 : 1);
}

export function songRowStyle(density: Density, windowed: boolean, queue = false): React.CSSProperties {
  const height = density === "compact" ? "2.875rem" : density === "comfortable" ? "4rem" : queue ? "calc(3.25rem + 2px)" : "3.5rem";
  return {
    minHeight: height,
    paddingBlock: density === "compact" ? "0.1875rem" : density === "comfortable" ? "0.75rem" : undefined,
    ...(windowed && { height, contentVisibility: "visible" }),
  };
}
