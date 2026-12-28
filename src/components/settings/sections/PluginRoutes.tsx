import { useState } from "react";
import { ArrowDown, ArrowUp, Plus } from "lucide-react";
import { Button, Checkbox, IconButton, Modal, Select } from "@/components/ui";
import { useT } from "@/lib/i18n";
import { stripErrorUrls } from "@/lib/utils";
import { engineInvoke } from "@/source-engine/client";
import {
  borrowable, canMatch, lineKey, moved, moveVisibleLine, orderedLines, removeLine, replaceRoutes, routeQualityName, setOrder, supportsData, withExternalLines,
} from "@/source-scripts/plugin-routes";
import {
  OFFICIAL_PLATFORMS, saveRoutes, type DataCapability, type HttpLine, type LineDescriptor, type LineRef, type PlatformRoutes,
  type PluginManifest, type SourceStateVo,
} from "@/source-scripts/source-update";
import { HttpRouteForm } from "./HttpRouteForm";
import { PluginRouteSync } from "./PluginRouteSync";

const capabilities: DataCapability[] = ["search", "artist", "album", "latest", "hotWords", "playlists", "charts", "lyric", "cover", "account"];

function toggle<T>(list: T[] = [], item: T): T[] {
  return list.includes(item) ? list.filter(value => value !== item) : [...list, item];
}

function Arrows({ index, count, name, onMove }: { index: number; count: number; name: string; onMove: (delta: number) => void }) {
  const t = useT();
  return (
    <div className="flex shrink-0 items-center gap-0.5">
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
    <div className="divide-y divide-border/50">
      {rows.map((item, index) => {
        const id = identify(item);
        const name = names.get(id) ?? id + " · " + t("plugin.unavailable");
        const checked = index < selected.length;
        return (
          <div className="flex min-h-9 items-center justify-between gap-3 py-1" key={id}>
            <Checkbox label={name} checked={checked} onChange={() =>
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
  const [draft, setDraft] = useState<PlatformRoutes>(state.routes[platform] ?? {});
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
  const fallback = draft.fallback ?? defaults;
  const other = borrowable(state, platform);
  const own = orderedLines(manifest, draft, "", "").filter(onDevice).map(line => ({
    ref: { platform, lineId: line.id }, name: manifest.name + " · " + line.name,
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
    <Modal open title={manifest.name} size="lg" onClose={onClose} dismissible={!busy}
      footer={!editor && <>
        <Button variant="ghost" className="mr-auto" title={t("plugin.resetHint")} disabled={busy}
          onClick={() => setDraft({ customLines: draft.customLines, noBorrow: draft.customLines?.map(row => row.id) })}>{t("plugin.reset")}</Button>
        <Button variant="ghost" disabled={busy} onClick={onClose}>{t("plugin.cancel")}</Button>
        <Button variant="primary" disabled={busy} onClick={() => void save()}>{t("plugin.save")}</Button>
      </>}>
      {editor ? <HttpRouteForm line={editor.line} choices={qualities} onCancel={() => setEditor(null)}
        onApply={async line => {
          const rows = draft.customLines ?? [];
          const customLines = editor.line ? rows.map(row => row.id === line.id ? line : row) : [...rows, line];
          const noBorrow = editor.line ? draft.noBorrow : [...new Set([...(draft.noBorrow ?? []), line.id])];
          await validate({ ...draft, customLines, noBorrow });
          patch({ customLines, noBorrow });
          setEditor(null);
        }} /> : <fieldset disabled={busy} className="min-w-0 space-y-4 text-xs">
        <div className="flex flex-wrap gap-1">
          {(["own", "fallback", "data"] as const).map(tab =>
            <Button variant="choice" selected={section === tab} key={tab} onClick={() => setSection(tab)}>
              {t(`plugin.${tab}`)}
            </Button>)}
        </div>
        {section === "own" && <>
          <div className="flex flex-wrap gap-2">
            <Select className="w-36" aria-label={t("plugin.allPurposes")} value={purpose} onChange={e => setPurpose(e.target.value)}>
              <option value="">{t("plugin.allPurposes")}</option>
              {(["play", "preload", "download"] as const).map(key => <option key={key} value={key}>{t(`plugin.${key}`)}</option>)}
            </Select>
            <Select className="w-36" aria-label={t("plugin.allQualities")} value={quality} onChange={e => setQuality(e.target.value)}>
              <option value="">{t("plugin.allQualities")}</option>
              {qualities.map(key => <option key={key} value={key}>{routeQualityName(manifest, key)}</option>)}
            </Select>
            <Button variant="ghost" onClick={() => setDraft(setOrder(draft, purpose, quality))}>{t("plugin.inherit")}</Button>
          </div>
          <p className="text-muted-foreground">{t("plugin.priority")}</p>
          <div className="divide-y divide-border/60">
            {lines.map((line, index) => {
              const customLine = draft.customLines?.find(item => item.id === line.id);
              return (
                <div key={line.id} className="flex items-center gap-3 py-3">
                  <div className="min-w-0 flex-1 space-y-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <Checkbox label={line.name} checked={!draft.disabled?.includes(line.id)}
                        onChange={() => patch({ disabled: toggle(draft.disabled, line.id) })} />
                      {line.requiresLogin && <span className="text-muted-foreground">{t("plugin.login")}</span>}
                      {customLine && <>
                        <Button variant="link" onClick={() => setEditor({ line: customLine })}>{t("plugin.edit")}</Button>
                        <Button variant="link" onClick={() => setDraft(removeLine(draft, platform, customLine))}>{t("plugin.remove")}</Button>
                      </>}
                    </div>
                    <div className="flex flex-wrap items-center gap-3 text-muted-foreground">
                      <span className="break-all">{line.qualities.map(id => line.requiresLogin ? routeQualityName(manifest, id) : id).join(" · ")}</span>
                      {line.borrow !== false && platform !== "bili" &&
                        <Checkbox label={t("plugin.borrow")} checked={!draft.noBorrow?.includes(line.id)}
                          onChange={() => patch({ noBorrow: toggle(draft.noBorrow, line.id) })} />}
                      {line.download !== false && <Checkbox label={t("plugin.download")} checked={!draft.noDownload?.includes(line.id)}
                        onChange={() => patch({ noDownload: toggle(draft.noDownload, line.id) })} />}
                    </div>
                  </div>
                  <Arrows name={line.name} index={index} count={lines.length} onMove={delta => {
                    const ids = moveVisibleLine(order, lines, index, delta);
                    setDraft(setOrder(draft, purpose, quality, ids));
                  }} />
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
            <div role="status">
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
          <label className="flex items-center justify-between gap-2">{t("plugin.strategy")}
            <Select className="w-48" value={draft.strategy ?? "original"}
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
            <div className="font-medium">{t("plugin.available")}</div>
            <p className="text-muted-foreground">{t("plugin.crossHint")}</p>
            {!other.length && <p>{t("plugin.emptyCross")}</p>}
            <PriorityList choices={other} identify={lineKey} selected={fallback} onChange={next => patch({
              fallback: next,
              customOrder: draft.customOrder?.filter(row => row.platform === platform || next.some(ref => lineKey(row) === lineKey(ref))),
            })} />
          </>}
          {draft.strategy === "custom" && <>
            <div className="font-medium">{t("plugin.custom")}</div>
            <p className="text-muted-foreground">{t("plugin.customHint")}</p>
            <PriorityList choices={custom} identify={lineKey}
              selected={draft.customOrder ?? [...own.map(item => item.ref), ...fallback]}
              onChange={next => patch({ customOrder: next })} />
          </>}
        </>}
        {section === "data" && <>
          <div className="flex flex-wrap gap-4">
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
                <div className="mb-2 font-medium">{t("plugin.priorityData", { name: t(`plugin.${kind}`) })}</div>
                <PriorityList choices={choices} selected={selected} identify={value => value}
                  onChange={next => patch({ dataOrder: { ...draft.dataOrder, [kind]: next } })} />
              </div>
            );
          })}
        </>}
        {manifest.format === "script" && OFFICIAL_PLATFORMS.some(id => id === platform) &&
          <PluginRouteSync platform={platform} name={manifest.name} revision={state.revision}
            draft={draft} onRead={setDraft} busy={busy} onBusy={setBusy} />}
        {error && <p role="alert" className="text-destructive">{error}</p>}
      </fieldset>}
    </Modal>
  );
}
