//! Pull-only Windows telemetry for the island. A visible view owns one sampler;
//! leaving the view drops its baselines and PDH handles. No polling thread or log.
mod counters;
mod system;

use std::collections::{HashMap, HashSet};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use windows::Win32::System::Threading::{ALL_PROCESSOR_GROUPS, GetActiveProcessorCount};

use counters::{Engines, GpuQuery, Process, ProcessQuery};
use system::{Cpu, Network};

#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Compact {
    #[default]
    Off,
    Cpu,
    Memory,
    Gpu,
    Network,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub struct MonitorOptions {
    pub enabled: bool,
    pub cpu: bool,
    pub memory: bool,
    pub gpu: bool,
    pub network: bool,
    pub app: bool,
    pub top: bool,
    pub count: u8,
    pub interval: u8,
    pub compact: Compact,
    pub open_first: bool,
}

impl Default for MonitorOptions {
    fn default() -> Self {
        Self {
            enabled: false,
            cpu: true,
            memory: true,
            gpu: false,
            network: true,
            app: true,
            top: false,
            count: 3,
            interval: 5,
            compact: Compact::Off,
            open_first: false,
        }
    }
}

impl MonitorOptions {
    pub fn normalized(mut self) -> Self {
        if !matches!(self.interval, 2 | 5 | 10) {
            self.interval = 5;
        }
        if self.count != 5 {
            self.count = 3;
        }
        if !(self.cpu || self.memory || self.gpu || self.network || self.app || self.top) {
            self.cpu = true;
        }
        if !match self.compact {
            Compact::Off => true,
            Compact::Cpu => self.cpu,
            Compact::Memory => self.memory,
            Compact::Gpu => self.gpu,
            Compact::Network => self.network,
        } {
            self.compact = Compact::Off;
        }
        self
    }

    pub fn compact_plan(self) -> Option<Self> {
        let metric = self.compact;
        (self.enabled && metric != Compact::Off).then_some(Self {
            cpu: metric == Compact::Cpu,
            memory: metric == Compact::Memory,
            gpu: metric == Compact::Gpu,
            network: metric == Compact::Network,
            app: false,
            top: false,
            count: 3,
            open_first: false,
            ..self
        })
    }

    pub fn height(self) -> f64 {
        let gauges = self.cpu || self.memory || self.gpu;
        129.0 + if gauges { 65.0 } else { 0.0 }
            + if self.network { 38.0 } else { 0.0 }
            + if self.app { 40.0 } else { 0.0 }
            + if self.top { 42.0 + f64::from(self.count) * 25.0 } else { 0.0 }
    }
}

#[derive(Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    warming: bool,
    cpu: Option<f64>,
    memory: Option<Memory>,
    network: Option<Rate>,
    gpu: Option<f64>,
    app: Option<Usage>,
    top: Option<Ranking>,
}

#[derive(Clone, Serialize)]
struct Memory {
    used: u64,
    total: u64,
}

#[derive(Clone, Serialize)]
struct Rate {
    down: f64,
    up: f64,
}

#[derive(Clone, Default, Serialize)]
struct Usage {
    cpu: Option<f64>,
    memory: u64,
    gpu: Option<f64>,
}

#[derive(Clone, Serialize)]
struct Row {
    pid: u32,
    name: String,
    value: f64,
}

#[derive(Clone, Default, Serialize)]
struct Ranking {
    cpu: Vec<Row>,
    memory: Vec<Row>,
    gpu: Vec<Row>,
}

fn rank(rows: &mut Vec<Row>, name: &[u16], pid: u32, value: f64, limit: usize) {
    let at = rows.partition_point(|row| row.value > value || (row.value == value && row.pid < pid));
    if at < limit {
        let name = String::from_utf16_lossy(name);
        let name = match name.rsplit_once('#') {
            Some((base, index)) if index.parse::<u32>().is_ok() => base.to_owned(),
            _ => name,
        };
        rows.insert(at, Row { pid, name, value });
        rows.truncate(limit);
    }
}

// A reused parent PID must not pull an older, unrelated process into the WebView tree.
fn descendants(processes: &HashMap<Vec<u16>, Process>, root: u32) -> HashSet<u32> {
    let mut children = HashMap::<u32, Vec<&Process>>::new();
    let mut root_start = None;
    for process in processes.values() {
        if process.pid == root {
            root_start = Some(process.started);
        }
        children.entry(process.parent).or_default().push(process);
    }
    let mut owned = HashSet::new();
    let mut pending = Vec::new();
    if let Some(start) = root_start {
        pending.push((root, start));
    }
    while let Some((pid, start)) = pending.pop() {
        if owned.insert(pid) && let Some(entries) = children.get(&pid) {
            pending.extend(entries.iter().filter(|p| p.started >= start).map(|p| (p.pid, p.started)));
        }
    }
    owned
}

#[derive(Default)]
struct Processes {
    last: Option<Instant>,
    ticks: HashMap<(u32, i64), i64>,
}

impl Processes {
    fn summarize(
        &mut self,
        sample: &mut Snapshot,
        plan: MonitorOptions,
        processes: HashMap<Vec<u16>, Process>,
        engines: Option<&Engines>,
        now: Instant,
    ) {
        let elapsed = self.last.replace(now).map(|at| now.saturating_duration_since(at).as_secs_f64());
        let cores = unsafe { GetActiveProcessorCount(ALL_PROCESSOR_GROUPS) }.max(1);
        let owned = if plan.app { descendants(&processes, std::process::id()) } else { HashSet::new() };
        let mut current = HashMap::new();
        let mut app = Usage::default();
        let mut top = Ranking::default();
        let limit = usize::from(plan.count);
        for (name, process) in processes {
            let pid = process.pid;
            let ours = owned.contains(&pid);
            if !plan.top && !ours {
                continue;
            }
            let key = (pid, process.started);
            current.insert(key, process.ticks);
            let cpu = self.ticks.get(&key).zip(elapsed).and_then(|(&prior, seconds)| {
                // The raw Process counter counts 100 ns intervals across all logical CPUs.
                (process.ticks >= prior && seconds > 0.0).then(|| {
                    ((process.ticks - prior) as f64 / (100_000.0 * seconds * f64::from(cores))).min(100.0)
                })
            });
            if ours {
                app.memory = app.memory.saturating_add(process.bytes);
                if let Some(usage) = cpu {
                    app.cpu = Some((app.cpu.unwrap_or_default() + usage).min(100.0));
                }
            }
            if plan.top {
                rank(&mut top.memory, &name, pid, process.bytes as f64, limit);
                if let Some(usage) = cpu && usage > 0.0 {
                    rank(&mut top.cpu, &name, pid, usage, limit);
                }
                if let Some(usage) = engines.and_then(|gpu| gpu.by_pid.get(&pid)) {
                    rank(&mut top.gpu, &name, pid, *usage, limit);
                }
            }
        }
        self.ticks = current;
        if !owned.is_empty() {
            app.gpu = engines.map(|gpu| gpu.group_usage(&owned));
            sample.app = Some(app);
        }
        if plan.top {
            sample.top = Some(top);
        }
    }
}

#[derive(Default)]
pub struct Sampler {
    cpu: Option<Cpu>,
    network: Option<Network>,
    gpu_query: Option<GpuQuery>,
    process_query: Option<ProcessQuery>,
    processes: Processes,
    cached: Option<(Instant, Snapshot)>,
}

impl Sampler {
    pub fn sample(&mut self, plan: MonitorOptions) -> Snapshot {
        if let Some((at, snapshot)) = &self.cached {
            let min_delay = if snapshot.warming { 1 } else { plan.interval };
            if at.elapsed() < Duration::from_secs(u64::from(min_delay)) {
                return snapshot.clone();
            }
        }
        let initial = self.cached.is_none();
        let mut sample = Snapshot {
            warming: initial && (plan.cpu || plan.network || plan.gpu || plan.app || plan.top),
            ..Default::default()
        };
        if plan.memory {
            sample.memory = system::memory();
        }
        if plan.cpu && let Some(cpu) = Cpu::read() {
            sample.cpu = self.cpu.replace(cpu).and_then(|previous| cpu.usage(previous));
        }
        if plan.network && let Some(network) = Network::read() {
            sample.network = self.network.as_ref().and_then(|previous| network.rate(previous));
            self.network = Some(network);
        }
        if initial && plan.gpu {
            self.gpu_query = GpuQuery::open_gpu();
        }
        if initial && (plan.app || plan.top) {
            self.process_query = ProcessQuery::open_processes();
        }
        let engines = self.gpu_query.as_mut().and_then(GpuQuery::engines);
        sample.gpu = engines.as_ref().map(|gpu| gpu.total);
        if let Some(processes) = self.process_query.as_mut().and_then(ProcessQuery::processes) {
            self.processes.summarize(&mut sample, plan, processes, engines.as_ref(), Instant::now());
        }
        self.cached = Some((Instant::now(), sample.clone()));
        sample
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn process(pid: u32, parent: u32, started: i64, ticks: i64, bytes: u64) -> Process {
        Process { pid, parent, started, ticks, bytes }
    }

    #[test]
    fn process_tree_excludes_reused_parents_and_ranks_instances_by_pid() {
        let root = std::process::id();
        let data = || HashMap::from([
            ("player".encode_utf16().collect(), process(root, 0, 20, 0, 25)),
            ("web".encode_utf16().collect(), process(root + 1, root, 21, 0, 60)),
            ("web#1".encode_utf16().collect(), process(root + 2, root + 1, 22, 0, 40)),
            ("old".encode_utf16().collect(), process(root + 3, root, 19, 0, 70)),
        ]);
        let mut processes = Processes::default();
        let mut snapshot = Snapshot::default();
        let plan = MonitorOptions { enabled: true, top: true, ..Default::default() };
        let at = Instant::now();
        processes.summarize(&mut snapshot, plan, data(), None, at);
        let mut next = data();
        for row in next.values_mut() {
            row.ticks = 1_000_000;
            if row.pid == root + 3 {
                row.started = 23;
                row.parent = 0;
            }
        }
        processes.summarize(&mut snapshot, plan, next, None, at + Duration::from_secs(1));
        let app = snapshot.app.unwrap();
        assert_eq!(app.memory, 125);
        let top = snapshot.top.unwrap();
        assert_eq!(top.memory.len(), 3);
        assert_eq!(top.memory[0].pid, root + 3);
        assert_eq!(top.memory[2].name, "web");
        assert_eq!(top.cpu.len(), 3);
        assert!(top.cpu.iter().all(|row| row.pid != root + 3));
        assert_eq!(app.cpu.unwrap(), top.cpu.iter().map(|row| row.value).sum::<f64>());
    }

    #[test]
    fn memory_only_does_not_open_process_or_gpu_counters() {
        let settings = MonitorOptions {
            enabled: true, compact: Compact::Memory, top: true, gpu: true, ..Default::default()
        };
        let mut sampler = Sampler::default();
        let plan = settings.compact_plan().unwrap();
        let sample = sampler.sample(plan);
        assert!(sample.memory.is_some_and(|m| m.used <= m.total && m.total > 0));
        assert!(!sample.warming);
        assert!(sampler.cpu.is_none() && sampler.network.is_none());
        assert!(sampler.process_query.is_none() && sampler.gpu_query.is_none());
        let time = sampler.cached.as_ref().unwrap().0;
        sampler.sample(plan);
        assert_eq!(sampler.cached.unwrap().0, time);
    }
}

#[cfg(test)]
#[test]
fn windows_counters_live() {
    let full = MonitorOptions { enabled: true, gpu: true, top: true, count: 5, interval: 2, ..Default::default() };
    for (label, plan) in [
        ("full", full),
        ("default", MonitorOptions { enabled: true, interval: 2, ..Default::default() }),
        ("compact", MonitorOptions { compact: Compact::Cpu, ..full }.compact_plan().unwrap()),
    ] {
        let mut sampler = Sampler::default();
        for n in 0..4 {
            if n > 0 {
                std::thread::sleep(Duration::from_millis(if n == 1 { 1050 } else { 2050 }));
            }
            let start = Instant::now();
            let data = sampler.sample(plan);
            let us = start.elapsed().as_micros();
            let bytes = serde_json::to_vec(&data).unwrap().len();
            let app = data.app.as_ref();
            let top = data.top.as_ref();
            println!("MONQA {label} sample {n} time_us {us} size {bytes} gpu {} cpu {} app_mem {} app_cpu {} net {} ranked {}",
                data.gpu.is_some(), data.cpu.is_some(), app.map(|a| a.memory).unwrap_or_default(),
                app.is_some_and(|a| a.cpu.is_some()), data.network.is_some(), top.map(|r| r.memory.len()).unwrap_or_default());
            assert_eq!(data.warming, n == 0);
            assert_eq!(data.cpu.is_some(), n > 0);
            assert_eq!(data.memory.is_some(), plan.memory);
            if plan.app {
                assert!(app.is_some_and(|v| v.memory > 0));
                assert_eq!(app.unwrap().cpu.is_some(), n > 0);
            }
            assert_eq!(data.network.is_some(), n > 0 && plan.network);
            if plan.top {
                assert_eq!(top.unwrap().memory.len(), 5);
                if n > 0 {
                    assert!(!top.unwrap().cpu.is_empty());
                }
            }
        }
    }
}
