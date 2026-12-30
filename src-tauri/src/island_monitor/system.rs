use std::collections::HashMap;
use std::time::Instant;
use windows::Win32::Foundation::FILETIME;
use windows::Win32::NetworkManagement::IpHelper::{
    FreeMibTable, GetIfTable2Ex, IF_TYPE_SOFTWARE_LOOPBACK, IF_TYPE_TUNNEL, MIB_IF_TABLE2,
    MibIfTableRaw,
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

pub(super) struct Network {
    at: Instant,
    interfaces: HashMap<u64, (u64, u64)>,
}

impl Network {
    pub fn read() -> Option<Self> {
        let mut table: *mut MIB_IF_TABLE2 = std::ptr::null_mut();
        // Raw statistics avoid triggering a synchronous device refresh for every interface.
        unsafe { GetIfTable2Ex(MibIfTableRaw, &mut table) }.ok().ok()?;
        if table.is_null() {
            return None;
        }
        // MIB_IF_TABLE2 ends with a variable-length array owned by the OS.
        let rows = unsafe {
            std::slice::from_raw_parts(
                std::ptr::addr_of!((*table).Table).cast::<windows::Win32::NetworkManagement::IpHelper::MIB_IF_ROW2>(),
                (*table).NumEntries as usize,
            )
        };
        let active = rows.iter().filter(|row| {
            row.OperStatus == IfOperStatusUp && !matches!(row.Type, IF_TYPE_SOFTWARE_LOOPBACK | IF_TYPE_TUNNEL)
        });
        // HardwareInterface bit. Prefer physical NICs so VPNs and virtual switches
        // do not count the same traffic twice. VMs may have only virtual NICs.
        let physical = active.clone().any(|row| row.InterfaceAndOperStatusFlags._bitfield & 1 != 0);
        let interfaces = active
            .filter(|row| !physical || row.InterfaceAndOperStatusFlags._bitfield & 1 != 0)
            .map(|row| (unsafe { row.InterfaceLuid.Value }, (row.InOctets, row.OutOctets)))
            .collect();
        unsafe { FreeMibTable(table.cast()) };
        Some(Self { at: Instant::now(), interfaces })
    }

    pub fn rate(&self, before: &Self) -> Option<super::Rate> {
        let seconds = self.at.saturating_duration_since(before.at).as_secs_f64();
        if seconds <= 0.0 {
            return None;
        }
        let mut down = 0.0;
        let mut up = 0.0;
        for (id, (rx, tx)) in &self.interfaces {
            if let Some((prev_rx, prev_tx)) = before.interfaces.get(id) {
                down += rx.saturating_sub(*prev_rx) as f64;
                up += tx.saturating_sub(*prev_tx) as f64;
            }
        }
        Some(super::Rate { down: down / seconds, up: up / seconds })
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

    #[test]
    fn network_handles_reconnects_new_adapters_and_counter_resets() {
        let at = Instant::now();
        let before = Network {
            at,
            interfaces: HashMap::from([(1, (100, 50)), (2, (500, 700)), (4, (999, 999))]),
        };
        let after = Network {
            at: at + std::time::Duration::from_secs(2),
            interfaces: HashMap::from([(1, (300, 90)), (2, (5, 2)), (3, (500_000, 1_000))]),
        };
        let rate = after.rate(&before).unwrap();
        assert_eq!((rate.down, rate.up), (100.0, 20.0));
    }
}
