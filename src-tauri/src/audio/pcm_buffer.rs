//! 解码 IO 与声卡实时回调线程解耦环形缓冲（P2 稳定性核心）。
//!
//! 设计目标：
//! 1. **实时线程零阻塞**：在硬件音频回调（`is_in_realtime_callback() == true`）内，
//!    绝不等锁、绝不触发文件/网络 IO 或 Symphonia 重型帧解码；若弱网/磁盘抖动导致缓冲见底，
//!    立即按整帧进入平滑静音欠载态并滞后恢复（~50ms 水位），杜绝卡死与破音。
//! 2. **进度与 DSP 零污染**：欠载帧标记 `mark_realtime_underrun()`，下游 `DspSource`、
//!    `TrackedSource`、`SourceRate`、`DeviceSource` 原地冻结滤波器历史与播放计步，
//!    恢复后从断点样本无缝续播。
//! 3. **离线测试逐位恒等**：非实时回调上下文（`is_in_realtime_callback() == false`）
//!    通过条件变量同步等待后台解码线程，与原始解码器保持 0-ULP 逐位一致。

use std::sync::{Arc, Condvar, Mutex};
use std::thread::{self, JoinHandle};
use std::time::Duration;

use rodio::source::SeekError;
use rodio::{ChannelCount, SampleRate, Source};

use super::device_source::{
    clear_realtime_underrun, is_in_realtime_callback, mark_realtime_underrun,
};

/// 后台单次无锁解码批大小（帧）。256 帧立体声仅 2 KB（48kHz 下 ~5.3ms），锁内 `memcpy` < 100 ns。
const DECODE_CHUNK_FRAMES: usize = 256;
/// 消费者私有无锁读缓存大小（帧）。99.6% 的 `Iterator::next` 无需触碰共享互斥锁。
const READ_CACHE_FRAMES: usize = 256;
/// 实时欠载恢复时的微淡入帧数（48kHz 下约 1.33 ms），消除恢复瞬间的波形阶跃咔哒声。
const RESUME_FADE_FRAMES: usize = 64;
/// `try_seek` 等待后台线程响应的超时上限，避免极端死锁挂起控制面。
const SEEK_WAIT_TIMEOUT: Duration = Duration::from_secs(5);

/// 定长帧对齐环形缓冲区（播放稳态零堆分配）。
struct PcmRing {
    buf: Vec<f32>,
    capacity_frames: usize,
    channels: usize,
    read_frame: usize,
    write_frame: usize,
    avail_frames: usize,
}

impl PcmRing {
    fn new(channels: usize, capacity_frames: usize) -> Self {
        let ch = channels.max(1);
        let cap = capacity_frames.max(DECODE_CHUNK_FRAMES * 2);
        Self {
            buf: vec![0.0; cap * ch],
            capacity_frames: cap,
            channels: ch,
            read_frame: 0,
            write_frame: 0,
            avail_frames: 0,
        }
    }

    #[inline]
    fn clear(&mut self) {
        self.read_frame = 0;
        self.write_frame = 0;
        self.avail_frames = 0;
    }

    fn reconfigure(&mut self, channels: usize, capacity_frames: usize) {
        let ch = channels.max(1);
        let cap = capacity_frames.max(DECODE_CHUNK_FRAMES * 2);
        let total = cap * ch;
        if self.buf.len() != total {
            self.buf.resize(total, 0.0);
        }
        self.capacity_frames = cap;
        self.channels = ch;
        self.clear();
    }

    #[inline]
    fn free_frames(&self) -> usize {
        self.capacity_frames.saturating_sub(self.avail_frames)
    }

    /// 推入整数帧样本（`samples.len()` 须为 `self.channels` 的整数倍）。返回实际写入帧数。
    fn push_frames(&mut self, samples: &[f32]) -> usize {
        let ch = self.channels;
        let incoming_frames = (samples.len() / ch).min(self.free_frames());
        if incoming_frames == 0 {
            return 0;
        }
        let first_frames = incoming_frames.min(self.capacity_frames - self.write_frame);
        let first_samples = first_frames * ch;
        let dst_start = self.write_frame * ch;
        self.buf[dst_start..dst_start + first_samples].copy_from_slice(&samples[..first_samples]);

        let second_frames = incoming_frames - first_frames;
        if second_frames > 0 {
            let second_samples = second_frames * ch;
            self.buf[..second_samples]
                .copy_from_slice(&samples[first_samples..first_samples + second_samples]);
        }

        self.write_frame = (self.write_frame + incoming_frames) % self.capacity_frames;
        self.avail_frames += incoming_frames;
        incoming_frames
    }

    /// 弹出最多 `max_frames` 帧到 `dst`（`dst` 容量至少 `max_frames * self.channels`）。
    /// 返回实际弹出的帧数。
    fn pop_frames(&mut self, dst: &mut [f32], max_frames: usize) -> usize {
        let ch = self.channels;
        let take_frames = max_frames.min(self.avail_frames).min(dst.len() / ch);
        if take_frames == 0 {
            return 0;
        }
        let first_frames = take_frames.min(self.capacity_frames - self.read_frame);
        let first_samples = first_frames * ch;
        let src_start = self.read_frame * ch;
        dst[..first_samples].copy_from_slice(&self.buf[src_start..src_start + first_samples]);

        let second_frames = take_frames - first_frames;
        if second_frames > 0 {
            let second_samples = second_frames * ch;
            dst[first_samples..first_samples + second_samples]
                .copy_from_slice(&self.buf[..second_samples]);
        }

        self.read_frame = (self.read_frame + take_frames) % self.capacity_frames;
        self.avail_frames -= take_frames;
        take_frames
    }
}

struct SeekRequest {
    id: u64,
    pos: Duration,
    prefill_sync: bool,
}

struct SharedState {
    ring: PcmRing,
    channels: ChannelCount,
    sample_rate: SampleRate,
    total_duration: Option<Duration>,
    eof: bool,
    stop: bool,
    format_transition: bool,
    generation: u64,
    prefill_target_frames: usize,
    prefill_done: bool,
    pending_seek: Option<SeekRequest>,
    completed_seek: Option<(u64, Result<(), SeekError>)>,
}

struct BufferShared {
    state: Mutex<SharedState>,
    can_produce: Condvar,
    can_consume: Condvar,
    seek_cv: Condvar,
}

#[inline]
fn ring_frames_for_rate(rate: u32) -> usize {
    // 固定缓冲约 3 秒 PCM，覆盖短时网络抖动与系统调度尖峰（48kHz 下约 144,000 帧 ≈ 1.1 MB）。
    (rate as usize).saturating_mul(3).clamp(32_768, 524_288)
}

#[inline]
fn prefill_frames_for_rate(rate: u32) -> usize {
    // 初始加载预填约 200 ms（48kHz 下 9,600 帧），保证首包挂载即播零欠载。
    ((rate as usize) / 5).clamp(1_024, 16_384)
}

#[inline]
fn hysteresis_frames_for_rate(rate: u32) -> usize {
    // 欠载恢复滞后水位约 50 ms（48kHz 下 2,400 帧），避免临界点反复断续。
    ((rate as usize) / 20).clamp(256, 4_096)
}

/// 从上游 `inner` 读取最多 `max_frames` 个完整帧到 `scratch`。
/// 返回 `(实际读取帧数, 是否检测到流内声道/采样率变更并暂存了首样本, 是否到达 EOF)`。
fn decode_frames_batch(
    inner: &mut Box<dyn Source + Send>,
    expected_ch: ChannelCount,
    expected_rate: SampleRate,
    max_frames: usize,
    scratch: &mut Vec<f32>,
    stashed_first: &mut Option<(f32, ChannelCount, SampleRate)>,
) -> (usize, bool, bool) {
    let ch_count = usize::from(expected_ch.get()).max(1);
    scratch.clear();
    scratch.reserve(max_frames * ch_count);

    let mut frames = 0usize;
    while frames < max_frames {
        let first = if let Some((sample, ch, rate)) = stashed_first.take() {
            if ch != expected_ch || rate != expected_rate {
                *stashed_first = Some((sample, ch, rate));
                return (frames, true, false);
            }
            sample
        } else {
            let last_fmt = (inner.current_span_len() == Some(1))
                .then(|| (inner.channels(), inner.sample_rate()));
            let Some(sample) = inner.next() else {
                return (frames, false, true);
            };
            let (actual_ch, actual_rate) =
                last_fmt.unwrap_or_else(|| (inner.channels(), inner.sample_rate()));
            if actual_ch != expected_ch || actual_rate != expected_rate {
                *stashed_first = Some((sample, actual_ch, actual_rate));
                return (frames, true, false);
            }
            sample
        };

        scratch.push(first);
        for _ in 1..ch_count {
            // 同一交织帧内的其余声道：若上游异常提前截断，用 0.0 补齐整帧，严防奇偶声道错位。
            let sample = inner.next().unwrap_or(0.0);
            scratch.push(sample);
        }
        frames += 1;
    }

    (frames, false, false)
}

fn decoder_worker_loop(mut inner: Box<dyn Source + Send>, shared: Arc<BufferShared>) {
    let mut scratch = Vec::with_capacity(DECODE_CHUNK_FRAMES * 2);
    let mut stashed_first: Option<(f32, ChannelCount, SampleRate)> = None;

    loop {
        enum Action {
            Stop,
            Seek(SeekRequest, u64),
            SwitchFormat(ChannelCount, SampleRate, u64),
            Decode {
                ch: ChannelCount,
                rate: SampleRate,
                frames_to_read: usize,
                generation: u64,
            },
        }

        let action = {
            let mut guard = shared.state.lock().unwrap_or_else(|e| e.into_inner());
            loop {
                if guard.stop {
                    break Action::Stop;
                }
                if let Some(req) = guard.pending_seek.take() {
                    let generation = guard.generation;
                    break Action::Seek(req, generation);
                }
                if guard.format_transition {
                    if guard.ring.avail_frames == 0 {
                        if let Some((_, new_ch, new_rate)) = stashed_first {
                            let generation = guard.generation;
                            break Action::SwitchFormat(new_ch, new_rate, generation);
                        }
                        guard.format_transition = false;
                    } else {
                        guard = shared
                            .can_produce
                            .wait(guard)
                            .unwrap_or_else(|e| e.into_inner());
                        continue;
                    }
                }
                let free = guard.ring.free_frames();
                if !guard.eof && free > 0 {
                    let batch = free.min(DECODE_CHUNK_FRAMES);
                    break Action::Decode {
                        ch: guard.channels,
                        rate: guard.sample_rate,
                        frames_to_read: batch,
                        generation: guard.generation,
                    };
                }
                if !guard.prefill_done {
                    guard.prefill_done = true;
                    shared.can_consume.notify_all();
                }
                guard = shared
                    .can_produce
                    .wait(guard)
                    .unwrap_or_else(|e| e.into_inner());
            }
        };

        match action {
            Action::Stop => return,
            Action::SwitchFormat(new_ch, new_rate, generation) => {
                let mut guard = shared.state.lock().unwrap_or_else(|e| e.into_inner());
                if guard.stop {
                    return;
                }
                if guard.generation == generation && guard.ring.avail_frames == 0 {
                    guard.channels = new_ch;
                    guard.sample_rate = new_rate;
                    let cap = ring_frames_for_rate(new_rate.get());
                    guard.ring.reconfigure(usize::from(new_ch.get()), cap);
                    guard.prefill_target_frames = prefill_frames_for_rate(new_rate.get());
                    guard.format_transition = false;
                    shared.can_consume.notify_all();
                }
            }
            Action::Seek(req, generation) => {
                // 在锁外执行真实解码器 Seek，绝不阻塞实时线程的 try_lock。
                stashed_first = None;
                let seek_res = inner.try_seek(req.pos);
                let new_ch = inner.channels();
                let new_rate = inner.sample_rate();
                let new_dur = inner.total_duration();

                let mut prefill_eof = false;
                let mut prefill_fmt_change = false;
                if seek_res.is_ok() && req.prefill_sync {
                    let prefill_target =
                        prefill_frames_for_rate(new_rate.get()).min(DECODE_CHUNK_FRAMES * 4);
                    let (_, fmt_changed, reached_eof) = decode_frames_batch(
                        &mut inner,
                        new_ch,
                        new_rate,
                        prefill_target,
                        &mut scratch,
                        &mut stashed_first,
                    );
                    prefill_eof = reached_eof;
                    prefill_fmt_change = fmt_changed;
                } else {
                    scratch.clear();
                }

                let mut guard = shared.state.lock().unwrap_or_else(|e| e.into_inner());
                if guard.stop {
                    return;
                }
                if guard.generation == generation {
                    if seek_res.is_ok() {
                        if guard.channels != new_ch || guard.sample_rate != new_rate {
                            guard.channels = new_ch;
                            guard.sample_rate = new_rate;
                            guard.ring.reconfigure(
                                usize::from(new_ch.get()),
                                ring_frames_for_rate(new_rate.get()),
                            );
                        } else {
                            guard.ring.clear();
                        }
                        guard.total_duration = new_dur;
                        guard.format_transition = prefill_fmt_change;
                        if !scratch.is_empty() {
                            guard.ring.push_frames(&scratch);
                        }
                        guard.eof = prefill_eof;
                    }
                    guard.completed_seek = Some((req.id, seek_res));
                    shared.seek_cv.notify_all();
                    shared.can_consume.notify_all();
                } else {
                    // 期间已有更新的 Seek 请求到达，直接通报旧请求已被取代并继续处理最新请求。
                    guard.completed_seek = Some((req.id, seek_res));
                    shared.seek_cv.notify_all();
                }
            }
            Action::Decode {
                ch,
                rate,
                frames_to_read,
                generation,
            } => {
                let (decoded_frames, fmt_changed, reached_eof) = decode_frames_batch(
                    &mut inner,
                    ch,
                    rate,
                    frames_to_read,
                    &mut scratch,
                    &mut stashed_first,
                );

                let mut guard = shared.state.lock().unwrap_or_else(|e| e.into_inner());
                if guard.stop {
                    return;
                }
                if guard.generation != generation {
                    // 解码期间发生了新 Seek，丢弃旧世代残余样本。
                    stashed_first = None;
                    continue;
                }
                if decoded_frames > 0 {
                    guard.ring.push_frames(&scratch);
                }
                if fmt_changed {
                    guard.format_transition = true;
                }
                if reached_eof {
                    guard.eof = true;
                }
                if !guard.prefill_done
                    && (guard.ring.avail_frames >= guard.prefill_target_frames
                        || guard.eof
                        || guard.format_transition)
                {
                    guard.prefill_done = true;
                }
                shared.can_consume.notify_all();
            }
        }
    }
}

/// 异步预解码环形缓冲包装器。
pub(crate) struct PcmBufferSource {
    shared: Arc<BufferShared>,
    worker: Option<JoinHandle<()>>,
    channels: ChannelCount,
    sample_rate: SampleRate,
    total_duration: Option<Duration>,
    read_cache: Vec<f32>,
    cache_pos: usize,
    cache_len: usize,
    underrun_active: bool,
    underrun_frame_rem: usize,
    resume_fade_frame: usize,
    resume_frame_ch: usize,
    resume_hysteresis_frames: usize,
    next_seek_id: u64,
}

impl PcmBufferSource {
    /// 启动后台解码线程并预填首块 PCM 缓冲（在阻塞加载 worker 中调用）。
    pub(crate) fn new(inner: Box<dyn Source + Send>) -> Self {
        let channels = inner.channels();
        let sample_rate = inner.sample_rate();
        let total_duration = inner.total_duration();
        let ch_usize = usize::from(channels.get()).max(1);
        let rate_u32 = sample_rate.get();
        let ring_cap = ring_frames_for_rate(rate_u32);
        let prefill_target = prefill_frames_for_rate(rate_u32);
        let hysteresis = hysteresis_frames_for_rate(rate_u32);

        let shared = Arc::new(BufferShared {
            state: Mutex::new(SharedState {
                ring: PcmRing::new(ch_usize, ring_cap),
                channels,
                sample_rate,
                total_duration,
                eof: false,
                stop: false,
                format_transition: false,
                generation: 0,
                prefill_target_frames: prefill_target,
                prefill_done: false,
                pending_seek: None,
                completed_seek: None,
            }),
            can_produce: Condvar::new(),
            can_consume: Condvar::new(),
            seek_cv: Condvar::new(),
        });

        let worker_shared = Arc::clone(&shared);
        let worker = thread::Builder::new()
            .name("qt-pcm-decode".into())
            .spawn(move || decoder_worker_loop(inner, worker_shared))
            .ok();

        // 若线程创建成功且当前不在声卡回调内，等待首批约 200ms 缓冲就绪再挂载。
        if worker.is_some() && !is_in_realtime_callback() {
            let mut guard = shared.state.lock().unwrap_or_else(|e| e.into_inner());
            while !guard.prefill_done && !guard.eof {
                let (next_guard, timeout) = shared
                    .can_consume
                    .wait_timeout(guard, Duration::from_millis(1500))
                    .unwrap_or_else(|e| e.into_inner());
                guard = next_guard;
                if timeout.timed_out() {
                    break;
                }
            }
        }

        Self {
            shared,
            worker,
            channels,
            sample_rate,
            total_duration,
            read_cache: vec![0.0; READ_CACHE_FRAMES * ch_usize],
            cache_pos: 0,
            cache_len: 0,
            underrun_active: false,
            underrun_frame_rem: 0,
            resume_fade_frame: RESUME_FADE_FRAMES,
            resume_frame_ch: 0,
            resume_hysteresis_frames: hysteresis,
            next_seek_id: 0,
        }
    }

    #[inline]
    fn apply_format(
        &mut self,
        channels: ChannelCount,
        sample_rate: SampleRate,
        total_duration: Option<Duration>,
    ) {
        if channels != self.channels || sample_rate != self.sample_rate {
            self.channels = channels;
            self.sample_rate = sample_rate;
            let ch_usize = usize::from(self.channels.get()).max(1);
            if self.read_cache.len() != READ_CACHE_FRAMES * ch_usize {
                self.read_cache.resize(READ_CACHE_FRAMES * ch_usize, 0.0);
            }
            self.resume_hysteresis_frames = hysteresis_frames_for_rate(self.sample_rate.get());
        }
        self.total_duration = total_duration;
    }

    /// 实时回调路径补仓：使用 `try_lock` 保证绝对零阻塞；缓冲不足时进入整帧静音欠载。
    fn refill_cache_realtime(&mut self) -> Option<bool> {
        enum RealtimeOutcome {
            Eof(ChannelCount, SampleRate, Option<Duration>),
            Underrun(ChannelCount, SampleRate, Option<Duration>),
            Popped {
                channels: ChannelCount,
                sample_rate: SampleRate,
                total_duration: Option<Duration>,
                popped_frames: usize,
            },
        }

        let outcome = {
            let Ok(mut guard) = self.shared.state.try_lock() else {
                // 后台线程正处于极短的 memcpy 临界区（< 200ns），直接退让输出 1 帧欠载静音，绝不等锁。
                self.enter_underrun_frame();
                return Some(false);
            };

            let ch = guard.channels;
            let rate = guard.sample_rate;
            let dur = guard.total_duration;

            if guard.ring.avail_frames == 0 {
                if guard.eof && !guard.format_transition {
                    RealtimeOutcome::Eof(ch, rate, dur)
                } else {
                    if guard.format_transition {
                        self.shared.can_produce.notify_one();
                    }
                    RealtimeOutcome::Underrun(ch, rate, dur)
                }
            } else if self.underrun_active
                && guard.ring.avail_frames < self.resume_hysteresis_frames
                && !guard.eof
                && !guard.format_transition
            {
                // 尚未攒够 50ms 滞后恢复水位，继续保持静音，避免临界点反复爆音。
                RealtimeOutcome::Underrun(ch, rate, dur)
            } else {
                let ch_usize = usize::from(ch.get()).max(1);
                let needed_len = READ_CACHE_FRAMES * ch_usize;
                if self.read_cache.len() != needed_len {
                    self.read_cache.resize(needed_len, 0.0);
                }
                let popped_frames = guard
                    .ring
                    .pop_frames(&mut self.read_cache, READ_CACHE_FRAMES);
                self.shared.can_produce.notify_one();
                RealtimeOutcome::Popped {
                    channels: ch,
                    sample_rate: rate,
                    total_duration: dur,
                    popped_frames,
                }
            }
        };

        match outcome {
            RealtimeOutcome::Eof(ch, rate, dur) => {
                self.apply_format(ch, rate, dur);
                self.underrun_active = false;
                None
            }
            RealtimeOutcome::Underrun(ch, rate, dur) => {
                self.apply_format(ch, rate, dur);
                self.enter_underrun_frame();
                Some(false)
            }
            RealtimeOutcome::Popped {
                channels,
                sample_rate,
                total_duration,
                popped_frames,
            } => {
                self.apply_format(channels, sample_rate, total_duration);
                if popped_frames == 0 {
                    self.enter_underrun_frame();
                    return Some(false);
                }
                if self.underrun_active {
                    self.underrun_active = false;
                    self.resume_fade_frame = 0;
                    self.resume_frame_ch = 0;
                }
                let ch_usize = usize::from(self.channels.get()).max(1);
                self.cache_pos = 0;
                self.cache_len = popped_frames * ch_usize;
                Some(true)
            }
        }
    }

    /// 离线路径补仓：阻塞等待后台线程解码，确保单元测试与离线管线 0-ULP 逐位一致。
    fn refill_cache_blocking(&mut self) -> bool {
        let has_worker = self.worker.is_some();
        let (ch, rate, dur, popped_frames) = {
            let mut guard = self.shared.state.lock().unwrap_or_else(|e| e.into_inner());
            loop {
                if guard.ring.avail_frames > 0 {
                    let ch = guard.channels;
                    let rate = guard.sample_rate;
                    let dur = guard.total_duration;
                    let ch_usize = usize::from(ch.get()).max(1);
                    let needed_len = READ_CACHE_FRAMES * ch_usize;
                    if self.read_cache.len() != needed_len {
                        self.read_cache.resize(needed_len, 0.0);
                    }
                    let popped_frames = guard
                        .ring
                        .pop_frames(&mut self.read_cache, READ_CACHE_FRAMES);
                    self.shared.can_produce.notify_one();
                    break (ch, rate, dur, popped_frames);
                }
                if guard.format_transition {
                    self.shared.can_produce.notify_one();
                } else if guard.eof || !has_worker {
                    break (guard.channels, guard.sample_rate, guard.total_duration, 0);
                }
                guard = self
                    .shared
                    .can_consume
                    .wait(guard)
                    .unwrap_or_else(|e| e.into_inner());
            }
        };

        self.apply_format(ch, rate, dur);
        if popped_frames > 0 {
            let ch_usize = usize::from(self.channels.get()).max(1);
            self.cache_pos = 0;
            self.cache_len = popped_frames * ch_usize;
            true
        } else {
            false
        }
    }

    #[inline]
    fn enter_underrun_frame(&mut self) {
        self.underrun_active = true;
        let ch_usize = usize::from(self.channels.get()).max(1);
        self.underrun_frame_rem = ch_usize.saturating_sub(1);
    }

    #[inline]
    fn apply_resume_declick(&mut self, sample: f32) -> f32 {
        if self.resume_fade_frame >= RESUME_FADE_FRAMES {
            return sample;
        }
        let t = (self.resume_fade_frame as f64 + 0.5) / RESUME_FADE_FRAMES as f64;
        let gain = (0.5 * (1.0 - (std::f64::consts::PI * t).cos())) as f32;
        let ch_usize = usize::from(self.channels.get()).max(1);
        self.resume_frame_ch += 1;
        if self.resume_frame_ch >= ch_usize {
            self.resume_frame_ch = 0;
            self.resume_fade_frame += 1;
        }
        sample * gain
    }
}

impl Iterator for PcmBufferSource {
    type Item = f32;

    #[inline]
    fn next(&mut self) -> Option<f32> {
        if self.underrun_frame_rem > 0 {
            self.underrun_frame_rem -= 1;
            mark_realtime_underrun();
            return Some(0.0);
        }

        if self.cache_pos < self.cache_len {
            clear_realtime_underrun();
            let sample = self.read_cache[self.cache_pos];
            self.cache_pos += 1;
            return Some(self.apply_resume_declick(sample));
        }

        if is_in_realtime_callback() {
            match self.refill_cache_realtime() {
                Some(true) => {
                    clear_realtime_underrun();
                    let sample = self.read_cache[self.cache_pos];
                    self.cache_pos += 1;
                    Some(self.apply_resume_declick(sample))
                }
                Some(false) => {
                    mark_realtime_underrun();
                    Some(0.0)
                }
                None => {
                    clear_realtime_underrun();
                    None
                }
            }
        } else if self.refill_cache_blocking() {
            clear_realtime_underrun();
            let sample = self.read_cache[self.cache_pos];
            self.cache_pos += 1;
            Some(sample)
        } else {
            clear_realtime_underrun();
            None
        }
    }
}

impl Source for PcmBufferSource {
    fn current_span_len(&self) -> Option<usize> {
        None
    }

    fn channels(&self) -> ChannelCount {
        self.channels
    }

    fn sample_rate(&self) -> SampleRate {
        self.sample_rate
    }

    fn total_duration(&self) -> Option<Duration> {
        self.total_duration
    }

    fn try_seek(&mut self, pos: Duration) -> Result<(), SeekError> {
        if self.worker.is_none() {
            return Err(SeekError::NotSupported {
                underlying_source: "pcm buffer worker unavailable",
            });
        }

        let in_realtime = is_in_realtime_callback();
        self.next_seek_id = self.next_seek_id.wrapping_add(1);
        let req_id = self.next_seek_id;

        let mut guard = self.shared.state.lock().unwrap_or_else(|e| e.into_inner());
        guard.generation = guard.generation.wrapping_add(1);
        guard.ring.clear();
        guard.eof = false;
        guard.format_transition = false;
        guard.completed_seek = None;
        guard.pending_seek = Some(SeekRequest {
            id: req_id,
            pos,
            prefill_sync: !in_realtime,
        });
        self.shared.can_produce.notify_one();

        let deadline = std::time::Instant::now() + SEEK_WAIT_TIMEOUT;
        let (result, fmt) = loop {
            if let Some((done_id, ref res)) = guard.completed_seek
                && done_id == req_id
            {
                let cloned = match res {
                    Ok(()) => Ok(()),
                    Err(err) => Err(err.clone()),
                };
                guard.completed_seek = None;
                let fmt = (guard.channels, guard.sample_rate, guard.total_duration);
                break (cloned, Some(fmt));
            }
            let now = std::time::Instant::now();
            if now >= deadline {
                break (
                    Err(SeekError::NotSupported {
                        underlying_source: "pcm buffer seek timed out",
                    }),
                    None,
                );
            }
            let (next_guard, _) = self
                .shared
                .seek_cv
                .wait_timeout(guard, deadline - now)
                .unwrap_or_else(|e| e.into_inner());
            guard = next_guard;
        };
        drop(guard);
        if let Some((ch, rate, dur)) = fmt {
            self.apply_format(ch, rate, dur);
        }

        if result.is_ok() {
            self.cache_pos = 0;
            self.cache_len = 0;
            self.underrun_frame_rem = 0;
            if in_realtime {
                // 实时线程立即返回后先走滞后恢复，等后台解码器填够 50ms 自动微淡入出声。
                self.underrun_active = true;
                self.resume_fade_frame = 0;
                self.resume_frame_ch = 0;
            } else {
                self.underrun_active = false;
                self.resume_fade_frame = RESUME_FADE_FRAMES;
                self.resume_frame_ch = 0;
            }
        }
        result
    }
}

impl Drop for PcmBufferSource {
    fn drop(&mut self) {
        {
            let mut guard = self.shared.state.lock().unwrap_or_else(|e| e.into_inner());
            guard.stop = true;
            self.shared.can_produce.notify_all();
        }
        if let Some(handle) = self.worker.take() {
            let _ = handle.join();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rodio::buffer::SamplesBuffer;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

    use crate::audio::device_source::{with_realtime_callback, DeviceSource};
    use crate::audio::source::{SourceProgress, TrackedSource};

    fn stereo_ramp(frames: usize, rate: u32) -> SamplesBuffer {
        let mut data = Vec::with_capacity(frames * 2);
        for i in 0..frames {
            let v = (i as f32) / (frames as f32);
            data.push(v);
            data.push(-v);
        }
        SamplesBuffer::new(
            ChannelCount::new(2).unwrap(),
            SampleRate::new(rate).unwrap(),
            data,
        )
    }

    #[test]
    fn offline_iteration_is_bit_identical_to_raw_decoder() {
        let raw: Vec<f32> = stereo_ramp(24_000, 48_000).collect();
        let buffered = PcmBufferSource::new(Box::new(stereo_ramp(24_000, 48_000)));
        let out: Vec<f32> = buffered.collect();
        assert_eq!(out.len(), raw.len());
        for (idx, (&a, &b)) in out.iter().zip(&raw).enumerate() {
            assert_eq!(a.to_bits(), b.to_bits(), "bit mismatch at sample {idx}");
        }
    }

    #[test]
    fn seek_discards_stale_ring_samples_and_lands_precisely() {
        let mut buffered = PcmBufferSource::new(Box::new(stereo_ramp(10_000, 1_000)));
        assert_eq!(buffered.next(), Some(0.0));
        assert_eq!(buffered.next(), Some(-0.0));

        buffered.try_seek(Duration::from_millis(5_000)).unwrap();
        let left = buffered.next().unwrap();
        let right = buffered.next().unwrap();
        assert!((left - 0.5).abs() < 1e-5, "expected ~0.5, got {left}");
        assert!((right + 0.5).abs() < 1e-5, "expected ~-0.5, got {right}");
        let remaining = buffered.count();
        assert_eq!(remaining, 5_000 * 2 - 2);
    }

    struct GatedSlowSource {
        samples: Vec<f32>,
        pos: usize,
        gate_after: usize,
        unblock: Arc<AtomicBool>,
        dropped: Arc<AtomicBool>,
        reads: Arc<AtomicUsize>,
    }

    impl Iterator for GatedSlowSource {
        type Item = f32;

        fn next(&mut self) -> Option<f32> {
            if self.pos >= self.samples.len() {
                return None;
            }
            if self.pos >= self.gate_after {
                while !self.unblock.load(Ordering::Acquire) {
                    thread::sleep(Duration::from_millis(5));
                }
            }
            let v = self.samples[self.pos];
            self.pos += 1;
            self.reads.fetch_add(1, Ordering::Relaxed);
            Some(v)
        }
    }

    impl Source for GatedSlowSource {
        fn current_span_len(&self) -> Option<usize> {
            None
        }
        fn channels(&self) -> ChannelCount {
            ChannelCount::new(2).unwrap()
        }
        fn sample_rate(&self) -> SampleRate {
            SampleRate::new(5_000).unwrap()
        }
        fn total_duration(&self) -> Option<Duration> {
            Some(Duration::from_secs(1))
        }
    }

    impl Drop for GatedSlowSource {
        fn drop(&mut self) {
            self.dropped.store(true, Ordering::Release);
        }
    }

    #[test]
    fn realtime_callback_never_blocks_on_stalled_io_and_freezes_progress_until_recovered() {
        let unblock = Arc::new(AtomicBool::new(false));
        let dropped = Arc::new(AtomicBool::new(false));
        let reads = Arc::new(AtomicUsize::new(0));

        // 5kHz 立体声：prefill 水位恰好 1,024 帧（204.8ms），前 1,024 帧瞬间预填完成，之后模拟弱网阻塞。
        let total_frames = 3_000usize;
        let mut raw = Vec::with_capacity(total_frames * 2);
        for i in 0..total_frames {
            raw.push(0.4 + (i % 7) as f32 * 0.01);
            raw.push(-0.6 - (i % 7) as f32 * 0.01);
        }

        let slow = GatedSlowSource {
            samples: raw.clone(),
            pos: 0,
            gate_after: 1_024 * 2,
            unblock: Arc::clone(&unblock),
            dropped: Arc::clone(&dropped),
            reads: Arc::clone(&reads),
        };

        let pcm = PcmBufferSource::new(Box::new(slow));
        let shared_probe = Arc::clone(&pcm.shared);

        let progress = Arc::new(SourceProgress::default());
        let tracked = TrackedSource::new(Box::new(pcm), Arc::clone(&progress));
        let mut dev = DeviceSource::new(
            tracked,
            ChannelCount::new(2).unwrap(),
            SampleRate::new(5_000).unwrap(),
        );

        // 在模拟声卡实时回调内连续拉取 1,500 帧（包含 1,024 帧真实音频 + 476 帧欠载静音）：
        // 必须在几毫秒内瞬间返回，绝不等待后台网络线程！
        let start = std::time::Instant::now();
        let mut callback_out = Vec::with_capacity(3_000);
        with_realtime_callback(|| {
            for _ in 0..3_000 {
                callback_out.push(dev.next().unwrap());
            }
        });
        assert!(
            start.elapsed() < Duration::from_millis(150),
            "realtime callback blocked for {:?}",
            start.elapsed()
        );

        // 播放进度必须精确停在已解码的 204ms（1,024 帧 @ 5kHz），欠载的 476 帧绝不能虚增进度条！
        assert_eq!(progress.position_ms(), 204);
        // 欠载尾段（64 帧平滑衰减之后）应为纯净 0.0。
        assert!(callback_out[2_600..].iter().all(|&x| x == 0.0));

        // 模拟网络恢复：放行后台解码线程并等待其解码至 EOF。
        unblock.store(true, Ordering::Release);
        let deadline = std::time::Instant::now() + Duration::from_secs(2);
        loop {
            let done = shared_probe
                .state
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .eof;
            if done || std::time::Instant::now() >= deadline {
                break;
            }
            thread::sleep(Duration::from_millis(2));
        }
        assert_eq!(reads.load(Ordering::Relaxed), total_frames * 2);

        let mut rest = Vec::new();
        with_realtime_callback(|| {
            for _ in 0..(total_frames * 2) {
                let Some(s) = dev.next() else { break };
                rest.push(s);
            }
        });
        // 剩余 1,976 帧（3,952 样本）一帧不丢、左右声道不翻转（左正右负）。
        assert_eq!(rest.len(), (total_frames - 1_024) * 2);
        for pair in rest[256..].as_chunks::<2>().0 {
            assert!(pair[0] > 0.3, "left channel corrupted: {}", pair[0]);
            assert!(pair[1] < -0.5, "right channel corrupted: {}", pair[1]);
        }
        assert_eq!(progress.position_ms(), 600);

        drop(dev);
        drop(shared_probe);
        assert!(dropped.load(Ordering::Acquire), "worker must join on Drop");
    }
}
