//! 实时 PCM 采样出口（live_subtitles / 播放识曲共用订阅，DESIGN §7.4 渲染线程约束）。
//!
//! 与 SpectrumTap 同一条线程约定：所有 push 都发生在**音频渲染线程**
//!（DspSource::next），绝不允许阻塞或无界加锁 —— 出声卡欠载比丢样本严重。
//! 实现：Mutex<TapBuf> + 写端 try_lock（与 fx.rs 模块注释声明的
//! “渲染线程一律 try_read/try_lock”先例一致）。拿不到锁就丢这一帧并计数，
//! 缓冲满时丢**最旧**样本（读者永远追实时，积压旧音频只会增加字幕延迟）。
//!
//! 一致性协议（队列自带 epoch/rate 戳）：缓冲里的样本始终绑定同一个
//! (epoch, rate)。任何一侧（push / drain）在**锁内**发现队列戳与当前期望值
//!（AtomicU64 epoch / AtomicU32 rate）不一致，就先整体丢弃过期样本再继续 ——
//! set_rate 原子写期望、reset 只推进 epoch（拿不到锁也生效），旧队列必然在
//! 下一次拿到锁的访问里被对账清空，绝不出现“跨采样率混合窗口”或
//! “旧 epoch 样本被新 epoch 消费”。
//!
//! 生命周期：只有订阅方（live_subtitles 会话 / 识曲采样）在管理线程
//! subscribe 时才注册进 AudioFx，注销即卸下并关闭 —— 没有显式订阅就
//! 不存在采样路径。会话跨曲目/换源存活：tap 挂在 AudioFx（DspSource
//! 每块边界重新快照），新挂载的流继续喂同一个出口。

use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

/// 环形上限：最坏采样率 48 kHz × 30 秒（单声道 f32 ≈ 5.5 MB）。
/// 会话工作线程持续排空，正常积压远小于它；这个上限只是推理卡住时的
/// 兜底背压 —— 超限丢最旧样本，渲染线程永不因此等待。
pub const PCM_TAP_CAPACITY: usize = 48_000 * 30;

/// 队列体：样本与 (epoch, rate) 戳绑定，见模块注释的一致性协议。
struct TapBuf {
    samples: VecDeque<f32>,
    epoch: u64,
    rate: u32,
}

/// 活跃播放链的 PCM 出口。写端 = 渲染线程，读端 = 订阅方工作线程。
pub struct PcmTap {
    buf: Mutex<TapBuf>,
    draining: Mutex<VecDeque<f32>>,
    capacity: usize,
    /// 期望采样率（Hz），DspSource::refresh_span 写入；0 = 还没见到样本
    rate: AtomicU32,
    closed: AtomicBool,
    /// 写端累计推入的帧数（含被挤掉的）：会话时间轴的推进依据
    pushed: AtomicU64,
    /// 缓冲满被挤掉的最旧帧数（背压发生量）
    dropped: AtomicU64,
    /// try_lock 失败丢掉的最新帧数（与读者短暂碰撞的损耗）
    missed: AtomicU64,
    /// 期望流代际：seek/换轨时推进（reset）。锁内对账保证旧队列被丢弃。
    epoch: AtomicU64,
}

impl PcmTap {
    pub fn new() -> Arc<Self> {
        Self::with_capacity(PCM_TAP_CAPACITY)
    }

    /// 测试/调参入口：生产一律用 PcmTap::new()。
    pub fn with_capacity(capacity: usize) -> Arc<Self> {
        let capacity = capacity.max(1);
        Arc::new(Self {
            // 完整预分配逻辑容量：入队路径永不扩容（扩容 = 渲染线程分配大块内存）。
            // 双缓冲在会话开启时预分配，复制数据时不占用写端锁。
            buf: Mutex::new(TapBuf {
                samples: VecDeque::with_capacity(capacity),
                epoch: 0,
                rate: 0,
            }),
            draining: Mutex::new(VecDeque::with_capacity(capacity)),
            capacity,
            rate: AtomicU32::new(0),
            closed: AtomicBool::new(false),
            pushed: AtomicU64::new(0),
            dropped: AtomicU64::new(0),
            missed: AtomicU64::new(0),
            epoch: AtomicU64::new(0),
        })
    }

    /// 渲染线程写入一个单声道帧。永不阻塞：try_lock 失败按丢失计数。
    /// 非 finite 的样本按 0 处理，避免异常解码值传进识别窗口。
    pub fn push(&self, sample: f32) {
        if self.closed.load(Ordering::Relaxed) {
            // 会话已关闭：不再入队（关闭后渲染线程可能还有一两个在途块）
            return;
        }
        let sample = if sample.is_finite() { sample } else { 0.0 };
        match self.buf.try_lock() {
            Ok(mut buf) => {
                self.reconcile(&mut buf);
                if buf.samples.len() >= self.capacity {
                    // 满了：丢最旧。读者追实时，留新丢旧让字幕尽量贴近当前播放。
                    buf.samples.pop_front();
                    self.dropped.fetch_add(1, Ordering::Relaxed);
                }
                buf.samples.push_back(sample);
                self.pushed.fetch_add(1, Ordering::Relaxed);
            }
            Err(_) => {
                self.missed.fetch_add(1, Ordering::Relaxed);
            },
        }
    }

    /// 锁内对账：队列戳与期望 (epoch, rate) 不一致 → 整体丢弃过期样本并推进戳。
    /// 这是消除 set_rate/reset 与队列内容竞态的核心：期望值总是先原子更新,
    /// 下一次拿到锁的访问（无论 push 还是 drain）必然清掉过期样本。
    fn reconcile(&self, buf: &mut TapBuf) {
        let epoch = self.epoch.load(Ordering::Acquire);
        let rate = self.rate.load(Ordering::Relaxed);
        if buf.epoch != epoch {
            buf.samples.clear();
            buf.epoch = epoch;
            buf.rate = rate;
        } else if buf.rate != rate {
            buf.samples.clear();
            buf.rate = rate;
        }
    }

    /// 订阅方工作线程批量取走当前全部积压样本，返回**本批的 (采样率, epoch)**
    /// —— 与队列同锁读出，批内一致；消费方据此建重采样器并对齐 epoch。
    /// 锁被写端短暂占用时返回 None，下一轮再试（渲染线程 push 一次只拿锁
    /// 极短，不会持续饿死）。
    pub fn drain_into(&self, out: &mut Vec<f32>) -> Option<(u32, u64)> {
        let mut draining = self.draining.try_lock().ok()?;
        let format = {
            let mut buf = self.buf.try_lock().ok()?;
            self.reconcile(&mut buf);
            std::mem::swap(&mut buf.samples, &mut *draining);
            (buf.rate, buf.epoch)
        };
        out.extend(draining.drain(..));
        Some(format)
    }

    /// 期望采样率（Hz），0 = 未知。
    pub fn sample_rate(&self) -> u32 {
        self.rate.load(Ordering::Relaxed)
    }

    /// DspSource::refresh_span 每块调用：跟随解码器采样率（只写期望值；
    /// 队列里旧率样本由锁内对账清掉，绝不混窗）。
    pub fn set_rate(&self, rate: u32) {
        self.rate.store(rate, Ordering::Relaxed);
    }

    /// epoch 推进：seek/换轨时由引擎线程经 AudioFx::reset_pcm_taps 调用。
    /// 只原子推进期望 epoch —— 队列内容的清空交给下一次拿到锁的对账,
    /// 不存在“reset 没抢到锁导致旧 epoch 队列被新 epoch 消费”的窗口。
    pub fn reset(&self) {
        self.epoch.fetch_add(1, Ordering::Release);
    }

    /// 当前期望 epoch（推理返回后用它复核是否已 seek/换轨）。
    pub fn epoch(&self) -> u64 {
        self.epoch.load(Ordering::Acquire)
    }

    /// 会话结束：唤醒/让读者感知停机（is_closed + drain 空即可退出）。
    pub fn close(&self) {
        self.closed.store(true, Ordering::Relaxed);
    }

    pub fn is_closed(&self) -> bool {
        self.closed.load(Ordering::Relaxed)
    }

    /// 写端累计推入帧数（时间轴推进量，含被挤掉的）。
    pub fn pushed(&self) -> u64 {
        self.pushed.load(Ordering::Relaxed)
    }

    /// 因缓冲满被挤掉的最旧帧数。
    pub fn dropped(&self) -> u64 {
        self.dropped.load(Ordering::Relaxed)
    }

    /// 因写端短暂拿不到锁而丢掉的新帧数。
    pub fn missed(&self) -> u64 {
        self.missed.load(Ordering::Relaxed)
    }

    pub fn capacity(&self) -> usize {
        self.capacity
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn copying_drained_audio_does_not_lock_out_new_samples() {
        let tap = PcmTap::with_capacity(16);
        let copying = tap.draining.lock().unwrap();
        for index in 0..16 { tap.push(index as f32); }
        assert_eq!(tap.missed(), 0);
        drop(copying);
        let mut samples = Vec::new();
        tap.drain_into(&mut samples).unwrap();
        assert_eq!(samples, (0..16).map(|index| index as f32).collect::<Vec<_>>());
    }

    #[test]
    fn swapping_drain_buffers_keeps_capacity_and_format_boundaries() {
        let tap = PcmTap::with_capacity(8);
        for round in 0..4 {
            tap.set_rate(if round % 2 == 0 { 44100 } else { 48000 });
            tap.reset();
            for index in 0..8 { tap.push((round * 8 + index) as f32); }
            let mut samples = Vec::new();
            assert_eq!(tap.drain_into(&mut samples), Some((tap.sample_rate(), tap.epoch())));
            assert_eq!(samples, (round * 8..round * 8 + 8).map(|value| value as f32).collect::<Vec<_>>());
            assert!(tap.buf.lock().unwrap().samples.capacity() >= 8);
            assert!(tap.draining.lock().unwrap().capacity() >= 8);
            assert_eq!(tap.missed(), 0);
        }
    }

    #[test]
    fn drain_preserves_push_order() {
        let tap = PcmTap::with_capacity(64);
        for i in 0..10 {
            tap.push(i as f32 * 0.1);
        }
        let mut drained = Vec::new();
        assert_eq!(tap.drain_into(&mut drained), Some((0, 0)));
        assert_eq!(
            drained,
            (0..10).map(|i| i as f32 * 0.1).collect::<Vec<_>>(),
            "顺序必须保持"
        );
        // 再 drain 应为空：样本只被消费一次
        let mut again = Vec::new();
        assert_eq!(tap.drain_into(&mut again), Some((0, 0)));
        assert!(again.is_empty());
        assert_eq!(tap.pushed(), 10);
        assert_eq!(tap.dropped(), 0);
        assert_eq!(tap.missed(), 0);
    }

    #[test]
    fn overflow_drops_oldest_and_counts() {
        let tap = PcmTap::with_capacity(8);
        for i in 0..12 {
            tap.push(i as f32);
        }
        let mut drained = Vec::new();
        assert!(tap.drain_into(&mut drained).is_some());
        assert_eq!(
            drained,
            (4..12).map(|i| i as f32).collect::<Vec<_>>(),
            "满时丢最旧，保留最新"
        );
        assert_eq!(tap.pushed(), 12);
        assert_eq!(tap.dropped(), 4, "4 个最旧样本被挤掉");
    }

    #[test]
    fn non_finite_samples_are_sanitized() {
        let tap = PcmTap::with_capacity(16);
        tap.push(f32::NAN);
        tap.push(f32::INFINITY);
        tap.push(0.25);
        let mut drained = Vec::new();
        assert!(tap.drain_into(&mut drained).is_some());
        assert_eq!(drained, vec![0.0, 0.0, 0.25], "异常值按 0 处理，不外溢");
    }

    /// 跨采样率回归（lead 审阅点）：set_rate 原子写期望值后，队列里的
    /// 旧率样本必须在下一个 push/drain 被整体丢弃，绝不混窗。
    #[test]
    fn rate_change_never_mixes_old_rate_samples() {
        let tap = PcmTap::with_capacity(64);
        tap.set_rate(44_100);
        for i in 0..3 {
            tap.push(i as f32);
        }
        tap.set_rate(48_000); // 换源：采样率变化（无 epoch 推进）
        tap.push(3.0);
        tap.push(4.0);
        let mut drained = Vec::new();
        assert_eq!(
            tap.drain_into(&mut drained),
            Some((48_000, 0)),
            "drain 返回批内一致的新采样率"
        );
        assert_eq!(
            drained, vec![3.0, 4.0],
            "44.1k 的旧样本被丢弃，不与 48k 混窗"
        );
        // 消费侧同样对账：push 后再换 rate，drain 拿到的是空批 + 新率
        tap.push(5.0);
        tap.set_rate(16_000);
        let mut again = Vec::new();
        assert_eq!(tap.drain_into(&mut again), Some((16_000, 0)));
        assert!(again.is_empty(), "drain 侧同样清掉过期样本");
    }

    /// epoch 竞态回归（lead 审阅点）：reset 拿不到锁也必须生效 —— 旧队列
    /// 在下一次拿到锁的访问里被对账整体作废，绝不被新 epoch 消费。
    #[test]
    fn reset_advances_epoch_and_stale_queue_is_never_consumed() {
        let tap = PcmTap::with_capacity(16);
        tap.set_rate(44_100);
        tap.push(0.5);
        tap.push(0.25);
        let epoch = tap.epoch();
        // 读者拿住锁不放时 reset：epoch++ 不依赖锁，必然生效
        let holding = tap.buf.try_lock().unwrap();
        tap.reset();
        drop(holding);
        assert_eq!(tap.epoch(), epoch + 1, "epoch 必须推进");
        tap.push(0.75); // 新 epoch 样本：锁内对账先清掉旧 epoch 的 0.5/0.25
        let mut drained = Vec::new();
        assert_eq!(tap.drain_into(&mut drained), Some((44_100, epoch + 1)));
        assert_eq!(
            drained, vec![0.75],
            "旧 epoch 样本被丢弃，新 epoch 样本保留"
        );
        tap.close();
        tap.push(0.9);
        let mut after = Vec::new();
        assert!(tap.drain_into(&mut after).is_some());
        assert!(after.is_empty(), "关闭后的 push 不入队");
        assert_eq!(tap.pushed(), 3, "关闭后的 push 不计入时间轴");
    }

    #[test]
    fn close_and_rate_roundtrip() {
        let tap = PcmTap::with_capacity(16);
        assert_eq!(tap.sample_rate(), 0, "初始采样率未知");
        tap.set_rate(44_100);
        assert_eq!(tap.sample_rate(), 44_100);
        assert!(!tap.is_closed());
        tap.close();
        assert!(tap.is_closed());
    }

    #[test]
    fn writer_never_blocks_on_reader_holding_the_lock() {
        let tap = PcmTap::with_capacity(1 << 16);
        // 读者拿住锁不放，渲染线程 push 仍然立即返回（try_lock 语义）。
        let buf = tap.buf.try_lock().unwrap();
        let started = std::time::Instant::now();
        for i in 0..10_000 {
            tap.push(i as f32);
        }
        assert!(
            started.elapsed() < std::time::Duration::from_secs(1),
            "push 在读者持锁时绝不能阻塞"
        );
        drop(buf);
        assert_eq!(tap.missed(), 10_000, "全部按 lost 计数");
        let mut drained = Vec::new();
        let _ = tap.drain_into(&mut drained);
        assert!(drained.is_empty());
    }
}
