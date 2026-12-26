use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use cpal::{FromSample, Sample, SampleFormat, SizedSample};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, RecvTimeoutError, SyncSender};
use std::time::{Duration, Instant};
use tokio::sync::mpsc::Sender;

const WINDOW_SECONDS: usize = 12;
const WINDOW_COUNT: usize = 2;

#[derive(Debug)]
pub(super) struct CaptureWindow {
    pub samples: Vec<i16>,
    pub offset_seconds: f64,
}

pub(super) type WindowSender = Sender<Result<CaptureWindow, String>>;

struct MicrophoneBuffer {
    samples: Vec<f32>,
    spare: Option<Vec<f32>>,
    capacity: usize,
    completed: usize,
}

impl MicrophoneBuffer {
    fn new(capacity: usize) -> Self {
        Self {
            samples: Vec::with_capacity(capacity),
            spare: Some(Vec::with_capacity(capacity)),
            capacity,
            completed: 0,
        }
    }

    fn push(&mut self, sample: f32) -> Option<Vec<f32>> {
        if self.completed >= WINDOW_COUNT { return None; }
        self.samples.push(if sample.is_finite() { sample } else { 0.0 });
        if self.samples.len() < self.capacity { return None; }
        self.completed += 1;
        Some(std::mem::replace(&mut self.samples, self.spare.take().unwrap_or_default()))
    }
}

fn stream<T>(device: &cpal::Device, config: &cpal::StreamConfig,
    sender: SyncSender<Vec<f32>>, cap: usize, failed: Arc<AtomicBool>) -> Result<cpal::Stream, String>
where T: SizedSample + Sample, f32: FromSample<T> {
    let channels = config.channels as usize;
    let mut buffer = MicrophoneBuffer::new(cap);
    let capture_failed = Arc::clone(&failed);
    device.build_input_stream(*config, move |data: &[T], _| {
        for frame in data.chunks_exact(channels) {
            if buffer.completed >= WINDOW_COUNT { break; }
            let value = frame.iter().map(|sample| sample.to_sample::<f32>()).sum::<f32>() / channels as f32;
            if let Some(window) = buffer.push(value) {
                if sender.try_send(window).is_err() {
                    capture_failed.store(true, Ordering::Release);
                    break;
                }
            }
        }
    }, move |_| { failed.store(true, Ordering::Release); }, None)
        .map_err(|_| "打开麦克风失败，请检查系统麦克风设置".into())
}

pub(super) fn record(job: Arc<super::Job>, windows: &WindowSender) -> Result<(), String> {
    let device = cpal::default_host().default_input_device().ok_or("未找到可用麦克风")?;
    let supported = device.default_input_config().map_err(|_| "读取麦克风格式失败")?;
    let format = supported.sample_format();
    let config: cpal::StreamConfig = supported.into();
    let rate = config.sample_rate;
    if !(8000..=192000).contains(&rate) || config.channels == 0 { return Err("麦克风采样格式暂不支持".into()); }
    let cap = rate as usize * WINDOW_SECONDS;
    let (sender, receiver) = mpsc::sync_channel(WINDOW_COUNT);
    let failed = Arc::new(AtomicBool::new(false));
    macro_rules! input { ($ty:ty) => { stream::<$ty>(&device, &config, sender, cap, Arc::clone(&failed))? }; }
    let input = match format {
        SampleFormat::F32 => input!(f32), SampleFormat::F64 => input!(f64),
        SampleFormat::I8 => input!(i8), SampleFormat::I16 => input!(i16),
        SampleFormat::I32 => input!(i32), SampleFormat::I64 => input!(i64),
        SampleFormat::U8 => input!(u8), SampleFormat::U16 => input!(u16),
        SampleFormat::U32 => input!(u32), SampleFormat::U64 => input!(u64),
        _ => return Err("麦克风采样格式暂不支持".into()),
    };
    input.play().map_err(|_| "启动麦克风失败")?;
    let started = Instant::now();
    let mut completed = 0;
    while completed < WINDOW_COUNT {
        if job.cancelled.load(Ordering::Acquire) { return Err("识曲已取消".into()); }
        if failed.load(Ordering::Acquire) { return Err("麦克风已断开，请重新选择输入设备".into()); }
        if started.elapsed() > Duration::from_secs((WINDOW_SECONDS * WINDOW_COUNT + 4) as u64) {
            return Err("麦克风未采集到完整音频，请检查输入设备".into());
        }
        match receiver.recv_timeout(Duration::from_millis(25)) {
            Ok(samples) => {
                let window = CaptureWindow {
                    samples: resample(&samples, rate),
                    offset_seconds: (completed * WINDOW_SECONDS) as f64,
                };
                if job.cancelled.load(Ordering::Acquire) { return Err("识曲已取消".into()); }
                windows.blocking_send(Ok(window)).map_err(|_| "识曲已取消".to_string())?;
                completed += 1;
            }
            Err(RecvTimeoutError::Timeout) => {}
            Err(RecvTimeoutError::Disconnected) => return Err("麦克风采样已停止".into()),
        }
    }
    drop(input);
    Ok(())
}

pub(super) fn playback_unavailable(message: &str) -> String {
    format!("PLAYBACK_AUDIO_UNAVAILABLE:{message}")
}

fn has_signal(samples: &[f32]) -> bool {
    let mut minimum = f32::INFINITY;
    let mut maximum = f32::NEG_INFINITY;
    for sample in samples.iter().copied().filter(|sample| sample.is_finite()) {
        minimum = minimum.min(sample);
        maximum = maximum.max(sample);
    }
    maximum - minimum > 0.00002
}

fn check_playback_deadline(elapsed: Duration, heard_signal: bool) -> Result<(), String> {
    if !heard_signal && elapsed >= Duration::from_secs(3) {
        return Err(playback_unavailable("没有采集到播放声音"));
    }
    if elapsed >= Duration::from_secs(20) {
        return Err(playback_unavailable("未采集到完整播放音频"));
    }
    Ok(())
}

/// Owns an independent player subscription, so captions can read at the same time.
pub(super) fn record_playback(job: Arc<super::Job>, fx: Arc<crate::audio::fx::AudioFx>, windows: &WindowSender) -> Result<(), String> {
    let tap = fx
        .subscribe_pcm_tap()
        .map_err(|error| playback_unavailable(&format!("播放音频采样订阅失败：{error}")))?;
    struct Subscription { fx: Arc<crate::audio::fx::AudioFx>, tap: Arc<crate::audio::pcm_tap::PcmTap> }
    impl Drop for Subscription { fn drop(&mut self) { self.fx.unsubscribe_pcm_tap(&self.tap); } }
    let subscription = Subscription { fx, tap };
    let mut window_started = Instant::now();
    let mut samples = Vec::new();
    let mut incoming = Vec::with_capacity(48000);
    let mut rate = 0;
    let epoch = subscription.tap.epoch();
    let mut heard_signal = false;
    let mut completed = 0;
    loop {
        if job.cancelled.load(Ordering::Acquire) { return Err("识曲已取消".into()); }
        if subscription.tap.is_closed() { return Err("播放音频采样已停止".into()); }
        incoming.clear();
        // 批内一致：(采样率, epoch) 同锁返回；批间 epoch 变化即换曲/seek 边界
        let Some((batch_rate, batch_epoch)) = subscription.tap.drain_into(&mut incoming) else {
            check_playback_deadline(window_started.elapsed(), heard_signal)?;
            std::thread::sleep(Duration::from_millis(25));
            continue;
        };
        if batch_epoch != epoch { return Err("播放内容已改变，请重新识别".into()); }
        if batch_rate != rate {
            rate = batch_rate;
            samples.clear();
            heard_signal = false;
        }
        if (8000..=192000).contains(&rate) {
            let cap = rate as usize * WINDOW_SECONDS;
            let mut remaining = incoming.as_slice();
            while !remaining.is_empty() {
                let count = remaining.len().min(cap - samples.len());
                heard_signal = heard_signal || has_signal(&remaining[..count]);
                samples.extend_from_slice(&remaining[..count]);
                remaining = &remaining[count..];
                if samples.len() == cap {
                    if !heard_signal { return Err(playback_unavailable("没有采集到播放声音")); }
                    let window = CaptureWindow {
                        samples: resample(&samples, rate),
                        offset_seconds: (completed * WINDOW_SECONDS) as f64,
                    };
                    if job.cancelled.load(Ordering::Acquire) { return Err("识曲已取消".into()); }
                    windows.blocking_send(Ok(window)).map_err(|_| "识曲已取消".to_string())?;
                    completed += 1;
                    if completed == WINDOW_COUNT { return Ok(()); }
                    samples.clear();
                    heard_signal = false;
                    window_started = Instant::now();
                }
            }
        }
        check_playback_deadline(window_started.elapsed(), heard_signal)?;
        std::thread::sleep(Duration::from_millis(25));
    }
}

/// Windowed-sinc low-pass avoids folding ultrasound into fingerprint bands.
pub(super) fn resample(samples: &[f32], rate: u32) -> Vec<i16> {
    if samples.is_empty() || rate == 0 { return Vec::new(); }
    let mean = samples.iter().map(|s| if s.is_finite() { *s as f64 } else { 0.0 }).sum::<f64>() / samples.len() as f64;
    let peak = samples.iter().filter(|s| s.is_finite()).map(|s| (*s as f64 - mean).abs()).fold(0.0_f64, f64::max);
    let gain = if peak > 0.00001 { (0.9 / peak).min(8.0) } else { 1.0 };
    let length = samples.len() as u64 * 16000 / rate as u64;
    let ratio = rate as f64 / 16000.0;
    let cutoff = (16000.0 / rate as f64).min(1.0) * 0.94;
    let mut out = Vec::with_capacity(length as usize);
    for i in 0..length {
        let position = i as f64 * ratio;
        let center = position.floor() as i64;
        let mut sum = 0.0;
        let mut weight = 0.0;
        for j in -24..=24 {
            let index = center + j;
            if index < 0 || index >= samples.len() as i64 { continue; }
            let distance = index as f64 - position;
            let x = std::f64::consts::PI * distance * cutoff;
            let sinc = if x.abs() < 1e-10 { 1.0 } else { x.sin() / x };
            let window = 0.5 + 0.5 * (std::f64::consts::PI * distance / 25.0).cos();
            let w = sinc * window * cutoff;
            let value = samples[index as usize];
            sum += (if value.is_finite() { value as f64 } else { 0.0 } - mean) * w;
            weight += w;
        }
        let value = if weight.abs() > 1e-10 { sum / weight * gain } else { 0.0 };
        out.push((value.clamp(-1.0, 1.0) * 32767.0).round() as i16);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn microphone_windows_keep_every_sample_across_callback_boundaries() {
        let mut buffer = MicrophoneBuffer::new(4);
        let mut completed = Vec::new();
        for callback in [&[0.1, 0.2, 0.3][..], &[0.4, 0.5][..], &[0.6, 0.7, 0.8, 0.9][..]] {
            for sample in callback {
                if let Some(window) = buffer.push(*sample) { completed.push(window); }
            }
        }
        assert_eq!(completed, [vec![0.1, 0.2, 0.3, 0.4], vec![0.5, 0.6, 0.7, 0.8]]);
        assert_eq!(buffer.completed, 2);
        assert!(buffer.samples.is_empty());
    }

    #[test]
    fn microphone_worker_can_lag_without_dropping_callback_audio() {
        let (sender, receiver) = mpsc::sync_channel(WINDOW_COUNT);
        let mut buffer = MicrophoneBuffer::new(3);
        for sample in [0.1, f32::NAN, 0.3, 0.4, 0.5, 0.6] {
            if let Some(window) = buffer.push(sample) { sender.try_send(window).unwrap(); }
        }
        assert_eq!(receiver.try_recv().unwrap(), [0.1, 0.0, 0.3]);
        assert_eq!(receiver.try_recv().unwrap(), [0.4, 0.5, 0.6]);
        assert!(receiver.try_recv().is_err());
    }

    #[test]
    fn playback_silence_and_dc_do_not_count_as_audio() {
        assert!(!has_signal(&[]));
        assert!(!has_signal(&[0.0; 1200]));
        assert!(!has_signal(&[0.5; 1200]));
        assert!(!has_signal(&[f32::NAN, f32::INFINITY, f32::NEG_INFINITY]));
        assert!(has_signal(&[0.5, 0.501, 0.499]));
    }
    #[test]
    fn missing_playback_audio_falls_back_without_waiting_for_a_full_recording() {
        assert!(check_playback_deadline(Duration::from_secs(2), false).is_ok());
        assert_eq!(check_playback_deadline(Duration::from_secs(3), false),
            Err(playback_unavailable("没有采集到播放声音")));
        assert!(check_playback_deadline(Duration::from_secs(3), true).is_ok());
        assert!(check_playback_deadline(Duration::from_secs(19), true).is_ok());
        assert_eq!(check_playback_deadline(Duration::from_secs(20), true),
            Err(playback_unavailable("未采集到完整播放音频")));
    }
    #[test]
    fn conversion_is_bounded_mono_16k_and_removes_dc() {
        assert_eq!(resample(&vec![0.6; 48000], 48000), vec![0; 16000]);
        let signal: Vec<f32> = (0..44100).map(|i| (i as f32 * 0.2).sin() * 0.3 + 0.2).collect();
        let out = resample(&signal, 44100);
        assert_eq!(out.len(), 16000);
        assert!(out.iter().map(|s| *s as i64).sum::<i64>().abs() < 200000);
    }
    #[test]
    fn resampling_sanitizes_non_finite_and_attenuates_aliases() {
        assert!(resample(&[f32::NAN; 480], 48000).iter().all(|s| *s == 0));
        let high: Vec<f32> = (0..48000).map(|i| (2.0 * std::f32::consts::PI * 12000.0 * i as f32 / 48000.0).sin()).collect();
        let out = resample(&high, 48000);
        let rms = (out[100..15900].iter().map(|s| (*s as f64).powi(2)).sum::<f64>() / 15800.0).sqrt();
        assert!(rms < 200.0, "12kHz must not alias into the 4kHz recognition band: {rms}");
    }
}
