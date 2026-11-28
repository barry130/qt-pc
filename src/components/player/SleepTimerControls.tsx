import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { useT } from "@/lib/i18n";
import { errMsg } from "@/lib/utils";
import { setSleepTimer } from "@/services/ipc";

const PRESETS = [10, 15, 20, 30, 45, 60, 90, 120];
const MAX_MINUTES = 720;

export interface SleepTimerControlsProps {
  remainingMs: number | null;
  endAtMs: number | null;
  afterTrack: boolean;
  hasTrack: boolean;
  onClose: () => void;
}

/** Mounted only inside the open popover: its clock never rerenders the player bar. */
export function SleepTimerControls(props: SleepTimerControlsProps): React.JSX.Element {
  const t = useT();
  const [now, setNow] = useState(Date.now);
  const [minutes, setMinutes] = useState("30");
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const [error, setError] = useState("");
  const mounted = useRef(true);
  const armed = props.afterTrack || props.remainingMs !== null;
  const left = props.endAtMs === null ? 0 : Math.max(0, props.endAtMs - now);
  const seconds = Math.ceil(left / 1000);
  const remaining = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
  const valid = /^\d+$/.test(minutes.trim()) && Number(minutes) >= 1 && Number(minutes) <= MAX_MINUTES;

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  useEffect(() => {
    if (props.endAtMs === null) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [props.endAtMs]);

  const apply = async (duration: number | null, afterTrack = false): Promise<void> => {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError("");
    try {
      await setSleepTimer(duration, afterTrack);
      if (mounted.current) props.onClose();
    } catch (e) {
      if (mounted.current) setError(t("sleep.failed", { error: errMsg(e) }));
    } finally {
      pending.current = false;
      if (mounted.current) setBusy(false);
    }
  };

  const extend = (): void => {
    const live = props.endAtMs === null ? 0 : props.endAtMs - Date.now();
    if (props.afterTrack || live <= 0 || live + 600_000 > MAX_MINUTES * 60_000) return;
    void apply(live + 600_000);
  };

  return (
    <div role="dialog" aria-label={t("sleep.title")} className="absolute bottom-full right-0 z-30 mb-2 w-72 rounded-xl border border-border bg-popover p-3 text-popover-foreground shadow-raised">
      <p className="text-sm font-medium">{t("sleep.title")}</p>
      <p className="mt-1 text-xs tabular-nums text-muted-foreground">
        {props.afterTrack ? t("sleep.afterTrack") : armed ? t("sleep.remaining", { time: remaining }) : t("sleep.off")}
      </p>
      <div className="mt-3 grid grid-cols-4 gap-1.5">
        {PRESETS.map((value) => (
          <Button key={value} size="xs" variant="secondary" disabled={busy} onClick={() => void apply(value * 60_000)}>
            {t("sleep.minutes", { n: value })}
          </Button>
        ))}
      </div>
      <form className="mt-3" onSubmit={(event) => { event.preventDefault(); if (valid) void apply(Number(minutes) * 60_000); }}>
        <label className="text-xs text-muted-foreground" htmlFor="sleep-custom-minutes">{t("sleep.custom")}</label>
        <div className="mt-1 flex items-center gap-2">
          <input id="sleep-custom-minutes" type="text" inputMode="numeric" value={minutes} maxLength={3}
            aria-invalid={!valid} aria-describedby="sleep-custom-hint" disabled={busy}
            onChange={(event) => setMinutes(event.target.value)}
            className="h-8 min-w-0 flex-1 rounded-md border border-border bg-background px-2 text-sm tabular-nums focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60" />
          <Button type="submit" variant="primary" disabled={!valid || busy}>{t("sleep.start")}</Button>
        </div>
        <p id="sleep-custom-hint" className="mt-1 text-xs text-muted-foreground">{t("sleep.range")}</p>
      </form>
      <div className="mt-3 flex flex-col gap-1.5">
        <Button variant="ghost" disabled={busy || !props.hasTrack} onClick={() => void apply(null, true)}>{t("sleep.afterTrack")}</Button>
        {armed && !props.afterTrack && <Button variant="outline" disabled={busy || left <= 0 || left + 600_000 > MAX_MINUTES * 60_000} onClick={extend}>{t("sleep.extend")}</Button>}
        {armed && <Button variant="ghost" disabled={busy} onClick={() => void apply(null)}>{t("sleep.cancel")}</Button>}
      </div>
      {error && <p role="alert" className="mt-2 text-xs text-destructive">{error}</p>}
    </div>
  );
}
