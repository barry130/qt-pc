use std::collections::HashMap;
use std::time::Instant;
use windows::Win32::Foundation::FILETIME;
use windows::Win32::NetworkManagement::IpHelper::{
    FreeMibTable, GetIfTable2, IF_TYPE_SOFTWARE_LOOPBACK, IF_TYPE_TUNNEL, MIB_IF_ROW2, MIB_IF_TABLE2,
};
use windows::Win32::NetworkManagement::Ndis::IfOperStatusUp;
use windows::Win32::System::SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX};
use windows::Win32::System::Threading::GetSystemTimes;

#[derive(Clone, Copy)]
pub(super) struct Cpu {
    busy: u64,
    total: u64,
}

impl Cpu {
    pub fn read() -> Option<Self> {
        let mut idle = FILETIME::default();
        let mut kernel = FILETIME::default();
        let mut user = FILETIME::default();
        unsafe { GetSystemTimes(Some(&mut idle), Some(&mut kernel), Some(&mut user)) }.ok()?;
        let ticks = |time: FILETIME| u64::from(time.dwHighDateTime) << 32 | u64::from(time.dwLowDateTime);
        let total = ticks(kernel) + ticks(user);
        Some(Self { busy: total.checked_sub(ticks(idle))?, total })
    }

    pub fn usage(self, before: Self) -> Option<f64> {
        let elapsed = self.total.checked_sub(before.total)?;
        let busy = self.busy.checked_sub(before.busy)?;
        (elapsed > 0).then(|| (busy as f64 * 100.0 / elapsed as f64).min(100.0))
    }
}

pub(super) fn memory() -> Option<super::Memory> {
    let mut info = MEMORYSTATUSEX {
        dwLength: size_of::<MEMORYSTATUSEX>() as u32,
        ..Default::default()
    };
    unsafe { GlobalMemoryStatusEx(&mut info) }.ok()?;
    Some(super::Memory {
        used: info.ullTotalPhys.checked_sub(info.ullAvailPhys)?,
        total: info.ullTotalPhys,
    })
}

// Use the standard NDIS view, like the per-adapter Windows IP statistics.
// Raw miniport counters can stay at zero behind a filter or virtual switch.
#[derive(Clone, Copy)]
struct Traffic {
    hardware: bool,
    rx: u64,
    tx: u64,
}

pub(super) struct Network {
    at: Instant,
    interfaces: HashMap<u64, Traffic>,
}

impl Network {
    pub fn read() -> Option<Self> {
        let mut table: *mut MIB_IF_TABLE2 = std::ptr::null_mut();
        unsafe { GetIfTable2(&mut table) }.ok().ok()?;
        if table.is_null() {
            return None;
        }
        // MIB_IF_TABLE2 ends with a variable-length array owned by the OS.
        let rows = unsafe {
            std::slice::from_raw_parts(
                std::ptr::addr_of!((*table).Table).cast::<MIB_IF_ROW2>(),
                (*table).NumEntries as usize,
            )
        };
        let network = Self::from_rows(rows, Instant::now());
        unsafe { FreeMibTable(table.cast()) };
        Some(network)
    }

    fn from_rows(rows: &[MIB_IF_ROW2], at: Instant) -> Self {
        // MIB_IF_ROW2::InterfaceAndOperStatusFlags. Filters duplicate another
        // adapter's counters and endpoints are not network interfaces.
        const HARDWARE: u8 = 1;
        const FILTER: u8 = 1 << 1;
        const ENDPOINT: u8 = 1 << 7;
        let mut interfaces = HashMap::new();
        for row in rows {
            let flags = row.InterfaceAndOperStatusFlags._bitfield;
            if row.OperStatus != IfOperStatusUp
                || row.Type == IF_TYPE_SOFTWARE_LOOPBACK
                || flags & (FILTER | ENDPOINT) != 0
            {
                continue;
            }
            let id = unsafe { row.InterfaceLuid.Value };
            interfaces.insert(id, Traffic {
                hardware: flags & HARDWARE != 0 && row.Type != IF_TYPE_TUNNEL,
                rx: row.InOctets,
                tx: row.OutOctets,
            });
        }
        Self { at, interfaces }
    }

    pub fn rate(&self, before: &Self) -> Option<super::Rate> {
        let seconds = self.at.saturating_duration_since(before.at).as_secs_f64();
        if seconds <= 0.0 {
            return None;
        }
        let mut hardware = (0_u64, 0_u64);
        let mut virtual_peak = (0_u64, 0_u64);
        let mut comparable = 0;
        for (id, now) in &self.interfaces {
            let Some(prev) = before.interfaces.get(id) else { continue };
            let (Some(rx), Some(tx)) = (now.rx.checked_sub(prev.rx), now.tx.checked_sub(prev.tx)) else {
                continue;
            };
            comparable += 1;
            if now.hardware {
                hardware.0 = hardware.0.saturating_add(rx);
                hardware.1 = hardware.1.saturating_add(tx);
            } else {
                // The same packets may traverse several virtual interfaces.
                virtual_peak.0 = virtual_peak.0.max(rx);
                virtual_peak.1 = virtual_peak.1.max(tx);
            }
        }
        // Don't report an idle link just because a virtual switch stayed up
        // while the active adapter reconnected or reset its counters.
        let changed = comparable != self.interfaces.len() || comparable != before.interfaces.len();
        if comparable == 0 || (changed && hardware == (0, 0) && virtual_peak == (0, 0)) {
            return None;
        }
        // A driver may account for only one direction on the physical adapter.
        let rate = |bytes: u64, fallback: u64| {
            let delta = if bytes > 0 { bytes } else { fallback };
            delta as f64 / seconds
        };
        Some(super::Rate {
            down: rate(hardware.0, virtual_peak.0),
            up: rate(hardware.1, virtual_peak.1),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cpu_uses_deltas_and_rejects_resets() {
        let before = Cpu { busy: 30, total: 80 };
        let after = Cpu { busy: 35, total: 100 };
        assert_eq!(after.usage(before), Some(25.0));
        assert_eq!(before.usage(before), None);
        assert_eq!(before.usage(after), None);
    }

    fn adapter(id: u64, hardware: bool, rx: u64, tx: u64) -> MIB_IF_ROW2 {
        let mut row = MIB_IF_ROW2 {
            OperStatus: IfOperStatusUp,
            InOctets: rx,
            OutOctets: tx,
            ..Default::default()
        };
        row.InterfaceLuid.Value = id;
        row.InterfaceAndOperStatusFlags._bitfield = u8::from(hardware);
        row
    }

    fn rates(before: &[MIB_IF_ROW2], after: &[MIB_IF_ROW2]) -> Option<(f64, f64)> {
        let at = Instant::now();
        let baseline = Network::from_rows(before, at);
        let next = Network::from_rows(after, at + std::time::Duration::from_secs(2));
        next.rate(&baseline).map(|rate| (rate.down, rate.up))
    }

    #[test]
    fn rates_use_measured_time_even_when_the_poll_is_late() {
        let start = Instant::now();
        let before = Network::from_rows(&[adapter(1, true, 500, 100)], start);
        let after = Network::from_rows(
            &[adapter(1, true, 3000, 725)],
            start + std::time::Duration::from_millis(1250),
        );
        let rate = after.rate(&before).unwrap();
        assert_eq!((rate.down, rate.up), (2000.0, 500.0));
    }

    #[test]
    fn network_handles_reconnects_new_adapters_and_counter_resets() {
        let before = [adapter(1, true, 100, 50), adapter(2, true, 500, 700), adapter(4, true, 999, 999)];
        let after = [adapter(1, true, 300, 90), adapter(2, true, 5, 2), adapter(3, true, 500_000, 1_000)];
        assert_eq!(rates(&before, &after), Some((100.0, 20.0)));
        assert_eq!(rates(&before, &before), Some((0.0, 0.0)));
        assert_eq!(rates(&[], &after), None);
        assert_eq!(rates(&before, &[]), None);
        assert_eq!(rates(&before, &after[1..]), None);
    }

    #[test]
    fn network_waits_for_a_new_baseline_when_only_an_idle_switch_remains() {
        let before = [adapter(1, true, 500, 300), adapter(2, false, 0, 0)];
        let after = [adapter(3, true, 600, 350), before[1]];
        assert_eq!(rates(&before, &after), None);
        assert_eq!(rates(&before, &before[1..]), None);
        assert_eq!(rates(&before, &[adapter(1, true, 0, 0), before[1]]), None);
        assert_eq!(rates(&after, &after), Some((0.0, 0.0)));
    }

    #[test]
    fn network_uses_virtual_traffic_when_hardware_is_idle_without_double_counting() {
        let before = [adapter(1, true, 500, 0), adapter(2, false, 40, 10), adapter(3, false, 0, 0)];
        let mut after = [adapter(1, true, 500, 0), adapter(2, false, 240, 50), adapter(3, false, 150, 30)];
        assert_eq!(rates(&before, &after), Some((100.0, 20.0)));
        after[0].InOctets += 220;
        assert_eq!(rates(&before, &after), Some((110.0, 20.0)));
        after[0].OutOctets += 60;
        assert_eq!(rates(&before, &after), Some((110.0, 30.0)));
    }

    #[test]
    fn network_only_counts_connected_adapters_once() {
        let mut rows = [adapter(1, true, 10, 5), adapter(2, true, 100, 30),
            adapter(3, false, 0, 0), adapter(4, false, 0, 0), adapter(5, true, 0, 0)];
        rows[2].Type = IF_TYPE_SOFTWARE_LOOPBACK;
        rows[3].InterfaceAndOperStatusFlags._bitfield = 1 << 1;
        rows[4].OperStatus = windows::Win32::NetworkManagement::Ndis::IfOperStatusDown;
        let mut after = rows;
        for row in &mut after {
            row.InOctets += 1024;
            row.OutOctets += 512;
        }
        assert_eq!(rates(&rows, &after), Some((1024.0, 512.0)));
        assert_eq!(rates(&rows[2..], &after[2..]), None);
    }
}
