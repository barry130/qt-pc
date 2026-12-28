import type { DataCapability, HttpLine, LineDescriptor, LineRef, PlatformRoutes, PluginManifest, PluginSystem, SourceStateVo } from "./source-update";

export function lineKey(ref: LineRef): string {
  return ref.platform + "/" + ref.lineId;
}

export function linesOf(manifest: PluginManifest, routes: PlatformRoutes, system?: PluginSystem): LineDescriptor[] {
  const lines = [...manifest.lines, ...(routes.customLines ?? [])];
  return system ? lines.filter(line => !line.systems || line.systems.includes(system)) : lines;
}

export function supportsData(manifest: PluginManifest, capability: DataCapability) {
  if (manifest.format === "http") return !!manifest.data && Object.hasOwn(manifest.data, capability);
  if (capability === "account") return manifest.permissions.includes("account");
  return manifest.features?.[capability] !== false;
}

export function canMatch(manifest: PluginManifest, routes: PlatformRoutes) {
  return routes.allowMatch !== false && supportsData(manifest, "search") && !routes.disabledData?.includes("search");
}

export function orderedLines(manifest: PluginManifest, routes: PlatformRoutes, purpose: string, quality: string) {
  const lines = linesOf(manifest, routes);
  const order = new Set([
    ...routes.byPurpose?.[purpose + ":" + quality] ?? [],
    ...routes.byQuality?.[quality] ?? [],
    ...routes.byPurpose?.[purpose] ?? [],
    ...routes.order ?? [],
    ...lines.map(line => line.id),
  ]);
  return Array.from(order).flatMap(id => lines.filter(line => line.id === id));
}

export function setOrder(routes: PlatformRoutes, purpose: string, quality: string, order?: string[]): PlatformRoutes {
  if (purpose) {
    const byPurpose = { ...routes.byPurpose };
    const key = quality ? purpose + ":" + quality : purpose;
    if (order) byPurpose[key] = order;
    else delete byPurpose[key];
    return { ...routes, byPurpose };
  }
  if (quality) {
    const byQuality = { ...routes.byQuality };
    if (order) byQuality[quality] = order;
    else delete byQuality[quality];
    return { ...routes, byQuality };
  }
  return { ...routes, order };
}

export function removeLine(routes: PlatformRoutes, platform: string, line: HttpLine): PlatformRoutes {
  const prune = (ids?: string[]) => ids?.filter(id => id !== line.id);
  const clean = (orders?: Record<string, string[]>) =>
    Object.fromEntries(Object.entries(orders ?? {}).map(([id, ids]) => [id, ids.filter(item => item !== line.id)]));
  return {
    ...routes,
    customLines: routes.customLines?.filter(item => item.id !== line.id),
    order: prune(routes.order), disabled: prune(routes.disabled), noBorrow: prune(routes.noBorrow),
    noDownload: prune(routes.noDownload), byQuality: clean(routes.byQuality), byPurpose: clean(routes.byPurpose),
    customOrder: routes.customOrder?.filter(ref => ref.platform !== platform || ref.lineId !== line.id),
  };
}

export function replaceRoutes(state: SourceStateVo, platform: string, draft: PlatformRoutes): SourceStateVo["routes"] {
  const routes = { ...state.routes, [platform]: draft };
  const removed = new Set(state.routes[platform]?.customLines?.filter(
    item => !draft.customLines?.some(line => line.id === item.id),
  ).map(item => item.id));
  if (removed.size) {
    const keep = (ref: LineRef) => ref.platform !== platform || !removed.has(ref.lineId);
    for (const [id, value] of Object.entries(routes)) {
      if (id !== platform) routes[id] = {
        ...value, fallback: value.fallback?.filter(keep), customOrder: value.customOrder?.filter(keep),
      };
    }
  }
  return routes;
}

export function borrowable(state: SourceStateVo, platform: string) {
  if (platform === "bili") return [];
  return state.plugins.flatMap(({ enabled, manifest }) => {
    const target = manifest.platform;
    const routes = state.routes[target] ?? {};
    if (target === "bili" || target === platform || !enabled || !canMatch(manifest, routes)) return [];
    return orderedLines(manifest, routes, "", "").filter(line => line.borrow !== false &&
      (!line.systems || line.systems.includes(state.platform)) &&
      !routes.disabled?.includes(line.id) && !routes.noBorrow?.includes(line.id)).map(line => ({
        ref: { platform: target, lineId: line.id }, name: manifest.name + " · " + line.name,
      }));
  });
}

/** Keep the slots of lines from other operating systems when an order is synced. */
export function moveVisibleLine(all: LineDescriptor[], visible: LineDescriptor[], index: number, delta: number) {
  const ids = all.map(line => line.id);
  const from = ids.indexOf(visible[index]?.id);
  const to = ids.indexOf(visible[index + delta]?.id);
  if (from >= 0 && to >= 0) [ids[from], ids[to]] = [ids[to], ids[from]];
  return ids;
}

export function moved<T>(items: T[], index: number, delta: number): T[] {
  const target = index + delta;
  if (target < 0 || target >= items.length) return items;
  const result = [...items];
  const [item] = result.splice(index, 1);
  result.splice(target, 0, item);
  return result;
}
