import { useEffect, useState, type ReactNode } from "react";
import { AudioLines, CalendarDays, MousePointer2, Music2, PanelTop, Type } from "lucide-react";
import { Button, FormRow, Segmented, Switch } from "@/components/ui";
import { useIslandEnabled } from "@/hooks/useIslandEnabled";
import { useT } from "@/lib/i18n";
import { errMsg } from "@/lib/utils";
import { getIslandOptions, islandDefaults, setIslandEnabled, setIslandOptions, type IslandOptions } from "@/services/island";

type RangeKey = "width" | "x" | "y" | "opacity" | "fontSize";
type ToggleKey = "showCover" | "showWaveform" | "showTranslation" | "clickThrough" | "hoverExpand" | "idleClock" | "calendarOnIdle" | "sundayFirst";

const ranges: Record<RangeKey, { min: number; max: number; unit: string }> = {
  width: { min: 260, max: 900, unit: " px" },
  x: { min: 0, max: 100, unit: "%" },
  y: { min: 0, max: 100, unit: "%" },
  opacity: { min: 20, max: 100, unit: "%" },
  fontSize: { min: 12, max: 20, unit: " px" },
};

function Preview({ options }: { options: IslandOptions }) {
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
      <div className="absolute flex min-w-20 items-center gap-2 bg-[#111221] px-3 py-2 text-white shadow-lg ring-1 ring-white/15"
        style={{
          width: options.width / 12 + "%",
          left: options.x + "%", top: y + "%",
          transform: "translate(-" + options.x + "%, -" + y + "%)",
          borderRadius: notch ? "0 0 14px 14px" : "999px",
          opacity: options.clickThrough ? options.opacity / 100 : 1,
        }}>
        {options.showCover && <span className="grid size-6 shrink-0 place-items-center rounded-full bg-indigo-400/25 text-indigo-100"><Music2 size={12} /></span>}
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          {Array.from({ length: options.lines }, (_, i) => (
            <span key={i} className={i === (options.lines === 3 ? 1 : 0) ? "w-4/5 rounded-full bg-white/90" : "w-3/5 rounded-full bg-indigo-100/35"}
              style={{ height: (options.fontSize - 8) / 2 }} />
          ))}
        </div>
        {options.showWaveform && <AudioLines size={15} className="shrink-0 text-indigo-200" />}
      </div>
    </div>
  );
}

function Group({ title, icon, children }: { title: string; icon: ReactNode; children: ReactNode }) {
  return (
    <section className="rounded-2xl border border-border/65 bg-card px-4 sm:px-5">
      <h2 className="flex items-center gap-2 border-b border-border/60 py-3.5 text-sm font-semibold">
        <span className="text-primary">{icon}</span>{title}
      </h2>
      <div className="divide-y divide-border/60">{children}</div>
    </section>
  );
}

export function IslandPreferences() {
  const tr = useT();
  const { enabled, setEnabled } = useIslandEnabled();
  const [saved, setSaved] = useState<IslandOptions | null>(null);
  const [draft, setDraft] = useState<IslandOptions | null>(null);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [error, setError] = useState("");
  const [toggleError, setToggleError] = useState("");
  const [busy, setBusy] = useState(false);
  const [toggling, setToggling] = useState(false);

  useEffect(() => {
    let active = true;
    void getIslandOptions().then(options => {
      if (!active) return;
      setSaved(options);
      setDraft(options);
    }).catch(reason => {
      if (active) setError(errMsg(reason));
    });
    return () => { active = false; };
  }, [loadAttempt]);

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

  async function save() {
    if (!draft || busy) return;
    setBusy(true);
    setError("");
    try {
      await setIslandOptions(draft);
      setSaved(draft);
    } catch (reason) {
      setError(errMsg(reason));
    } finally {
      setBusy(false);
    }
  }

  function update<K extends keyof IslandOptions>(key: K, value: IslandOptions[K]) {
    setDraft(current => current && { ...current, [key]: value });
  }

  function range(key: RangeKey, disabled = false) {
    if (!draft) return null;
    const label = tr(`island.${key}`);
    const { min, max, unit } = ranges[key];
    const value = draft[key] + unit;
    return (
      <FormRow title={label} controlClassName="w-52">
        <label className="flex min-w-0 items-center gap-3 text-xs tabular-nums text-muted-foreground">
          <input type="range" className="min-w-0 flex-1 accent-primary disabled:opacity-40" aria-label={label}
            min={min} max={max} value={draft[key]} aria-valuetext={value} disabled={disabled}
            onChange={event => update(key, event.target.valueAsNumber)} />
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
        <Switch checked={draft[key]} label={label} disabled={disabled || busy} onToggle={() => update(key, !draft[key])} />
      </FormRow>
    );
  }

  const dirty = draft !== null && saved !== null && (Object.keys(islandDefaults) as (keyof IslandOptions)[])
    .some(key => draft[key] !== saved[key]);
  return (
    <div className="space-y-4">
      <div className="rounded-2xl border border-border/65 bg-card px-4 sm:px-5">
        <FormRow title={tr("island.enable")} description={tr("island.enableDesc")}>
          <Switch checked={enabled === true} label={tr("island.enable")} disabled={enabled === null || toggling}
            onToggle={() => void changeEnabled()} />
        </FormRow>
        {toggleError && <p role="alert" className="pb-3 text-sm text-destructive">{toggleError}</p>}
      </div>
      {draft && (
        <fieldset disabled={busy} className="min-w-0 space-y-4">
          <Group title={tr("island.layout")} icon={<PanelTop size={16} />}>
            <div className="py-3"><Preview options={draft} /></div>
            <FormRow title={tr("island.shape")}>
              <Segmented value={draft.shape} label={tr("island.shape")}
                options={[{ value: "capsule", label: tr("island.capsule") }, { value: "notch", label: tr("island.notch") }]}
                onChange={value => update("shape", value)} />
            </FormRow>
            {range("width")}
            {range("x")}
            {range("y", draft.shape === "notch")}
            {toggle("showCover")}
            {toggle("showWaveform")}
          </Group>
          <Group title={tr("island.lyrics")} icon={<Type size={16} />}>
            {(["lines", "expandedLines"] as const).map(key => (
              <FormRow key={key} title={tr(`island.${key}`)}>
                <Segmented<IslandOptions["lines"]> value={draft[key]} label={tr(`island.${key}`)}
                  options={[{ value: 1, label: "1" }, { value: 2, label: "2" }, { value: 3, label: "3" }]}
                  onChange={value => update(key, value)} />
              </FormRow>
            ))}
            {range("fontSize")}
            {toggle("showTranslation")}
          </Group>
          <Group title={tr("island.interaction")} icon={<MousePointer2 size={16} />}>
            {toggle("clickThrough", tr("island.passHelp"))}
            {range("opacity", !draft.clickThrough)}
            {toggle("hoverExpand", draft.clickThrough ? tr("island.hoverDisabled") : undefined, draft.clickThrough)}
          </Group>
          <Group title={tr("island.widgets")} icon={<CalendarDays size={16} />}>
            {toggle("idleClock")}
            {toggle("calendarOnIdle")}
            {toggle("sundayFirst")}
            <FormRow title={tr("island.hour12")}>
              <Segmented value={draft.hour12 ? "12" : "24"} label={tr("island.hour12")}
                options={[{ value: "24", label: tr("island.clock24") }, { value: "12", label: tr("island.clock12") }]}
                onChange={value => update("hour12", value === "12")} />
            </FormRow>
          </Group>
        </fieldset>
      )}
      {!draft && !error && <p role="status" className="text-sm text-muted-foreground">{tr("island.loadingPreferences")}</p>}
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      {!draft && error && <Button variant="outline" onClick={() => { setError(""); setLoadAttempt(attempt => attempt + 1); }}>
        {tr("common.retry")}
      </Button>}
      {draft && (
        <div className="sticky bottom-0 z-[1] flex flex-wrap items-center justify-end gap-2 rounded-xl border border-border/65 bg-card p-2 shadow-sm">
          <Button className="mr-auto" variant="ghost" disabled={busy}
            onClick={() => { setDraft(islandDefaults); setError(""); }}>{tr("common.restoreDefault")}</Button>
          <Button variant="ghost" disabled={!dirty || busy}
            onClick={() => { setDraft(saved); setError(""); }}>{tr("common.cancel")}</Button>
          <Button variant="primary" disabled={!dirty || busy} onClick={() => void save()}>{tr("common.save")}</Button>
        </div>
      )}
    </div>
  );
}
