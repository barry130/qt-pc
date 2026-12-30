//! Windows PDH batches all instances in one collection per query. No process handles or WMI.
use std::collections::{HashMap, HashSet};
use windows::Win32::System::Performance::*;
use windows::core::{PCWSTR, w};

pub(super) struct Query<const N: usize> {
    handle: PDH_HQUERY,
    counters: [PDH_HCOUNTER; N],
}

// PDH queries have no thread affinity. The sampler owns the query exclusively and
// serializes collection, formatting and destruction even when blocking threads change.
unsafe impl<const N: usize> Send for Query<N> {}

impl<const N: usize> Drop for Query<N> {
    fn drop(&mut self) {
        unsafe { PdhCloseQuery(self.handle) };
    }
}

impl<const N: usize> Query<N> {
    fn new(paths: [PCWSTR; N]) -> Option<Self> {
        let mut handle = PDH_HQUERY::default();
        if unsafe { PdhOpenQueryW(PCWSTR::null(), 0, &mut handle) } != 0 {
            return None;
        }
        let mut query = Self { handle, counters: [PDH_HCOUNTER::default(); N] };
        for (path, counter) in paths.into_iter().zip(&mut query.counters) {
            if unsafe { PdhAddEnglishCounterW(handle, path, 0, counter) } != 0 {
                return None;
            }
        }
        Some(query)
    }
}

// PDH writes the records and their UTF-16 names into the same aligned buffer.
// Consume both before dropping the buffer. Bound retries if instances change mid-read.
fn read_array<T: Default + Clone>(
    read: impl Fn(&mut u32, &mut u32, Option<*mut T>) -> u32,
    mut visit: impl FnMut(&T),
) -> Option<()> {
    for _ in 0..2 {
        let (mut bytes, mut count) = (0, 0);
        if read(&mut bytes, &mut count, None) != PDH_MORE_DATA || !(1..=8 * 1024 * 1024).contains(&bytes) {
            return None;
        }
        let mut buf = vec![T::default(); (bytes as usize).div_ceil(size_of::<T>())];
        match read(&mut bytes, &mut count, Some(buf.as_mut_ptr())) {
            0 => {
                buf.get(..count as usize)?.iter().for_each(&mut visit);
                return Some(());
            }
            PDH_MORE_DATA => continue,
            _ => return None,
        }
    }
    None
}

pub(super) type ProcessQuery = Query<5>;

#[derive(Default)]
pub(super) struct Process {
    pub pid: u32,
    pub parent: u32,
    pub started: i64,
    pub ticks: i64,
    pub bytes: u64,
}

impl ProcessQuery {
    pub fn open_processes() -> Option<Self> {
        Self::new([
            w!(r"\Process(*)\ID Process"),
            w!(r"\Process(*)\Creating Process ID"),
            w!(r"\Process(*)\Elapsed Time"),
            w!(r"\Process(*)\% Processor Time"),
            w!(r"\Process(*)\Working Set - Private"),
        ])
    }

    pub fn processes(&mut self) -> Option<HashMap<Vec<u16>, Process>> {
        if unsafe { PdhCollectQueryData(self.handle) } != 0 {
            return None;
        }
        let mut processes = HashMap::new();
        for (column, &counter) in self.counters.iter().enumerate() {
            read_array(
                |bytes, count, out| unsafe { PdhGetRawCounterArrayW(counter, bytes, count, out) },
                |item| {
                    let raw = item.RawValue;
                    if !matches!(raw.CStatus, PDH_CSTATUS_VALID_DATA | PDH_CSTATUS_NEW_DATA)
                        || item.szName.is_null() || raw.FirstValue < 0 {
                        return;
                    }
                    let name = unsafe { item.szName.as_wide() };
                    let value = raw.FirstValue;
                    // Match on instance (including #n), never assume all arrays have the same order.
                    if column == 0 {
                        if value > 0 && value <= u32::MAX as i64 {
                            processes.insert(name.to_vec(), Process { pid: value as u32, ..Default::default() });
                        }
                    } else if let Some(process) = processes.get_mut(name) {
                        match column {
                            1 => process.parent = value as u32,
                            2 => process.started = value,
                            3 => process.ticks = value,
                            _ => process.bytes = value as u64,
                        }
                    }
                },
            )?;
        }
        Some(processes)
    }
}

pub(super) type GpuQuery = Query<1>;

type EngineLoad = (f64, Vec<(u32, f64)>);

#[derive(Default)]
pub(super) struct Engines {
    pub total: f64,
    pub by_pid: HashMap<u32, f64>,
    by_engine: HashMap<String, EngineLoad>,
}

impl Engines {
    pub fn group_usage(&self, owned: &HashSet<u32>) -> f64 {
        self.by_engine.values()
            .map(|(_, rows)| rows.iter().filter(|(pid, _)| owned.contains(pid)).map(|(_, v)| *v).sum::<f64>())
            .fold(0.0, f64::max)
            .min(100.0)
    }

    fn record(&mut self, name: &str, value: f64, include_processes: bool) -> Option<()> {
        // pid_123_luid_0x..._0x..._phys_0_eng_1_engtype_Copy
        let (pid, engine) = name.strip_prefix("pid_")?.split_once("_luid_")?;
        let pid = pid.parse::<u32>().ok()?;
        if !value.is_finite() || value < 0.0 || !engine.contains("_eng_") {
            return None;
        }
        if value > 0.0 {
            let (busy, rows) = self.by_engine.entry(engine.to_owned()).or_default();
            *busy = (*busy + value).min(100.0);
            self.total = self.total.max(*busy);
            if include_processes {
                rows.push((pid, value));
                let usage = self.by_pid.entry(pid).or_default();
                *usage = usage.max(value.min(100.0));
            }
        }
        Some(())
    }
}

impl GpuQuery {
    pub fn open_gpu() -> Option<Self> {
        Self::new([w!(r"\GPU Engine(*)\Utilization Percentage")])
    }

    pub fn engines(&mut self, include_processes: bool) -> Option<Engines> {
        if unsafe { PdhCollectQueryData(self.handle) } != 0 {
            return None;
        }
        let mut engines = Engines::default();
        let mut valid = false;
        read_array(
            |bytes, count, out| unsafe {
                PdhGetFormattedCounterArrayW(self.counters[0], PDH_FMT_DOUBLE, bytes, count, out)
            },
            |item| {
                if matches!(item.FmtValue.CStatus, PDH_CSTATUS_VALID_DATA | PDH_CSTATUS_NEW_DATA)
                    && !item.szName.is_null()
                    && let Ok(name) = String::from_utf16(unsafe { item.szName.as_wide() })
                {
                    let usage = unsafe { item.FmtValue.Anonymous.doubleValue };
                    valid |= engines.record(&name, usage, include_processes).is_some();
                }
            },
        )?;
        valid.then_some(engines)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn busiest_engine_groups_processes_without_adding_independent_engines_or_gpus() {
        let mut gpu = Engines::default();
        let mut compact = Engines::default();
        assert!(gpu.record("broken", 20.0, true).is_none());
        for (name, value) in [
            ("pid_4_luid_A_phys_0_eng_0_engtype_3D", 17.0),
            ("pid_8_luid_A_phys_0_eng_0_engtype_3D", 29.0),
            ("pid_4_luid_A_phys_0_eng_1_engtype_Copy", 35.0),
            ("pid_4_luid_B_phys_0_eng_0_engtype_3D", 13.0),
        ] {
            gpu.record(name, value, true).unwrap();
            compact.record(name, value, false).unwrap();
        }
        assert_eq!(gpu.total, 46.0);
        assert_eq!(compact.total, gpu.total);
        assert!(compact.by_pid.is_empty());
        assert!(compact.by_engine.values().all(|(_, rows)| rows.is_empty()));
        assert_eq!(gpu.by_pid[&4], 35.0);
        assert_eq!(gpu.group_usage(&HashSet::from([4, 8])), 46.0);
        assert_eq!(gpu.group_usage(&HashSet::from([4])), 35.0);
    }
}
