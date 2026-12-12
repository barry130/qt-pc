import { useEffect, useState } from "react";
import { Button, Switch } from "@/components/ui";
import { useT } from "@/lib/i18n";
import { loadSourceCheckIns, runSourceCheckIn, setSourceAutoCheckIn, sourceCheckInBusy, sourceCheckInState, SOURCE_CHECKIN_CHANGED_EVENT } from "@/lib/source-checkin";
import { toastError } from "@/stores/toast";

export function SourceCheckInControls({ source, accountId, allowed }: { source: string; accountId: string; allowed: boolean }): React.JSX.Element {
  const tr = useT();
  const [, refresh] = useState(0);
  useEffect(() => {
    let alive = true;
    const update = (): void => { if (alive) refresh((previous) => previous + 1); };
    window.addEventListener(SOURCE_CHECKIN_CHANGED_EVENT, update);
    void loadSourceCheckIns().then(update).catch(() => undefined);
    return () => { alive = false; window.removeEventListener(SOURCE_CHECKIN_CHANGED_EVENT, update); };
  }, []);
  const state = sourceCheckInState(source, accountId);
  const busy = sourceCheckInBusy(source);
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 py-2">
      <div className="min-w-0 flex-1">
        <p className="text-sm">{tr("sourceCheckIn.title")}</p>
        <p className="mt-1 text-xs leading-relaxed text-muted-foreground">{tr("sourceCheckIn.desc")}</p>
        <p role="status" className="mt-1 text-xs text-muted-foreground">{busy ? tr("sourceCheckIn.runningStatus") : state.message}</p>
      </div>
      <Button disabled={!allowed || busy} onClick={() => {
        void runSourceCheckIn(source, true).catch(() => toastError(tr("sourceCheckIn.failedToast")));
      }}>{busy ? tr("sourceCheckIn.runningButton") : tr("sourceCheckIn.trigger")}</Button>
      <Switch label={tr("sourceCheckIn.title")} checked={state.enabled} disabled={!accountId} onToggle={() => {
        void setSourceAutoCheckIn(source, !state.enabled).then(() => {
          if (!state.enabled && allowed) void runSourceCheckIn(source).catch(() => undefined);
        }).catch(() => toastError(tr("sourceCheckIn.saveFailedToast")));
      }} />
    </div>
  );
}
