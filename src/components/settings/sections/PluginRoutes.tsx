import { useId, useState } from "react";
import { ArrowDown, ArrowLeft, ArrowUp, AudioLines, Plus } from "lucide-react";
import { Button, Checkbox, IconButton, Modal, Select, Tabs } from "@/components/ui";
import { useT } from "@/lib/i18n";
import { cn, stripErrorUrls } from "@/lib/utils";
import { engineInvoke } from "@/source-engine/client";
import {
  borrowable, canMatch, customLineKey, lineKey, moved, moveVisibleLine, orderedLines, removeLine, replaceRoutes, routeQualityName, setOrder, supportsData, withExternalLines,
} from "@/source-scripts/plugin-routes";
import {
  OFFICIAL_PLATFORMS, saveRoutes, type DataCapability, type HttpLine, type LineDescriptor, type LineRef, type PlatformRoutes,
  type PluginManifest, type SourceStateVo,
} from "@/source-scripts/source-update";
import { HttpRouteForm } from "./HttpRouteForm";
import { PluginRouteSync, type CloudBaseline } from "./PluginRouteSync";

const routeSections = ["own", "fallback", "data"] as const;

const capabilities: DataCapability[] = ["search", "artist", "album", "latest", "hotWords", "playlists", "charts", "lyric", "cover", "account"];

function toggle<T>(list: T[] = [], item: T): T[] {
  return list.includes(item) ? list.filter(value => value !== item) : [...list, item];
}

function Arrows({ index, count, name, onMove }: { index: number; count: number; name: string; onMove: (delta: number) => void }) {
  const t = useT();
  return (
    <div className="flex shrink-0 items-center gap-0.5 rounded-lg bg-muted/65 p-0.5">
      <IconButton disabled={index === 0} label={t("plugin.up") + " " + name} onClick={() => onMove(-1)}><ArrowUp /></IconButton>
      <IconButton disabled={index + 1 === count} label={t("plugin.down") + " " + name} onClick={() => onMove(1)}><ArrowDown /></IconButton>
    </div>
  );
}

/** Explicit empty arrays are meaningful, including when a target is temporarily uninstalled. */
function PriorityList<T>({ choices, selected, identify, onChange }: {
  choices: { ref: T; name: string }[];
  selected: T[];
  identify: (ref: T) => string;
  onChange: (next: T[]) => void;
}) {
  const t = useT();
  const names = new Map(choices.map(choice => [identify(choice.ref), choice.name]));
  const active = new Set(selected.map(identify));
  const rows = [...selected, ...choices.map(choice => choice.ref).filter(item => !active.has(identify(item)))];
  return (
    <div className="divide-y divide-border/60 rounded-xl border border-border/70">
      {rows.map((item, index) => {
        const id = identify(item);
        const name = names.get(id) ?? id + " · " + t("plugin.unavailable");
        const checked = index < selected.length;
        return (
          <div className="flex min-h-11 items-center justify-between gap-3 px-3 py-2" key={id}>
            <Checkbox label={<span className="min-w-0 break-words">{name}</span>} checked={checked} onChange={() =>
              onChange(checked ? selected.filter(other => identify(other) !== id) : [...selected, item])} />
            {checked && <Arrows index={index} count={selected.length} name={name}
              onMove={delta => onChange(moved(selected, index, delta))} />}
          </div>
        );
      })}
    </div>
  );
}

export function PluginRoutes({ state, manifest, defaults, onClose, onSaved }: {
  state: SourceStateVo;
  manifest: PluginManifest;
  defaults: LineRef[];
  onClose: () => void;
  onSaved: () => void;
}) {
  const t = useT();
  const { platform } = manifest;
  const id = useId();
  const tabId = (value: typeof routeSections[number]) => `${id}-${value}`;
  const panelId = `${id}-panel`;
  const [draft, setDraft] = useState<PlatformRoutes>(state.routes[platform] ?? {});
  // Editing an HTTP route temporarily unmounts the sync controls, but keeps this draft.
  const [baseline, setBaseline] = useState<CloudBaseline | null>(null);
  const [section, setSection] = useState<"own" | "fallback" | "data">("own");
  const [quality, setQuality] = useState("");
  const [purpose, setPurpose] = useState("");
  const [editor, setEditor] = useState<{ line?: HttpLine } | null>(null);
  const [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState<{ purpose: string; quality: string; lines: string[] } | null>(null);
  const [error, setError] = useState("");
  const order = orderedLines(manifest, draft, purpose, quality);
  const onDevice = (line: LineDescriptor) => !line.systems || line.systems.includes(state.platform);
  const lines = order.filter(onDevice);
  const qualities = Array.from(new Set(["128", "320", "flac", "flac24bit", ...lines.flatMap(line => line.qualities)]));
  const scopedOrder = purpose && quality ? draft.byPurpose?.[`${purpose}:${quality}`]
    : quality ? draft.byQuality?.[quality] : purpose ? draft.byPurpose?.[purpose] : draft.order;
  const fallback = draft.fallback ?? defaults;
  const other = borrowable(state, platform);
  const own = orderedLines(manifest, draft, "", "").filter(onDevice).map(line => ({
    ref: { platform, lineId: line.id }, name: manifest.name + " · " + line.name, line, manifest,
  }));
  const custom = [...own, ...other.filter(item => fallback.some(ref => lineKey(ref) === lineKey(item.ref)))];
  const patch = (value: Partial<PlatformRoutes>) => setDraft(prev => ({ ...prev, ...value }));
  const validate = async (route: PlatformRoutes) => {
    const result = await engineInvoke("validatePluginRoute", { route, manifest });
    if (!result?.ok) throw new Error(t("plugin.verify"));
  };
  const previewOrder = async () => {
    setError("");
    setBusy(true);
    const query = { platform, purpose: purpose || "play", quality: quality || "320" };
    try {
      const response = await engineInvoke("routePreview", query);
      if (!Array.isArray(response?.lines)) throw new Error(t("plugin.verify"));
      const items = (response.lines as (LineRef & { quality: string })[]).map(ref => {
        const meta = state.plugins.find(slot => slot.manifest.platform === ref.platform)?.manifest;
        const line = (meta && withExternalLines(state, meta).lines.find(item => item.id === ref.lineId))
          ?? state.routes[ref.platform]?.customLines?.find(item => item.id === ref.lineId);
        return [meta?.name ?? ref.platform, line?.name ?? ref.lineId, line?.requiresLogin ? routeQualityName(meta, ref.quality) : ref.quality].join(" · ");
      });
      setPreview({ ...query, lines: items });
    } catch (reason) { setError(stripErrorUrls(String(reason))); }
    finally { setBusy(false); }
  };
  const save = async () => {
    setBusy(true);
    setError("");
    try {
      await validate(draft);
      await saveRoutes(replaceRoutes(state, platform, draft), state.revision);
      onSaved();
    } catch (reason) { setError(stripErrorUrls(String(reason))); }
    finally { setBusy(false); }
  };

  return (
    <Modal open title={editor ? t(editor.line ? "plugin.lineEdit" : "plugin.newLine") : manifest.name}
      description={editor ? manifest.name : undefined}
      icon={editor ? undefined : <AudioLines className="size-5" aria-hidden="true" />}
      headerLeft={editor ? <IconButton label={t("common.cancel")} disabled={busy} onClick={() => setEditor(null)}>
        <ArrowLeft />
      </IconButton> : undefined}
      size="lg" onClose={editor ? () => setEditor(null) : onClose} dismissible={!busy} closeOnBackdrop={false}
      bodyClassName="px-4 py-4 sm:px-6"
      bodyHeader={editor ? undefined : <div className="shrink-0 border-b border-border/60 px-4 py-2.5 sm:px-6">
        <Tabs value={section} tabs={routeSections.map(value => ({ value, label: t(`plugin.${value}`) }))}
          onChange={setSection} label={manifest.name} tabId={tabId} panelId={() => panelId} disabled={busy} />
      </div>}
      footer={editor ? <>
        <Button variant="ghost" disabled={busy} onClick={() => setEditor(null)}>{t("plugin.cancel")}</Button>
        <Button variant="primary" disabled={busy} loading={busy} type="submit" form={`${id}-http`}>{t("plugin.save")}</Button>
      </> : <>
        <Button variant="ghost" className="mr-auto" title={t("plugin.resetHint")} disabled={busy}
          onClick={() => setDraft({ customLines: draft.customLines, noBorrow: draft.customLines?.map(row => row.id) })}>{t("plugin.reset")}</Button>
        <Button variant="ghost" disabled={busy} onClick={onClose}>{t("plugin.cancel")}</Button>
        <Button variant="primary" disabled={busy} loading={busy} onClick={() => void save()}>{t("plugin.save")}</Button>
      </>}>
      {editor ? <HttpRouteForm formId={`${id}-http`} line={editor.line} choices={qualities} busy={busy} onBusy={setBusy}
        onApply={async line => {
          const rows = draft.customLines ?? [];
          const customLines = editor.line ? rows.map(row => row.id === line.id ? line : row) : [...rows, line];
          const noBorrow = editor.line ? draft.noBorrow : [...new Set([...(draft.noBorrow ?? []), line.id])];
          await validate({ ...draft, customLines, noBorrow });
          patch({ customLines, noBorrow });
          setEditor(null);
        }} /> : <div id={panelId} role="tabpanel" aria-labelledby={tabId(section)}>
        <fieldset disabled={busy} className="min-w-0 space-y-4 text-xs">
        {section === "own" && <>
          <div className="rounded-xl border border-border/60 bg-muted/35 p-3">
            <div className="grid grid-cols-2 items-end gap-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto]">
              <label className="grid min-w-0 gap-1.5 font-medium">
                {t("plugin.purpose")}
                <Select aria-label={t("plugin.allPurposes")} disabled={busy} value={purpose} onChange={e => setPurpose(e.target.value)}>
                  <option value="">{t("plugin.allPurposes")}</option>
                  {(["play", "preload", "download"] as const).map(key => <option key={key} value={key}>{t(`plugin.${key}`)}</option>)}
                </Select>
              </label>
              <label className="grid min-w-0 gap-1.5 font-medium">
                {t("plugin.qualityScope")}
                <Select aria-label={t("plugin.allQualities")} disabled={busy} value={quality} onChange={e => setQuality(e.target.value)}>
                  <option value="">{t("plugin.allQualities")}</option>
                  {qualities.map(key => <option key={key} value={key}>{routeQualityName(manifest, key)}</option>)}
                </Select>
              </label>
              <Button variant="outline" className="col-span-2 justify-self-start sm:col-span-1" disabled={!scopedOrder}
                onClick={() => setDraft(setOrder(draft, purpose, quality))}>{t("plugin.inherit")}</Button>
            </div>
            <p className="mt-2 leading-relaxed text-muted-foreground">{t("plugin.priority")}</p>
          </div>
          <div className="grid gap-2">
            {lines.map((line, index) => {
              const customLine = draft.customLines?.find(item => item.id === line.id);
              const enabled = !draft.disabled?.includes(line.id);
              const available = line.qualities.map(key => line.requiresLogin ? routeQualityName(manifest, key) : key);
              return (
                <div key={line.id} className={cn("rounded-xl border border-border/75 bg-card px-3 py-2.5",
                  !enabled && "bg-muted/35")}>
                  <div className="flex items-start justify-between gap-2.5">
                    <div className="min-w-0 space-y-1">
                      <Checkbox label={<span className="min-w-0 break-words font-semibold">{line.name}</span>} checked={enabled}
                        onChange={() => patch({ disabled: toggle(draft.disabled, line.id) })} />
                      {line.requiresLogin && <p className="pl-5 text-muted-foreground">{t("plugin.login")}</p>}
                    </div>
                    <Arrows name={line.name} index={index} count={lines.length} onMove={delta => {
                      const ids = moveVisibleLine(order, lines, index, delta);
                      setDraft(setOrder(draft, purpose, quality, ids));
                    }} />
                  </div>
                  <p className="mt-1.5 break-words pl-5 leading-relaxed text-muted-foreground">{[...new Set(available)].join(" · ")}</p>
                  {(customLine || (line.borrow !== false && platform !== "bili") || line.download !== false) &&
                    <div className="mt-2 flex flex-wrap items-center justify-between gap-x-3 gap-y-1 border-t border-border/60 pt-2 pl-5">
                      <div className="flex flex-wrap gap-x-4 gap-y-1">
                        {line.borrow !== false && platform !== "bili" &&
                          <Checkbox label={t("plugin.borrow")} checked={!draft.noBorrow?.includes(line.id)}
                            onChange={() => patch({ noBorrow: toggle(draft.noBorrow, line.id) })} />}
                        {line.download !== false && <Checkbox label={t("plugin.download")} checked={!draft.noDownload?.includes(line.id)}
                          onChange={() => patch({ noDownload: toggle(draft.noDownload, line.id) })} />}
                      </div>
                      {customLine && <div className="flex gap-2">
                        <Button variant="link" onClick={() => setEditor({ line: customLine })}>{t("plugin.edit")}</Button>
                        <Button variant="link" className="text-destructive" onClick={() => setDraft(removeLine(draft, platform, customLine))}>{t("plugin.remove")}</Button>
                      </div>}
                    </div>}
                </div>
              );
            })}
          </div>
          {!lines.length && <p>{t("plugin.emptyLines")}</p>}
          <div className="flex flex-wrap gap-2">
            <Button icon={<Plus className="h-4 w-4" />} onClick={() => setEditor({})}>{t("plugin.newLine")}</Button>
            <Button variant="ghost" onClick={() => void previewOrder()}>{t("plugin.previewOrder")}</Button>
          </div>
          {preview && preview.purpose === (purpose || "play") && preview.quality === (quality || "320") && (
            <div role="status" className="space-y-2 rounded-xl border border-border/65 bg-muted/35 p-3">
              <p className="font-medium">{t("plugin.activeOrder", {
                purpose: t(`plugin.${preview.purpose as "play" | "preload" | "download"}`), quality: routeQualityName(manifest, preview.quality),
              })}</p>
              {preview.lines.length ? <ol className="list-inside list-decimal">
                {preview.lines.map((line, index) => <li key={index}>{line}</li>)}
              </ol> : <p>{t("plugin.noOrder")}</p>}
            </div>
          )}
        </>}
        {section === "fallback" && <>
          <label className="grid items-center gap-2 rounded-xl border border-border/60 bg-muted/35 p-3 font-medium sm:grid-cols-[1fr_minmax(0,15rem)]">{t("plugin.strategy")}
            <Select disabled={busy} value={draft.strategy ?? "original"}
              onChange={e => patch({ strategy: e.target.value as PlatformRoutes["strategy"] })}>
              <option value="original">{t("plugin.original")}</option>
              <option value="quality">{t("plugin.qualityFirst")}</option>
              <option value="strict">{t("plugin.strict")}</option>
              <option value="custom">{t("plugin.custom")}</option>
            </Select>
          </label>
          {platform === "bili" ? <p>{t("plugin.isolated")}</p> : <>
            <Checkbox label={t("plugin.allowMatch")} checked={draft.allowMatch !== false}
              onChange={() => patch({ allowMatch: draft.allowMatch === false })} />
            <h3 className="font-semibold">{t("plugin.available")}</h3>
            <p className="text-muted-foreground">{t("plugin.crossHint")}</p>
            {!other.length && <p>{t("plugin.emptyCross")}</p>}
            <PriorityList choices={other} identify={lineKey} selected={fallback} onChange={next => patch({
              fallback: next,
              customOrder: draft.customOrder?.filter(row => row.platform === platform || next.some(ref => lineKey(row) === lineKey(ref))),
            })} />
          </>}
          {draft.strategy === "custom" && <>
            <h3 className="font-semibold">{t("plugin.custom")}</h3>
            <p className="text-muted-foreground">{t("plugin.customHint")}</p>
            <PriorityList identify={customLineKey}
              choices={custom.flatMap(({ ref, name, line, manifest: meta }) => [
                { ref, name: name + " · " + t("plugin.allQualities") },
                ...Array.from(new Set(line.qualities), quality => ({
                  ref: { ...ref, quality },
                  name: name + " · " + (line.requiresLogin ? routeQualityName(meta, quality) : quality),
                })),
              ])}
              selected={draft.customOrder ?? [...own.map(item => item.ref), ...fallback]}
              onChange={next => patch({ customOrder: next })} />
          </>}
        </>}
        {section === "data" && <>
          <div className="grid grid-cols-2 gap-3 rounded-xl border border-border/60 bg-muted/35 p-3 sm:grid-cols-3">
            {capabilities.filter(key => supportsData(manifest, key)).map(key => (
              <Checkbox key={key} label={t(`plugin.${key}`)} checked={!draft.disabledData?.includes(key)}
                onChange={() => patch({ disabledData: toggle(draft.disabledData, key) })} />
            ))}
          </div>
          <Checkbox label={t("plugin.aggregate")} checked={!draft.hideAggregate}
            onChange={() => patch({ hideAggregate: !draft.hideAggregate })} />
          {(["lyric", "cover"] as const).map(kind => {
            const choices = state.plugins.filter(({ enabled, locked, manifest: meta }) => {
              const local = meta.platform === platform;
              const routes = local ? draft : state.routes[meta.platform] ?? {};
              if (!enabled || locked || !supportsData(meta, kind) || routes.disabledData?.includes(kind)) return false;
              return local || (meta.platform !== "bili" && platform !== "bili" && canMatch(meta, routes));
            }).map(({ manifest: meta }) => ({ ref: meta.platform, name: meta.name }));
            const useWyy = platform !== "bili" && platform !== "wyy" && (platform === "kg" || kind === "cover");
            const selected = draft.dataOrder?.[kind] ?? [platform, ...(useWyy ? ["wyy"] : [])];
            return (
              <div key={kind}>
                <h3 className="mb-2 font-semibold">{t("plugin.priorityData", { name: t(`plugin.${kind}`) })}</h3>
                <PriorityList choices={choices} selected={selected} identify={value => value}
                  onChange={next => patch({ dataOrder: { ...draft.dataOrder, [kind]: next } })} />
              </div>
            );
          })}
        </>}
        {manifest.format === "script" && OFFICIAL_PLATFORMS.some(id => id === platform) &&
          <PluginRouteSync platform={platform} name={manifest.name} revision={state.revision}
            baseline={baseline} onBaseline={setBaseline}
            draft={draft} onRead={setDraft} busy={busy} onBusy={setBusy} />}
        {error && <p role="alert" className="text-destructive">{error}</p>}
        </fieldset>
      </div>}
    </Modal>
  );
}
