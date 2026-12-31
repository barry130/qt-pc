import { useState } from "react";
import {
  Activity, ArrowDownUp, AudioLines, CalendarDays, Cpu, Gpu, ListOrdered, MemoryStick,
  MousePointer2, Music2, PanelTop, RotateCcw, Type,
} from "lucide-react";
import { Button, FormRow, Segmented, Select, Switch } from "@/components/ui";
import { useIslandEnabled } from "@/hooks/useIslandEnabled";
import { useIslandOptions } from "@/hooks/useIslandOptions";
import { SettingsGroup } from "../SettingsSurface";
import { useT } from "@/lib/i18n";
import { errMsg } from "@/lib/utils";
import {
  islandDefaults, setIslandEnabled, type IslandOptions, type MonitorOptions,
} from "@/services/island";

type RangeKey = "width" | "expandedWidth" | "x" | "y" | "opacity" | "fontSize";
type ToggleKey = "matchCompact" | "scrollLyrics" | "showCover" | "showWaveform" | "showTranslation" | "clickThrough" | "hoverExpand" | "idleClock" | "calendarOnIdle" | "sundayFirst";

const ranges: Record<RangeKey, { min: number; max: number; unit: string }> = {
  width: { min: 260, max: 900, unit: " px" },
  expandedWidth: { min: 260, max: 900, unit: " px" },
  x: { min: 0, max: 100, unit: "%" },
  y: { min: 0, max: 100, unit: "%" },
  opacity: { min: 20, max: 100, unit: "%" },
  fontSize: { min: 12, max: 20, unit: " px" },
};

function Preview({ options, expanded }: { options: IslandOptions; expanded: boolean }) {
  const match = !expanded || options.matchCompact;
  const width = match ? options.width : options.expandedWidth;
  const lines = match ? options.lines : options.expandedLines;
  const notch = options.shape === "notch";
  const y = notch ? 0 : options.y;
  return (
    <div aria-hidden="true" className="relative h-36 overflow-hidden rounded-2xl border border-border/60 bg-gradient-to-br from-primary/15 via-muted/70 to-primary/5">
      <div className="absolute inset-x-[9%] bottom-0 top-[24%] rounded-t-xl border border-border/60 bg-card/85 shadow-sm">
        <div className="flex items-center gap-1.5 border-b border-border/60 px-3 py-2">
          {[0, 1, 2].map(i => <span key={i} className="size-1.5 rounded-full bg-muted-foreground/35" />)}
        </div>
        <div className="space-y-2 px-4 py-3">
          <div className="h-1.5 w-1/3 rounded-full bg-muted-foreground/20" />
          <div className="h-1.5 w-3/5 rounded-full bg-muted-foreground/10" />
        </div>
      </div>
      <div className="absolute flex min-w-24 flex-col gap-2 bg-[#111221] px-3 py-2 text-white shadow-lg ring-1 ring-white/5"
        style={{
          width: width / 10 + "%",
          left: options.x + "%", top: y + "%",
          transform: "translate(-" + options.x + "%, -" + y + "%)",
          borderRadius: notch ? "0 0 11px 11px" : expanded ? "12px" : "999px",
          opacity: options.clickThrough && !expanded ? options.opacity / 100 : 1,
        }}>
        <div className="flex items-center gap-2">
          {options.showCover && <span className={`grid size-6 shrink-0 place-items-center bg-indigo-400/25 text-indigo-100 ${expanded ? "rounded-[7px]" : "rounded-full"}`}><Music2 size={12} /></span>}
          {expanded ? <div className="h-1 w-1/3 rounded-full bg-white/80" /> : <PreviewLines count={lines} size={options.fontSize} />}
          {!expanded && options.monitor.enabled && options.monitor.compact !== "off"
            ? <Activity size={15} className="shrink-0 text-emerald-200" />
            : options.showWaveform && <AudioLines size={15} className="ml-auto shrink-0 text-indigo-200" />}
        </div>
        {expanded && <>
          <PreviewLines count={lines} size={options.fontSize} centered />
          <div className="mx-auto h-0.5 w-full rounded-full bg-gradient-to-r from-indigo-300 via-sky-200 to-white/25" />
        </>}
      </div>
    </div>
  );
}

function PreviewLines({ count, size, centered }: { count: number; size: number; centered?: boolean }) {
  return (
    <div className={centered ? "flex flex-col items-center gap-1" : "flex min-w-0 flex-1 flex-col gap-1"}>
      {Array.from({ length: count }, (_, i) => (
        <span key={i} className={i === (count === 3 ? 1 : 0) ? "w-4/5 rounded-full bg-white/90" : "w-3/5 rounded-full bg-indigo-100/35"}
          style={{ height: (size - 8) / 2 }} />
      ))}
    </div>
  );
}

const monitorItems = [
  ["cpu", "island.monitorCpu", Cpu],
  ["memory", "island.monitorMemory", MemoryStick],
  ["gpu", "island.monitorGpu", Gpu],
  ["network", "island.monitorNetwork", ArrowDownUp],
  ["app", "island.monitorApp", Music2],
  ["top", "island.monitorTop", ListOrdered],
] as const;

function MonitorPreferences({ value, onChange }: {
  value: MonitorOptions;
  onChange: (next: MonitorOptions) => void;
}) {
  const tr = useT();
  const selected = monitorItems.filter(([key]) => value[key]);
  const compactItems = selected.filter(([key]) => key !== "app" && key !== "top");

  function change(patch: Partial<MonitorOptions>) {
    const next = { ...value, ...patch };
    if (next.compact !== "off" && !next[next.compact]) next.compact = "off";
    onChange(next);
  }

  return (
    <SettingsGroup title={tr("island.monitor")} icon={Activity}>
      <FormRow title={tr("island.monitorEnable")} description={value.enabled ? tr("island.monitorWidth") : undefined}>
        <Switch checked={value.enabled} label={tr("island.monitorEnable")}
          onToggle={() => change({ enabled: !value.enabled })} />
      </FormRow>
      {value.enabled && <>
        <div className="py-3" role="group" aria-label={tr("island.monitorMetrics")}>
          <div className="mb-2 text-sm">{tr("island.monitorMetrics")}</div>
          <div className="grid grid-cols-1 gap-2 @min-[20rem]/settings:grid-cols-2 @min-[31rem]/settings:grid-cols-3">
            {monitorItems.map(([key, label, Icon]) => (
              <label key={key} className="flex cursor-pointer items-center gap-2 rounded-lg border border-border/70 px-3 py-2.5 text-sm hover:bg-muted/60 has-checked:border-primary/35 has-checked:bg-primary/5 has-disabled:cursor-default">
                <Icon aria-hidden size={15} className={value[key] ? "text-primary" : "text-muted-foreground"} />
                {tr(label)}
                <input type="checkbox" className="ml-auto size-4 shrink-0 accent-primary"
                  checked={value[key]} disabled={value[key] && selected.length === 1}
                  onChange={() => change({ [key]: !value[key] })} />
              </label>
            ))}
          </div>
        </div>
        {value.top && <FormRow title={tr("island.monitorRank")}>
          <Segmented<MonitorOptions["count"]> value={value.count} label={tr("island.monitorRank")}
            options={[{ value: 3, label: "Top 3" }, { value: 5, label: "Top 5" }]}
            onChange={count => change({ count })} />
        </FormRow>}
        <FormRow title={tr("island.monitorInterval")}>
          <Segmented<MonitorOptions["interval"]> value={value.interval} label={tr("island.monitorInterval")}
            options={([2, 5, 10] as const).map(seconds => ({
              value: seconds, label: seconds + " " + tr("island.monitorUnit"),
            }))}
            onChange={interval => change({ interval })} />
        </FormRow>
        <FormRow title={tr("island.monitorCompact")} controlClassName="w-36"
          description={value.compact === "off" ? undefined : tr("island.monitorCompactHint")}>
          <Select aria-label={tr("island.monitorCompact")} value={value.compact}
            disabled={!compactItems.length}
            onChange={event => change({ compact: event.target.value as MonitorOptions["compact"] })}>
            <option value="off">{tr("island.monitorOff")}</option>
            {compactItems.map(([key, label]) => <option key={key} value={key}>{tr(label)}</option>)}
          </Select>
        </FormRow>
        <FormRow title={tr("island.monitorOpen")}>
          <Switch label={tr("island.monitorOpen")} checked={value.openFirst}
            onToggle={() => change({ openFirst: !value.openFirst })} />
        </FormRow>
      </>}
    </SettingsGroup>
  );
}

export function IslandPreferences() {
  const tr = useT();
  const { enabled, setEnabled } = useIslandEnabled();
  const { draft, change, error, retry, flush } = useIslandOptions();
  const [toggleError, setToggleError] = useState("");
  const [toggling, setToggling] = useState(false);
  const [preview, setPreview] = useState<"compact" | "expanded">("compact");

  async function changeEnabled() {
    if (enabled === null || toggling) return;
    setToggling(true);
    setToggleError("");
    try {
      setEnabled(await setIslandEnabled(!enabled));
    } catch (reason) {
      setToggleError(errMsg(reason));
    } finally {
      setToggling(false);
    }
  }

  function update<K extends keyof IslandOptions>(key: K, value: IslandOptions[K], sliding = false) {
    if (key === "width" || key === "lines") setPreview("compact");
    if (key === "expandedWidth" || key === "expandedLines" || key === "matchCompact") setPreview("expanded");
    if (draft) change({ ...draft, [key]: value }, sliding);
  }

  function range(key: RangeKey, disabled = false) {
    if (!draft) return null;
    const label = tr(`island.${key}`);
    const { min, max, unit } = ranges[key];
    const number = key === "expandedWidth" && draft.matchCompact ? draft.width : draft[key];
    const value = number + unit;
    return (
      <FormRow title={label} controlClassName="w-52">
        <label className="flex min-w-0 items-center gap-3 text-xs tabular-nums text-muted-foreground">
          <input type="range" className="min-w-0 flex-1 accent-primary disabled:opacity-40" aria-label={label}
            min={min} max={max} value={number} aria-valuetext={value} disabled={disabled}
            onChange={event => update(key, event.target.valueAsNumber, true)}
            onBlur={flush} onPointerUp={flush} onKeyUp={flush} />
          <span className="w-12 shrink-0 text-right">{value}</span>
        </label>
      </FormRow>
    );
  }

  function toggle(key: ToggleKey, description?: string, disabled = false) {
    if (!draft) return null;
    const label = tr(`island.${key}`);
    return (
      <FormRow title={label} description={description}>
        <Switch checked={draft[key]} label={label} disabled={disabled} onToggle={() => update(key, !draft[key])} />
      </FormRow>
    );
  }

  return (
    <div className="max-w-4xl space-y-4">
      <SettingsGroup>
        <FormRow title={tr("island.enable")} description={tr("island.enableDesc")}>
          <Switch checked={enabled === true} label={tr("island.enable")} disabled={enabled === null || toggling}
            onToggle={() => void changeEnabled()} />
        </FormRow>
        {toggleError && <p role="alert" className="pb-3 text-sm text-destructive">{toggleError}</p>}
      </SettingsGroup>
      {draft && (
        <>
          <SettingsGroup title={tr("island.layout")} icon={PanelTop} action={
            <Segmented value={preview} label={tr("island.preview")}
              options={[{ value: "compact", label: tr("island.previewCompact") }, { value: "expanded", label: tr("island.previewExpanded") }]}
              onChange={setPreview} />
          }>
            <div className="py-3"><Preview options={draft} expanded={preview === "expanded"} /></div>
            <FormRow title={tr("island.shape")}>
              <Segmented value={draft.shape} label={tr("island.shape")}
                options={[{ value: "capsule", label: tr("island.capsule") }, { value: "notch", label: tr("island.notch") }]}
                onChange={value => update("shape", value)} />
            </FormRow>
            {toggle("matchCompact")}
            {range("width")}
            {range("expandedWidth", draft.matchCompact)}
            {range("x")}
            {range("y", draft.shape === "notch")}
            {toggle("showCover")}
            {toggle("showWaveform")}
          </SettingsGroup>
          <SettingsGroup title={tr("island.lyrics")} icon={Type}>
            {(["lines", "expandedLines"] as const).map(key => (
              <FormRow key={key} title={tr(`island.${key}`)}>
                <Segmented<IslandOptions["lines"]> label={tr(`island.${key}`)}
                  disabled={key === "expandedLines" && draft.matchCompact}
                  value={draft.matchCompact ? draft.lines : draft[key]}
                  options={[{ value: 1, label: "1" }, { value: 2, label: "2" }, { value: 3, label: "3" }]}
                  onChange={value => update(key, value)} />
              </FormRow>
            ))}
            {range("fontSize")}
            {toggle("showTranslation")}
            {toggle("scrollLyrics", tr("island.scrollLyricsHint"))}
          </SettingsGroup>
          <SettingsGroup title={tr("island.interaction")} icon={MousePointer2}>
            {toggle("clickThrough", tr("island.passHelp"))}
            {range("opacity", !draft.clickThrough)}
            {toggle("hoverExpand", draft.clickThrough ? tr("island.hoverDisabled") : undefined, draft.clickThrough)}
          </SettingsGroup>
          <MonitorPreferences value={draft.monitor} onChange={monitor => update("monitor", monitor)} />
          <SettingsGroup title={tr("island.widgets")} icon={CalendarDays}>
            {toggle("idleClock")}
            {toggle("calendarOnIdle", undefined, draft.monitor.enabled && draft.monitor.openFirst)}
            {toggle("sundayFirst")}
            <FormRow title={tr("island.hour12")}>
              <Segmented value={draft.hour12 ? "12" : "24"} label={tr("island.hour12")}
                options={[{ value: "24", label: tr("island.clock24") }, { value: "12", label: tr("island.clock12") }]}
                onChange={value => update("hour12", value === "12")} />
            </FormRow>
          </SettingsGroup>
        </>
      )}
      {!draft && !error && <p role="status" className="text-sm text-muted-foreground">{tr("island.loadingPreferences")}</p>}
      {error && (
        <div className="sticky bottom-2 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-destructive/30 bg-card px-4 py-2 shadow-sm">
          <p role="alert" className="text-sm text-destructive">{error}</p>
          <Button variant="outline" onClick={retry}>{tr("common.retry")}</Button>
        </div>
      )}
      {draft && (
        <Button variant="outline" icon={<RotateCcw size={14} />} onClick={() => change(islandDefaults)}>
          {tr("common.restoreDefault")}
        </Button>
      )}
    </div>
  );
}
