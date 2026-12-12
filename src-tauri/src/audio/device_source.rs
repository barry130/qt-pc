//! Convert the persistent Player queue to the device's fixed format.
//!
//! A queue can switch formats even when its current track reports an unbounded
//! span. Rodio 0.22's UniformSourceIterator then keeps the old conversion until
//! EOF; imposing artificial spans instead loses resampling phase repeatedly.
//! Read complete frames, pass matching sample rates through bit-identically,
//! and resample mismatched segments via our Kaiser-Bessel Sinc filter.
use std::cell::Cell;
use std::time::Duration;

use rodio::source::SeekError;
use rodio::{ChannelCount, SampleRate, Source};

use super::resampler::StreamResampler;

thread_local! {
    /// 标记当前线程正处于声卡实时渲染回调（cpal / WASAPI Exclusive）中。
    /// 仅在实际硬件输出流外层置位，离线测试直接迭代 `DeviceSource` 时保持 `false`。
    static IN_REALTIME_CALLBACK: Cell<bool> = const { Cell::new(false) };
    /// 标记当前这次 `Source::next()` 输出来自解码缓冲欠载静音（`TrackedSource` 据此冻结进度计步）。
    static REALTIME_UNDERRUN: Cell<bool> = const { Cell::new(false) };
}

struct RealtimeCallbackGuard {
    previous: bool,
}

impl Drop for RealtimeCallbackGuard {
    fn drop(&mut self) {
        IN_REALTIME_CALLBACK.with(|flag| flag.set(self.previous));
        if !self.previous {
            REALTIME_UNDERRUN.with(|flag| flag.set(false));
        }
    }
}

/// 在声卡硬件音频回调上下文内执行闭包，确保下游 `PcmBufferSource` 绝不阻塞实时线程。
#[inline]
pub(crate) fn with_realtime_callback<R>(f: impl FnOnce() -> R) -> R {
    let previous = IN_REALTIME_CALLBACK.with(|flag| {
        let prev = flag.get();
        flag.set(true);
        prev
    });
    let _guard = RealtimeCallbackGuard { previous };
    f()
}

#[inline]
pub(crate) fn is_in_realtime_callback() -> bool {
    IN_REALTIME_CALLBACK.with(Cell::get)
}

#[inline]
pub(crate) fn mark_realtime_underrun() {
    REALTIME_UNDERRUN.with(|flag| flag.set(true));
}

#[inline]
pub(crate) fn clear_realtime_underrun() {
    REALTIME_UNDERRUN.with(|flag| flag.set(false));
}

#[inline]
pub(crate) fn is_realtime_underrun() -> bool {
    REALTIME_UNDERRUN.with(Cell::get)
}

/// 挂载到真实声卡混音器/独占流外层的薄包装：仅在硬件回调拉取样本期间置位 `IN_REALTIME_CALLBACK`。
pub(crate) struct RealtimeAudioSource<S> {
    inner: S,
}

impl<S> RealtimeAudioSource<S> {
    pub(crate) fn new(inner: S) -> Self {
        Self { inner }
    }
}

impl<S: Source> Iterator for RealtimeAudioSource<S> {
    type Item = f32;

    #[inline]
    fn next(&mut self) -> Option<f32> {
        with_realtime_callback(|| self.inner.next())
    }

    fn size_hint(&self) -> (usize, Option<usize>) {
        self.inner.size_hint()
    }
}

impl<S: Source> Source for RealtimeAudioSource<S> {
    fn current_span_len(&self) -> Option<usize> {
        self.inner.current_span_len()
    }
    fn channels(&self) -> ChannelCount {
        self.inner.channels()
    }
    fn sample_rate(&self) -> SampleRate {
        self.inner.sample_rate()
    }
    fn total_duration(&self) -> Option<Duration> {
        self.inner.total_duration()
    }
    fn try_seek(&mut self, pos: Duration) -> Result<(), SeekError> {
        self.inner.try_seek(pos)
    }
}

pub(crate) struct DeviceSource<S> {
    inner: S,
    channels: ChannelCount,
    sample_rate: SampleRate,
    resampler: StreamResampler,
    segment_rate: Option<SampleRate>,
    stashed_frame: Vec<f32>,
    stashed_rate: Option<SampleRate>,
    scratch_frame: Vec<f32>,
    current_out_frame: Vec<f32>,
    last_valid_frame: Vec<f32>,
    underrun_fade_step: usize,
    output_channel: usize,
}

impl<S: Source> DeviceSource<S> {
    const UNDERRUN_DECLICK_FRAMES: usize = 64;

    pub(crate) fn new(inner: S, channels: ChannelCount, sample_rate: SampleRate) -> Self {
        let count = usize::from(channels.get()).max(1);
        Self {
            inner,
            channels,
            sample_rate,
            resampler: StreamResampler::new(count),
            segment_rate: None,
            stashed_frame: vec![0.0; count],
            stashed_rate: None,
            scratch_frame: vec![0.0; count],
            current_out_frame: vec![0.0; count],
            last_valid_frame: vec![0.0; count],
            underrun_fade_step: 0,
            output_channel: 0,
        }
    }

    #[inline]
    fn commit_valid_output_frame(&mut self) {
        self.last_valid_frame
            .copy_from_slice(&self.current_out_frame);
        self.underrun_fade_step = 0;
    }

    /// 实时欠载时在最终输出域做 64 帧升余弦平滑衰减至 0，消除任意 EQ/响度增益下的断层爆音。
    fn fill_underrun_declick_frame(&mut self) {
        if self.underrun_fade_step < Self::UNDERRUN_DECLICK_FRAMES {
            let t = (self.underrun_fade_step as f64 + 1.0) / Self::UNDERRUN_DECLICK_FRAMES as f64;
            let gain = (0.5 * (1.0 + (std::f64::consts::PI * t).cos())) as f32;
            for (dst, &src) in self
                .current_out_frame
                .iter_mut()
                .zip(&self.last_valid_frame)
            {
                *dst = src * gain;
            }
            self.underrun_fade_step += 1;
        } else {
            self.current_out_frame.fill(0.0);
        }
    }

    fn read_frame(inner: &mut S, frame: &mut [f32]) -> Option<SampleRate> {
        // The queue peeks at the following source's metadata once a finite
        // source is exhausted. Its last sample (notably idle mono silence)
        // still belongs to the old format; don't steal the next track's left
        // channel to finish that frame. Otherwise next() may switch sources or
        // decode a new packet, so query the actual format AFTER the first pull.
        let last_format =
            (inner.current_span_len() == Some(1)).then(|| (inner.channels(), inner.sample_rate()));
        let first = inner.next()?;
        let (channels, rate) =
            last_format.unwrap_or_else(|| (inner.channels(), inner.sample_rate()));
        frame.fill(0.0);
        frame[0] = first;
        // Match Rodio's channel mapping: duplicate mono into L/R, keep existing
        // channels in order, and silence additional device channels.
        if channels.get() == 1 && frame.len() > 1 {
            frame[1] = first;
        }
        for channel in 1..usize::from(channels.get()) {
            let sample = inner.next().unwrap_or(0.0);
            if let Some(output) = frame.get_mut(channel) {
                *output = sample;
            }
        }
        Some(rate)
    }

    fn produce_output_frame(&mut self) -> bool {
        let count = self.current_out_frame.len();
        loop {
            let seg_rate = match self.segment_rate {
                Some(rate) => rate,
                None => {
                    let first_rate = if let Some(rate) = self.stashed_rate.take() {
                        self.scratch_frame.copy_from_slice(&self.stashed_frame);
                        rate
                    } else {
                        let Some(rate) = Self::read_frame(&mut self.inner, &mut self.scratch_frame)
                        else {
                            return false;
                        };
                        if is_realtime_underrun() {
                            self.fill_underrun_declick_frame();
                            return true;
                        }
                        rate
                    };
                    self.segment_rate = Some(first_rate);
                    if first_rate == self.sample_rate {
                        self.current_out_frame.copy_from_slice(&self.scratch_frame);
                        self.commit_valid_output_frame();
                        return true;
                    }
                    self.resampler.reset(count);
                    self.resampler.push_frame(&self.scratch_frame);
                    first_rate
                }
            };

            if seg_rate == self.sample_rate {
                // 采样率与设备完全一致：0 延迟、0 算力损耗逐位透传
                let Some(rate) = Self::read_frame(&mut self.inner, &mut self.scratch_frame) else {
                    self.segment_rate = None;
                    return false;
                };
                if is_realtime_underrun() {
                    self.fill_underrun_declick_frame();
                    return true;
                }
                if rate == seg_rate {
                    self.current_out_frame.copy_from_slice(&self.scratch_frame);
                    self.commit_valid_output_frame();
                    return true;
                }
                self.segment_rate = Some(rate);
                self.resampler.reset(count);
                self.resampler.push_frame(&self.scratch_frame);
                continue;
            }

            // 采样率不一致：仅在同一采样率段内送入多相 Kaiser-Sinc 重采样器；
            // 遇到采样率切换边界时暂存新段首帧，先把旧段排空，严禁两段不同采样率混入同一 FIR 窗口。
            while !self.resampler.is_input_finished()
                && self.resampler.total_pushed() < self.resampler.required_pushed()
            {
                match Self::read_frame(&mut self.inner, &mut self.scratch_frame) {
                    Some(_) if is_realtime_underrun() => {
                        self.fill_underrun_declick_frame();
                        return true;
                    }
                    Some(rate) if rate == seg_rate => {
                        self.resampler.push_frame(&self.scratch_frame);
                    }
                    Some(next_rate) => {
                        self.stashed_frame.copy_from_slice(&self.scratch_frame);
                        self.stashed_rate = Some(next_rate);
                        self.resampler.mark_input_finished();
                    }
                    None => {
                        self.resampler.mark_input_finished();
                    }
                }
            }

            let step = f64::from(seg_rate.get()) / f64::from(self.sample_rate.get());
            if self
                .resampler
                .sample_and_advance(step, &mut self.current_out_frame)
            {
                self.commit_valid_output_frame();
                return true;
            }

            self.segment_rate = None;
            if self.stashed_rate.is_none() {
                return false;
            }
        }
    }
}

impl<S: Source> Iterator for DeviceSource<S> {
    type Item = f32;

    fn next(&mut self) -> Option<f32> {
        if self.output_channel == 0 && !self.produce_output_frame() {
            return None;
        }
        let sample = self.current_out_frame[self.output_channel];
        self.output_channel += 1;
        if self.output_channel == self.current_out_frame.len() {
            self.output_channel = 0;
        }
        Some(sample)
    }
}

impl<S: Source> Source for DeviceSource<S> {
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
        self.inner.total_duration()
    }
    fn try_seek(&mut self, pos: Duration) -> Result<(), SeekError> {
        self.inner.try_seek(pos)?;
        self.resampler.reset(self.current_out_frame.len());
        self.segment_rate = None;
        self.stashed_rate = None;
        self.last_valid_frame.fill(0.0);
        self.underrun_fade_step = 0;
        self.output_channel = 0;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rodio::buffer::SamplesBuffer;

    fn buffer(channels: u16, rate: u32, samples: Vec<f32>) -> SamplesBuffer {
        SamplesBuffer::new(
            ChannelCount::new(channels).unwrap(),
            SampleRate::new(rate).unwrap(),
            samples,
        )
    }

    fn device(source: impl Source, channels: u16, rate: u32) -> DeviceSource<impl Source> {
        DeviceSource::new(
            source,
            ChannelCount::new(channels).unwrap(),
            SampleRate::new(rate).unwrap(),
        )
    }

    #[test]
    fn same_format_preserves_each_stereo_sample_and_eof() {
        let samples = vec![0.1, -0.1, 0.2, -0.2, 0.3, -0.3];
        let output: Vec<_> = device(buffer(2, 48_000, samples.clone()), 2, 48_000).collect();
        assert_eq!(output, samples);
    }

    #[test]
    fn idle_silence_to_stereo_keeps_left_and_right_channels_aligned() {
        let (input, queue) = rodio::queue::queue(true);
        let mut output = device(queue, 2, 48_000);
        // Enter the mono idle block before stereo audio is available.
        assert_eq!(output.next(), Some(0.0));
        input.append(buffer(2, 48_000, [0.25, -0.75].repeat(1_024)));
        assert_eq!(output.next(), Some(0.0));
        let mut heard_audio = false;
        for _ in 0..1_500 {
            let left = output.next().unwrap();
            let right = output.next().unwrap();
            if left == 0.25 {
                heard_audio = true;
                assert_eq!(right, -0.75);
            } else {
                assert_eq!((left, right), (0.0, 0.0));
            }
        }
        assert!(heard_audio);
    }

    #[test]
    fn natural_queue_transition_rechecks_rate_and_mono_channel_count() {
        let (input, queue) = rodio::queue::queue(false);
        input.append(buffer(2, 44_100, [0.1, -0.1].repeat(44_100)));
        input.append(buffer(1, 32_000, vec![0.5; 32_000]));
        let samples: Vec<_> = device(queue, 2, 48_000).collect();
        assert!(samples.len().abs_diff(48_000 * 2 * 2) <= 2);
        assert_eq!(&samples[10_000..10_004], &[0.1, -0.1, 0.1, -0.1]);
        assert_eq!(&samples[150_000..150_004], &[0.5, 0.5, 0.5, 0.5]);
    }

    #[test]
    fn interpolation_stays_continuous_across_finite_source_spans() {
        struct Spans {
            position: usize,
        }
        impl Iterator for Spans {
            type Item = f32;
            fn next(&mut self) -> Option<f32> {
                if self.position == 6_000 {
                    return None;
                }
                let sample = self.position as f32;
                self.position += 1;
                Some(sample)
            }
        }
        impl Source for Spans {
            fn current_span_len(&self) -> Option<usize> {
                Some(31 - self.position % 31)
            }
            fn channels(&self) -> ChannelCount {
                ChannelCount::new(1).unwrap()
            }
            fn sample_rate(&self) -> SampleRate {
                SampleRate::new(32_000).unwrap()
            }
            fn total_duration(&self) -> Option<Duration> {
                None
            }
        }
        for (index, value) in device(Spans { position: 0 }, 1, 48_000)
            .take(8_000)
            .enumerate()
        {
            let expected = index as f32 * 2.0 / 3.0;
            assert!(
                (value - expected).abs() < 0.001,
                "discontinuity at sample {index}"
            );
        }
    }

    #[test]
    fn high_frequency_44k1_to_48k_and_96k_downsampling_maintain_audiophile_fidelity() {
        let in_rate = 44_100u32;
        let out_rate = 48_000u32;
        let freq = 18_000.0f64;
        let mono_44k: Vec<f32> = (0..in_rate as usize / 2)
            .map(|i| (2.0 * std::f64::consts::PI * freq * i as f64 / in_rate as f64).sin() as f32)
            .collect();
        let out_48k: Vec<f32> = device(buffer(1, in_rate, mono_44k), 1, out_rate).collect();
        assert_eq!(out_48k.len(), out_rate as usize / 2);
        let mid = &out_48k[512..out_48k.len() - 512];
        let rms =
            (mid.iter().map(|&x| (x as f64) * (x as f64)).sum::<f64>() / mid.len() as f64).sqrt();
        let droop_db = (20.0 * (rms / std::f64::consts::FRAC_1_SQRT_2).log10()).abs();
        assert!(
            droop_db < 0.15,
            "18kHz passband droop must stay < 0.15 dB, got {droop_db:.3} dB"
        );

        // 96kHz -> 48kHz ultrasonic 32kHz tone must not fold back into audible 16kHz
        let hi_res: Vec<f32> = (0..48_000)
            .map(|i| (2.0 * std::f64::consts::PI * 32_000.0 * i as f64 / 96_000.0).sin() as f32)
            .collect();
        let down: Vec<f32> = device(buffer(1, 96_000, hi_res), 1, 48_000).collect();
        let peak = down[256..down.len() - 256]
            .iter()
            .fold(0.0f32, |acc, &x| acc.max(x.abs()));
        assert!(peak < 1e-4, "aliasing residual too high: {peak}");
    }
}
