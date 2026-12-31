import { memo, useEffect, useState } from "react";
import { ArrowDown, ArrowUp, ArrowDownUp, Music2 } from "lucide-react";
import { formatBytes } from "@/lib/format";
import { useT } from "@/lib/i18n";
import { sampleIslandMonitor, type MonitorOptions, type MonitorSnapshot, type RankMetric } from "@/services/island";
import "./island-monitor.css";

const gauges = ["cpu", "memory", "gpu"] as const;
const labels = { cpu: "island.monitorCpu", memory: "island.monitorMemory", gpu: "island.monitorGpu" } as const;

function useMonitorSnapshot(compact: boolean, interval: number, active: boolean) {
  const [sample, setSample] = useState<MonitorSnapshot | null>();
  useEffect(() => {
    if (!active) return;
    let disposed = false;
    let pending = false;
    let timer: number | undefined;

    async function refresh() {
      if (disposed || pending || document.hidden) return;
      pending = true;
      const next = await sampleIslandMonitor(compact).catch(() => null);
      pending = false;
      if (disposed || document.hidden) return;
      setSample(next);
      // Wait for a second reading before displaying rates. Never queue a second IPC.
      timer = window.setTimeout(refresh, next?.warming ? 1000 : interval * 1000);
    }

    function onVisibility() {
      window.clearTimeout(timer);
      if (!document.hidden) void refresh();
    }

    timer = window.setTimeout(refresh, 0);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      disposed = true;
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [compact, interval, active]);
  return sample;
}

function percent(value: number) {
  if (value > 0 && value < 0.1) return "<0.1%";
  return value.toFixed(value > 0 && value < 10 ? 1 : 0) + "%";
}

function bytes(value: number) {
  return formatBytes(value) || "0 B";
}

function perSecond(value: number): string {
  return value > 0 && value < 1 ? "<1 B/s" : bytes(value) + "/s";
}

function NetworkRates({ rate }: { rate: NonNullable<MonitorSnapshot["network"]> }) {
  const tr = useT();
  return (
    <span className="island-rates">
      <span title={tr("island.monitorDownload")}><ArrowDown size={13} aria-label={tr("island.monitorDownload")} />{perSecond(rate.down)}</span>
      <span title={tr("island.monitorUpload")}><ArrowUp size={13} aria-label={tr("island.monitorUpload")} />{perSecond(rate.up)}</span>
    </span>
  );
}

function ProcessRanking({ sample, options, missing }: {
  sample?: MonitorSnapshot | null; options: MonitorOptions; missing: string;
}) {
  const tr = useT();
  const [metric, setMetric] = useState<RankMetric>("cpu");
  const rows = sample?.top?.[metric];
  const unavailable = !rows || (metric === "gpu" && sample?.gpu == null);
  const loading = sample?.warming && metric !== "memory";
  return (
    <section className="island-ranking" aria-label={tr("island.monitorTop")}>
      <div className="island-rank-head">
        <span>{tr("island.monitorTop")} · Top {options.count}</span>
        <div role="group" aria-label={tr("island.monitorTop")}>
          {gauges.map(key => (key !== "gpu" || options.gpu) && (
            <button type="button" key={key} aria-pressed={key === metric} onClick={() => setMetric(key)}>
              {tr(labels[key])}
            </button>
          ))}
        </div>
      </div>
      {rows?.length ? <ol className="island-rank-list">
        {rows.map(row => (
          <li key={row.pid}>
            <span title={row.name + " · PID " + row.pid}>{row.name}</span>
            <small>PID {row.pid}</small>
            <strong>{metric === "memory" ? bytes(row.value) : percent(row.value)}</strong>
          </li>
        ))}
      </ol> : <div className="island-rank-empty">{unavailable || loading ? missing : tr("island.monitorEmpty")}</div>}
    </section>
  );
}

interface MonitorProps {
  options: MonitorOptions;
  compact?: boolean;
  visible: boolean;
}

function MonitorContent({ options, compact = false, visible }: MonitorProps) {
  const tr = useT();
  // The compact counter stays live when the island expands. The expensive
  // process panel only polls while visible and can reuse its last snapshot.
  const sample = useMonitorSnapshot(compact, compact ? 1 : options.interval, compact || visible);
  if (!visible) return null;
  const missing = tr(sample === undefined || sample?.warming ? "island.monitorLoading" : "island.monitorMissing");
  const memory = sample?.memory;
  const values = {
    cpu: sample?.cpu,
    gpu: sample?.gpu,
    memory: memory?.total ? memory.used * 100 / memory.total : null,
  };
  const network = sample?.network;
  const app = sample?.app;

  if (compact) {
    const key = options.compact;
    if (key === "off") return null;
    if (key === "network") {
      return <span className="island-micro" data-metric="network">{network ? <NetworkRates rate={network} /> : missing}</span>;
    }
    const value = values[key];
    return <span className="island-micro" data-metric={key}>
      <span>{tr(labels[key])}</span><b>{value == null ? missing : percent(value)}</b>
    </span>;
  }

  return (
    <section className="island-monitor" aria-label={tr("island.monitor")}>
      {(options.cpu || options.memory || options.gpu) && (
        <div className="island-gauges">
          {gauges.map(key => {
            if (!options[key]) return null;
            const value = values[key];
            const capacity = key === "memory" && memory ? bytes(memory.used) + " / " + bytes(memory.total) : undefined;
            return (
              <div key={key} data-metric={key} className="island-gauge"
                title={key === "gpu" ? tr("island.monitorGpuTitle") : capacity}>
                <div><span>{tr(labels[key])}</span>
                  <strong data-missing={value == null}>{value == null ? missing : percent(value)}</strong>
                </div>
                <span className="island-meter" aria-hidden="true">
                  {value != null && <span style={{ width: value + "%" }} />}
                </span>
              </div>
            );
          })}
        </div>
      )}
      {options.network && (
        <div className="island-stat">
          <span><ArrowDownUp size={14} aria-hidden />{tr("island.monitorNetwork")}</span>
          {network ? <NetworkRates rate={network} /> : missing}
        </div>
      )}
      {options.app && (
        <div className="island-stat island-app-stat" title={tr("island.monitorAppTitle")}>
          <span><Music2 size={14} aria-hidden />{tr("island.monitorApp")}</span>
          {app ? <div>
            <span>CPU <b>{app.cpu == null ? missing : percent(app.cpu)}</b></span>
            <span><b>{bytes(app.memory)}</b></span>
            {options.gpu && <span>GPU <b>{app.gpu == null ? missing : percent(app.gpu)}</b></span>}
          </div> : missing}
        </div>
      )}
      {options.top && <ProcessRanking sample={sample} options={options} missing={missing} />}
    </section>
  );
}

// Only a change to the collected fields or cadence invalidates a snapshot.
export const IslandMonitor = memo(function IslandMonitor(props: MonitorProps) {
  const { interval, compact, cpu, memory, gpu, network, app, top, count } = props.options;
  const plan = props.compact
    ? [compact]
    : [cpu, memory, gpu, network, app, top && count, interval];
  return <MonitorContent key={plan.join(":")} {...props} />;
});
