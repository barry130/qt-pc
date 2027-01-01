import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { listen } from "@tauri-apps/api/event";
import { sourceAvailability } from "@/source-scripts";
import { sourcePlayQualityOf, SOURCE_QUALITIES_CHANGED_EVENT } from "@/lib/source-quality";
import { SOURCE_PLAY_LOGIN_CHANGED_EVENT } from "@/lib/source-auth";
import { SOURCE_PLUGINS_CHANGED_EVENT } from "@/services/ipc";
import { useSourceLabelFn, useSourceQualities } from "@/stores/sourceRegistry";
import type { SourceAvailability } from "@/source-scripts/qt-contract/contract";
import type { Track } from "@/types";
import { Button } from "@/components/ui";

const labels = { unknown: "未验证", playable: "整曲预检通过", preview: "检测到试听", "auth-required": "需登录或会员", unavailable: "暂不可用" };

function subscribeQuality(notify: () => void): () => void {
  window.addEventListener(SOURCE_QUALITIES_CHANGED_EVENT, notify);
  return () => window.removeEventListener(SOURCE_QUALITIES_CHANGED_EVENT, notify);
}

export function SourceAvailabilityButton({ track, original }: { track: Track; original?: Track }): React.JSX.Element {
  const [status, setStatus] = useState<SourceAvailability | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const generation = useRef(0);
  const sourceLabel = useSourceLabelFn();
  const trackRef = useRef(track);
  trackRef.current = track;
  const originalRef = useRef(original);
  originalRef.current = original;
  const quality = useSyncExternalStore(subscribeQuality, () => sourcePlayQualityOf(track.platform));
  const key = `${track.platform}:${track.id}:${original?.platform}:${original?.id}`;
  useEffect(() => {
    const requestGeneration = generation;
    const reset = (): void => { generation.current++; setStatus(null); setBusy(false); setError(""); };
    reset();
    const token = generation.current;
    const current = trackRef.current;
    const origin = originalRef.current;
    const probe = origin ? sourceAvailability(origin, quality, false, current)
      : sourceAvailability(current, quality);
    void probe.then(value => {
      if (token === generation.current) setStatus(value);
    }).catch(() => undefined);
    window.addEventListener(SOURCE_PLAY_LOGIN_CHANGED_EVENT, reset);
    const listener = listen(SOURCE_PLUGINS_CHANGED_EVENT, reset);
    return () => {
      requestGeneration.current++;
      window.removeEventListener(SOURCE_PLAY_LOGIN_CHANGED_EVENT, reset);
      void listener.then(unlisten => unlisten()).catch(() => undefined);
    };
  }, [key, quality]);
  useEffect(() => {
    if (!status || status.expiresAt <= Date.now()) return;
    const timer = window.setTimeout(() => setStatus(null), status.expiresAt - Date.now());
    return () => window.clearTimeout(timer);
  }, [status]);
  const check = async (): Promise<void> => {
    if (busy) return;
    const token = ++generation.current;
    setBusy(true); setError("");
    try {
      const value = original ? await sourceAvailability(original, quality, true, track)
        : await sourceAvailability(track, quality, true);
      if (token === generation.current) setStatus(value);
    } catch (err) {
      if (token === generation.current) setError(err instanceof Error ? err.message : "检查失败，请更新平台插件后重试");
    } finally { if (token === generation.current) setBusy(false); }
  };
  const valid = status && status.expiresAt > Date.now() && status.quality === quality ? status : null;
  const qualities = useSourceQualities(valid?.actualSource ?? track.platform);
  const actualQuality = qualities.find(item => item.id === valid?.actualQuality)?.name || valid?.actualQuality;
  return <div className="flex items-center gap-2 px-2 pb-2 text-2xs text-muted-foreground">
    <span className="min-w-0 flex-1" title={valid ? `${valid.reason}；${new Date(valid.checkedAt).toLocaleTimeString()}` : "检查当前账号及音质下的可用性"}>
      {error || labels[valid?.state ?? "unknown"]}
      {valid && valid.checkedAt > 0 && actualQuality ? ` · ${actualQuality}` : ""}
      {valid && valid.actualSource !== track.platform ? ` · 来自${sourceLabel(valid.actualSource)}` : ""}
    </span>
    <Button variant="ghost" size="xs" disabled={busy} onClick={() => { void check(); }}>
      {busy ? "检查中…" : "检查音源"}
    </Button>
  </div>;
}
