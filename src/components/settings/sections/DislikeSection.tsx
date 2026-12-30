import { useEffect, useState } from "react";
import { useT } from "@/lib/i18n";
import { errMsg } from "@/lib/utils";
import { useDislikesStore } from "@/stores/dislikes";
import { SettingRow } from "../controls";
import { Ban, X } from "lucide-react";
import { Button, ConfirmDialog, IconButton } from "@/components/ui";
import { SettingsGroup } from "../SettingsSurface";

export function DislikeSection(): React.JSX.Element {
  const tr = useT();
  const rules = useDislikesStore((s) => s.rules);
  const loaded = useDislikesStore((s) => s.loaded);
  const refresh = useDislikesStore((s) => s.refresh);
  const unbanById = useDislikesStore((s) => s.unbanById);
  const clearAll = useDislikesStore((s) => s.clearAll);
  const [busy, setBusy] = useState(false);
  // 「清空全部」不可恢复，统一走共用确认弹窗
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const unban = async (id: number): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      await unbanById(id);
    } catch (err) {
      setError(errMsg(err));
    } finally {
      setBusy(false);
    }
  };

  const removeAll = async (): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      await clearAll();
      setConfirmOpen(false);
    } catch (err) {
      setError(errMsg(err));
      setConfirmOpen(false);
    } finally {
      setBusy(false);
    }
  };

  return (
    <SettingsGroup title={tr("settings.group.filter")} icon={Ban} className="max-w-4xl">
      <SettingRow
        title={tr("settings.dislike.rules.title")}
        description={tr("settings.dislike.rules.description")}
      >
        <div className="flex flex-wrap items-center justify-end gap-2 text-xs text-muted-foreground">
          <span>
            {!loaded ? tr("common.loading") : rules.length
              ? tr("settings.dislike.count", { n: rules.length })
              : tr("settings.dislike.empty")}
          </span>
          {rules.length > 0 && (
            <Button
              variant="outline"
              disabled={busy}
              onClick={() => setConfirmOpen(true)}
            >
              {tr("settings.dislike.clear")}
            </Button>
          )}
        </div>
      </SettingRow>
      {loaded && rules.length > 0 && (
          <ul className="flex flex-col divide-y divide-border/60 py-1">
            {rules.map((r) => (
              <li
                key={r.id}
                className="flex items-center gap-2 py-2 text-xs"
                data-testid="dislike-rule"
              >
                <Ban className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                <span className="min-w-0 flex-1 truncate">
                  {r.kind === "song" && r.singerRaw
                    ? `${r.nameRaw} · ${r.singerRaw}`
                    : r.nameRaw}
                </span>
                <span
                  className="shrink-0 rounded bg-secondary px-1 py-px text-3xs text-muted-foreground"
                  title={
                    r.kind === "singer"
                      ? tr("settings.dislike.kindTitle.singer")
                      : tr("settings.dislike.kindTitle.song")
                  }
                >
                  {r.kind === "singer"
                    ? tr("settings.dislike.kind.singer")
                    : tr("settings.dislike.kind.song")}
                </span>
                <IconButton
                  label={tr("settings.dislike.unbanAria", { name: r.nameRaw })}
                  disabled={busy}
                  onClick={() => void unban(r.id)}
                >
                  <X className="h-3.5 w-3.5" />
                </IconButton>
              </li>
            ))}
          </ul>
      )}
      {error && <p className="py-2 text-xs text-destructive">{error}</p>}
      <ConfirmDialog
        open={confirmOpen}
        title={tr("settings.dislike.clearConfirm")}
        description={tr("settings.dislike.clearHint")}
        tone="danger"
        confirmText={tr("settings.dislike.clear")}
        busy={busy}
        onConfirm={() => void removeAll()}
        onCancel={() => {
          if (!busy) setConfirmOpen(false);
        }}
      />
    </SettingsGroup>
  );
}
