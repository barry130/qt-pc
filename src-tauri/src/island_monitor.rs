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
            // The panel preference is persisted separately. Changing it must not
            // invalidate the single visible counter's baseline.
            interval: 1,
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
            let elapsed = at.elapsed();
            let seconds = if snapshot.warming { 1 } else { plan.interval };
            let interval = Duration::from_secs(u64::from(seconds));
            // Allow one Windows timer tick of jitter so a slightly early poll
            // doesn't repeat the previous reading for another full interval.
            if elapsed + Duration::from_millis(16) < interval {
                return snapshot.clone();
            }
            // After sleep or a hidden window, restart the live counter instead
            // of showing an average over the entire time away.
            if plan.compact != Compact::Off && elapsed > interval * 3 {
                *self = Self::default();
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
        if plan.network {
            let next = Network::read();
            if let (Some(previous), Some(network)) = (&self.network, &next) {
                sample.network = network.rate(previous);
            }
            // A failed read breaks the baseline. Never average across a disconnected interval.
            self.network = next;
        }
        if initial && plan.gpu {
            self.gpu_query = GpuQuery::open_gpu();
        }
        if initial && (plan.app || plan.top) {
            self.process_query = ProcessQuery::open_processes();
        }
        let engines = self.gpu_query.as_mut().and_then(|query| query.engines(plan.app || plan.top));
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
    fn compact_counters_refresh_each_second_and_rewarm_after_a_pause() {
        for metric in [Compact::Cpu, Compact::Memory, Compact::Gpu, Compact::Network] {
            let settings = MonitorOptions {
                enabled: true, compact: metric, gpu: true, top: true, interval: 10, ..Default::default()
            };
            let plan = settings.compact_plan().unwrap();
            assert_eq!(plan.interval, 1);
            assert_eq!([plan.cpu, plan.memory, plan.gpu, plan.network].iter().filter(|&&on| on).count(), 1);
            assert!(!plan.app && !plan.top);
        }

        let settings = MonitorOptions {
            enabled: true, compact: Compact::Network, interval: 10, ..Default::default()
        };
        let plan = settings.compact_plan().unwrap();
        let mut sampler = Sampler::default();
        assert!(sampler.sample(plan).warming);
        // Age the cache without sleeping. Check both warmup and steady-state reads.
        for _ in 0..2 {
            let previous = Instant::now() - Duration::from_secs(1);
            sampler.cached.as_mut().unwrap().0 = previous;
            assert!(!sampler.sample(plan).warming);
            assert!(sampler.cached.as_ref().unwrap().0 > previous);
        }
        sampler.cached.as_mut().unwrap().0 = Instant::now() - Duration::from_secs(5);
        let resumed = sampler.sample(plan);
        assert!(resumed.warming && resumed.network.is_none());
        assert!(sampler.cpu.is_none() && sampler.process_query.is_none() && sampler.gpu_query.is_none());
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
