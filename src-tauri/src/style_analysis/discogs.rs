//! Discogs-EffNet music-genre inference.
//!
//! The model consumes log-mel patches shaped `[batch, 128, 96]` at 16 kHz.
//! A 6.4-second capture is split into overlapping 128-frame windows (62-frame
//! stride), so prediction is aggregated across several moments of the song.

use chfft::RFft1D;
use serde::Deserialize;
use std::f32::consts::PI;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::OnceLock;

use super::ffi::AudioTagLabel;
use super::ort_ffi::DiscogsOrtSession;

const SAMPLE_RATE: usize = 16_000;
const FFT_SIZE: usize = 512;
const FRAME_HOP: usize = 256;
const MEL_BANDS: usize = 96;
const PATCH_FRAMES: usize = 128;
const PATCH_HOP: usize = 62;
const FULL_TRACK_PATCH_HOP: usize = 128;
const SHORT_CLIP_MAX_SAMPLES: usize = SAMPLE_RATE * 16;
const MAX_FULL_TRACK_PATCHES: usize = 48;
const MAX_INFER_BATCH: usize = 16;
const PATCH_SILENCE_RMS_FLOOR: f64 = 0.0035;
const CLASS_COUNT: usize = 400;
const MAX_LABELS: usize = 32;
const SLANEY_MIN_LOG_HZ: f64 = 1_000.0;
const SLANEY_LIN_SLOPE: f64 = 3.0 / 200.0;
const SLANEY_MIN_LOG_MEL: f64 = SLANEY_MIN_LOG_HZ * SLANEY_LIN_SLOPE;
const SINC_RADIUS: isize = 24;
const MODEL_METADATA: &str = include_str!("../../resources/style-analysis/genre-discogs400.json");

#[derive(Deserialize)]
struct GenreMetadata {
    classes: Vec<String>,
}

static GENRE_CLASSES: OnceLock<Result<Vec<String>, String>> = OnceLock::new();
static MEL_FILTERBANK: OnceLock<Vec<Vec<(usize, f32)>>> = OnceLock::new();

fn genre_classes() -> Result<&'static [String], String> {
    let parsed = GENRE_CLASSES.get_or_init(|| {
        serde_json::from_str::<GenreMetadata>(MODEL_METADATA)
            .map(|metadata| metadata.classes)
            .map_err(|error| format!("Discogs 类别表解析失败：{error}"))
    });
    let classes = parsed.as_ref().map_err(Clone::clone)?;
    if classes.len() != CLASS_COUNT {
        return Err(format!(
            "Discogs 类别数不符：预期 {CLASS_COUNT}，实际 {}",
            classes.len()
        ));
    }
    Ok(classes)
}

fn slaney_log_step() -> f64 {
    6.4_f64.ln() / 27.0
}

fn hz_to_mel_slaney(hz: f64) -> f64 {
    if hz < SLANEY_MIN_LOG_HZ {
        hz * SLANEY_LIN_SLOPE
    } else {
        SLANEY_MIN_LOG_MEL + (hz / SLANEY_MIN_LOG_HZ).ln() / slaney_log_step()
    }
}

fn mel_to_hz_slaney(mel: f64) -> f64 {
    if mel < SLANEY_MIN_LOG_MEL {
        mel / SLANEY_LIN_SLOPE
    } else {
        SLANEY_MIN_LOG_HZ * ((mel - SLANEY_MIN_LOG_MEL) * slaney_log_step()).exp()
    }
}

fn make_mel_points() -> Vec<f64> {
    let mel_min = hz_to_mel_slaney(0.0);
    let mel_max = hz_to_mel_slaney((SAMPLE_RATE / 2) as f64);
    let mel_step = (mel_max - mel_min) / (MEL_BANDS + 1) as f64;
    (0..MEL_BANDS + 2)
        .map(|index| mel_to_hz_slaney(mel_min + index as f64 * mel_step))
        .collect()
}

fn mel_filterbank() -> &'static [Vec<(usize, f32)>] {
    MEL_FILTERBANK.get_or_init(|| {
        let mel_points = make_mel_points();
        let spectrum_size = FFT_SIZE / 2 + 1;
        let frequency_scale = (SAMPLE_RATE as f64 / 2.0) / (spectrum_size - 1) as f64;
        let mut filters = Vec::with_capacity(MEL_BANDS);
        for band in 0..MEL_BANDS {
            let lower = mel_points[band];
            let center = mel_points[band + 1];
            let upper = mel_points[band + 2];
            let step_left = (center - lower).max(f64::EPSILON);
            let step_right = (upper - center).max(f64::EPSILON);
            let triangle_area = ((step_left + step_right) * 0.5).max(f64::EPSILON);
            let bin_start = (lower / frequency_scale).ceil().max(0.0) as usize;
            let bin_end = ((upper / frequency_scale).floor().max(0.0) as usize)
                .min(spectrum_size - 1);
            let mut entries = Vec::new();
            for bin in bin_start..=bin_end {
                let bin_hz = bin as f64 * frequency_scale;
                let raw_weight = if bin_hz < center {
                    (bin_hz - lower) / step_left
                } else {
                    (upper - bin_hz) / step_right
                };
                if raw_weight > 0.0 {
                    let normalized = (raw_weight / triangle_area) as f32;
                    if normalized > 0.0 {
                        entries.push((bin, normalized));
                    }
                }
            }
            filters.push(entries);
        }
        filters
    })
}

pub fn resample_to_16k_sinc(samples: &[f32], src_rate: u32) -> Vec<f32> {
    if samples.is_empty() || src_rate == 0 {
        return Vec::new();
    }
    if src_rate as usize == SAMPLE_RATE {
        return samples
            .iter()
            .map(|sample| if sample.is_finite() { *sample } else { 0.0 })
            .collect();
    }
    let output_len = ((samples.len() as u64) * (SAMPLE_RATE as u64) / (src_rate as u64)) as usize;
    if output_len == 0 {
        return Vec::new();
    }
    let ratio = src_rate as f64 / SAMPLE_RATE as f64;
    let cutoff = (SAMPLE_RATE as f64 / src_rate as f64).min(1.0) * 0.94;
    let window_span = (SINC_RADIUS + 1) as f64;
    let sample_count = samples.len() as isize;
    let mut output = Vec::with_capacity(output_len);
    for out_index in 0..output_len {
        let position = out_index as f64 * ratio;
        let center = position.floor() as isize;
        let mut weighted_sum = 0.0_f64;
        let mut weight_total = 0.0_f64;
        for tap in -SINC_RADIUS..=SINC_RADIUS {
            let src_index = center + tap;
            if src_index < 0 || src_index >= sample_count {
                continue;
            }
            let distance = src_index as f64 - position;
            let phase = std::f64::consts::PI * distance * cutoff;
            let sinc = if phase.abs() < 1e-10 {
                1.0
            } else {
                phase.sin() / phase
            };
            let hann = 0.5 + 0.5 * (std::f64::consts::PI * distance / window_span).cos();
            let kernel = sinc * hann * cutoff;
            let sample = samples[src_index as usize];
            let clean = if sample.is_finite() {
                sample as f64
            } else {
                0.0
            };
            weighted_sum += clean * kernel;
            weight_total += kernel;
        }
        let value = if weight_total.abs() > 1e-10 {
            (weighted_sum / weight_total).clamp(-1.0, 1.0) as f32
        } else {
            0.0
        };
        output.push(value);
    }
    output
}

pub struct ChunkedSincResampler {
    src_rate: u32,
    ratio: f64,
    cutoff: f64,
    window_span: f64,
    buffer: Vec<f32>,
    buffer_start: isize,
    total_pushed: usize,
    out_index: usize,
}

impl ChunkedSincResampler {
    pub fn new(src_rate: u32) -> Self {
        let ratio = if src_rate > 0 {
            src_rate as f64 / SAMPLE_RATE as f64
        } else {
            1.0
        };
        let cutoff = if src_rate > SAMPLE_RATE as u32 {
            0.94 / ratio
        } else {
            0.98
        };
        Self {
            src_rate,
            ratio,
            cutoff,
            window_span: SINC_RADIUS as f64 + 1.0,
            buffer: Vec::new(),
            buffer_start: 0,
            total_pushed: 0,
            out_index: 0,
        }
    }

    fn eval_sample(&self, position: f64, available_end: isize) -> f32 {
        let center = position.floor() as isize;
        let mut weighted_sum = 0.0_f64;
        let mut weight_total = 0.0_f64;
        for tap in -SINC_RADIUS..=SINC_RADIUS {
            let src_index = center + tap;
            if src_index < 0 || src_index < self.buffer_start || src_index >= available_end {
                continue;
            }
            let distance = src_index as f64 - position;
            let phase = std::f64::consts::PI * distance * self.cutoff;
            let sinc = if phase.abs() < 1e-10 {
                1.0
            } else {
                phase.sin() / phase
            };
            let hann = 0.5 + 0.5 * (std::f64::consts::PI * distance / self.window_span).cos();
            let kernel = sinc * hann * self.cutoff;
            let sample = self.buffer[(src_index - self.buffer_start) as usize];
            let clean = if sample.is_finite() {
                sample as f64
            } else {
                0.0
            };
            weighted_sum += clean * kernel;
            weight_total += kernel;
        }
        if weight_total.abs() > 1e-10 {
            (weighted_sum / weight_total).clamp(-1.0, 1.0) as f32
        } else {
            0.0
        }
    }

    pub fn push(&mut self, samples: &[f32], output: &mut Vec<f32>) {
        if samples.is_empty() || self.src_rate == 0 {
            return;
        }
        if self.src_rate == SAMPLE_RATE as u32 {
            output.reserve(samples.len());
            for &sample in samples {
                output.push(if sample.is_finite() { sample } else { 0.0 });
            }
            self.total_pushed += samples.len();
            return;
        }
        self.buffer.extend_from_slice(samples);
        self.total_pushed += samples.len();
        let available_end = self.buffer_start + self.buffer.len() as isize;
        loop {
            let position = self.out_index as f64 * self.ratio;
            if position.floor() as isize + SINC_RADIUS >= available_end {
                break;
            }
            output.push(self.eval_sample(position, available_end));
            self.out_index += 1;
        }
        let next_min_needed = ((self.out_index as f64 * self.ratio).floor() as isize - SINC_RADIUS).max(0);
        if next_min_needed > self.buffer_start {
            let drop_count = ((next_min_needed - self.buffer_start) as usize).min(self.buffer.len());
            self.buffer.drain(..drop_count);
            self.buffer_start += drop_count as isize;
        }
    }

    pub fn finish(mut self, output: &mut Vec<f32>) {
        if self.src_rate == SAMPLE_RATE as u32 || self.src_rate == 0 || self.total_pushed == 0 {
            return;
        }
        let target_out_len = ((self.total_pushed as u64).saturating_mul(SAMPLE_RATE as u64)
            / self.src_rate as u64) as usize;
        let available_end = self.buffer_start + self.buffer.len() as isize;
        while self.out_index < target_out_len {
            let position = self.out_index as f64 * self.ratio;
            output.push(self.eval_sample(position, available_end));
            self.out_index += 1;
        }
    }
}

fn compute_mel_frames(pcm_16k: &[f32]) -> Result<(Vec<f32>, usize), String> {
    let frame_count = pcm_16k
        .len()
        .checked_sub(FFT_SIZE)
        .map(|remainder| remainder / FRAME_HOP + 1)
        .unwrap_or(0);
    if frame_count < PATCH_FRAMES {
        return Err("Discogs-EffNet 采样时长不足".into());
    }

    let mut fft = RFft1D::<f32>::new(FFT_SIZE);
    let window: Vec<f32> = (0..FFT_SIZE)
        .map(|index| 0.5 * (1.0 - (2.0 * PI * index as f32 / (FFT_SIZE - 1) as f32).cos()))
        .collect();
    let filters = mel_filterbank();
    let mut frame = vec![0.0f32; FFT_SIZE];
    let mut power_bins = [0.0f32; FFT_SIZE / 2 + 1];
    let mut mel_frames = Vec::with_capacity(frame_count * MEL_BANDS);

    for frame_index in 0..frame_count {
        let offset = frame_index * FRAME_HOP;
        for (index, value) in frame.iter_mut().enumerate() {
            *value = pcm_16k[offset + index] * window[index];
        }
        let spectrum = fft.forward(&frame);
        for (bin, value) in spectrum.iter().take(FFT_SIZE / 2 + 1).enumerate() {
            power_bins[bin] = value.re * value.re + value.im * value.im;
        }
        let mut bands = [0.0f32; MEL_BANDS];
        for (band, entries) in filters.iter().enumerate() {
            let mut band_energy = 0.0f32;
            for &(bin, weight) in entries {
                band_energy += power_bins[bin] * weight;
            }
            bands[band] = (1.0 + 10_000.0 * band_energy).log10();
        }
        mel_frames.extend_from_slice(&bands);
    }

    Ok((mel_frames, frame_count))
}

fn slice_rms(samples: &[f32]) -> f64 {
    if samples.is_empty() {
        return 0.0;
    }
    let energy: f64 = samples
        .iter()
        .map(|&sample| {
            let clean = if sample.is_finite() { sample as f64 } else { 0.0 };
            clean * clean
        })
        .sum();
    (energy / samples.len() as f64).sqrt()
}

/// Builds contiguous `[patch, frame, mel]` values for 16 kHz mono PCM.
pub fn prepare_patch_tensor(pcm_16k: &[f32]) -> Result<(Vec<f32>, usize), String> {
    let (mel_frames, frame_count) = compute_mel_frames(pcm_16k)?;
    let last_start = frame_count - PATCH_FRAMES;
    let starts: Vec<usize> = (0..=last_start).step_by(PATCH_HOP).collect();
    if starts.is_empty() {
        return Err("Discogs-EffNet 未生成有效音频片段".into());
    }

    let patch_len = PATCH_FRAMES * MEL_BANDS;
    let mut tensor = Vec::with_capacity(starts.len() * patch_len);
    for start in starts {
        let begin = start * MEL_BANDS;
        let end = begin + patch_len;
        tensor.extend_from_slice(&mel_frames[begin..end]);
    }
    let patch_count = tensor.len() / patch_len;
    Ok((tensor, patch_count))
}

pub fn prepare_full_track_patches(pcm_16k: &[f32]) -> Result<(Vec<f32>, usize, f64), String> {
    let (mel_frames, frame_count) = compute_mel_frames(pcm_16k)?;
    let last_start = frame_count - PATCH_FRAMES;
    let patch_hop = if pcm_16k.len() <= SHORT_CLIP_MAX_SAMPLES {
        PATCH_HOP
    } else {
        FULL_TRACK_PATCH_HOP
    };
    let candidate_starts: Vec<usize> = (0..=last_start).step_by(patch_hop).collect();
    if candidate_starts.is_empty() {
        return Err("Discogs-EffNet 未生成有效音频片段".into());
    }

    let patch_samples = (PATCH_FRAMES - 1) * FRAME_HOP + FFT_SIZE;
    let scored_starts: Vec<(usize, f64)> = candidate_starts
        .into_iter()
        .map(|start_frame| {
            let sample_begin = start_frame * FRAME_HOP;
            let sample_end = (sample_begin + patch_samples).min(pcm_16k.len());
            (start_frame, slice_rms(&pcm_16k[sample_begin..sample_end]))
        })
        .collect();

    let song_rms = slice_rms(pcm_16k);
    let adaptive_floor = PATCH_SILENCE_RMS_FLOOR.max((song_rms * 0.15).min(0.02));
    let mut active: Vec<(usize, f64)> = scored_starts
        .iter()
        .copied()
        .filter(|&(_, rms)| rms >= adaptive_floor)
        .collect();
    if active.is_empty() {
        active = scored_starts
            .into_iter()
            .filter(|&(_, rms)| rms >= PATCH_SILENCE_RMS_FLOOR)
            .collect();
    }
    if active.is_empty() {
        return Err("silent-audio".into());
    }

    let selected: Vec<(usize, f64)> = if active.len() > MAX_FULL_TRACK_PATCHES {
        let last_index = active.len() - 1;
        (0..MAX_FULL_TRACK_PATCHES)
            .map(|slot| {
                let index = (slot * last_index) / (MAX_FULL_TRACK_PATCHES - 1);
                active[index]
            })
            .collect()
    } else {
        active
    };

    let patch_len = PATCH_FRAMES * MEL_BANDS;
    let mut tensor = Vec::with_capacity(selected.len() * patch_len);
    let mut rms_sum = 0.0_f64;
    for &(start_frame, rms) in &selected {
        let begin = start_frame * MEL_BANDS;
        let end = begin + patch_len;
        tensor.extend_from_slice(&mel_frames[begin..end]);
        rms_sum += rms;
    }
    let patch_count = selected.len();
    let active_rms = rms_sum / patch_count as f64;
    Ok((tensor, patch_count, active_rms))
}

fn normalize_prediction_row(values: &mut [f32]) -> Result<(), String> {
    if values.iter().any(|value| !value.is_finite()) {
        return Err("Discogs-EffNet 输出包含非有限数值".into());
    }
    if values.iter().all(|value| (0.0..=1.0).contains(value)) {
        return Ok(());
    }

    for value in values.iter_mut() {
        let logit = (*value as f64).clamp(-60.0, 60.0);
        *value = (1.0 / (1.0 + (-logit).exp())) as f32;
    }
    Ok(())
}

fn labels_from_predictions(
    predictions: &[f32],
    patch_count: usize,
) -> Result<Vec<AudioTagLabel>, String> {
    if patch_count == 0 || predictions.len() != patch_count * CLASS_COUNT {
        return Err(format!(
            "Discogs-EffNet 输出维度不符：预期 {}，实际 {}",
            patch_count * CLASS_COUNT,
            predictions.len()
        ));
    }

    let classes = genre_classes()?;
    let mut average = vec![0.0f64; CLASS_COUNT];
    for row in predictions.as_chunks::<CLASS_COUNT>().0 {
        let mut probabilities = row.to_vec();
        normalize_prediction_row(&mut probabilities)?;
        for (score, probability) in average.iter_mut().zip(probabilities) {
            *score += probability as f64 / patch_count as f64;
        }
    }

    let mut ranked: Vec<usize> = (0..CLASS_COUNT).collect();
    ranked.sort_unstable_by(|left, right| average[*right].total_cmp(&average[*left]));
    Ok(ranked
        .into_iter()
        .take(MAX_LABELS)
        .map(|index| AudioTagLabel {
            id: Some(format!("discogs:{index}")),
            name: classes[index].clone(),
            prob: average[index].clamp(0.0, 1.0),
        })
        .collect())
}

pub struct DiscogsModel {
    session: DiscogsOrtSession,
}

impl DiscogsModel {
    pub fn load(runtime_path: &Path, model_path: &Path) -> Result<Self, String> {
        let session = DiscogsOrtSession::load(runtime_path, model_path)
            .map_err(|error| format!("Discogs-EffNet 初始化失败：{error}"))?;
        Ok(Self { session })
    }

    pub fn infer(&self, pcm_16k: &[f32]) -> Result<Vec<AudioTagLabel>, String> {
        let (tensor, patch_count) = prepare_patch_tensor(pcm_16k)?;
        let cancel = AtomicBool::new(false);
        self.infer_batched(&tensor, patch_count, &cancel)
    }

    pub fn infer_full_track(
        &self,
        pcm_16k: &[f32],
        cancel: &AtomicBool,
    ) -> Result<(Vec<AudioTagLabel>, f64), String> {
        if cancel.load(Ordering::SeqCst) {
            return Err("cancelled".into());
        }
        let (tensor, patch_count, active_rms) = prepare_full_track_patches(pcm_16k)?;
        let labels = self.infer_batched(&tensor, patch_count, cancel)?;
        Ok((labels, active_rms))
    }

    fn infer_batched(
        &self,
        tensor: &[f32],
        patch_count: usize,
        cancel: &AtomicBool,
    ) -> Result<Vec<AudioTagLabel>, String> {
        if patch_count == 0 {
            return Err("Discogs-EffNet 未生成有效音频片段".into());
        }
        let patch_len = PATCH_FRAMES * MEL_BANDS;
        let mut all_outputs = Vec::with_capacity(patch_count * CLASS_COUNT);
        let mut start_patch = 0usize;
        while start_patch < patch_count {
            if cancel.load(Ordering::SeqCst) {
                return Err("cancelled".into());
            }
            let batch_patches = (patch_count - start_patch).min(MAX_INFER_BATCH);
            let begin = start_patch * patch_len;
            let end = begin + batch_patches * patch_len;
            let mut batch_tensor = tensor[begin..end].to_vec();
            let shape = [batch_patches as i64, PATCH_FRAMES as i64, MEL_BANDS as i64];
            let batch_output = self
                .session
                .infer_activations(&mut batch_tensor, &shape, batch_patches * CLASS_COUNT)
                .map_err(|error| format!("Discogs-EffNet 推理失败：{error}"))?;
            all_outputs.extend_from_slice(&batch_output);
            start_patch += batch_patches;
        }
        let labels = labels_from_predictions(&all_outputs, patch_count)?;
        if labels.is_empty() {
            return Err("Discogs-EffNet 推理结果为空".into());
        }
        Ok(labels)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prepares_six_point_four_seconds_as_five_overlapping_effnet_patches() {
        let pcm = vec![0.0f32; 16_000 * 64 / 10];
        let (tensor, patch_count) = prepare_patch_tensor(&pcm).unwrap();
        assert_eq!(patch_count, 5);
        assert_eq!(tensor.len(), patch_count * PATCH_FRAMES * MEL_BANDS);
        assert!(tensor.iter().all(|value| value.is_finite()));
    }

    #[test]
    fn rejects_audio_shorter_than_one_effnet_patch() {
        let pcm = vec![0.0f32; 16_000];
        assert!(prepare_patch_tensor(&pcm).is_err());
    }

    #[test]
    fn averages_patch_predictions_and_keeps_discogs_class_identity() {
        let mut values = vec![0.0f32; 2 * CLASS_COUNT];
        values[3] = 1.0;
        values[CLASS_COUNT + 3] = 1.0;
        values[5] = 0.2;
        values[CLASS_COUNT + 5] = 0.2;
        let labels = labels_from_predictions(&values, 2).unwrap();
        assert_eq!(labels[0].id.as_deref(), Some("discogs:3"));
        assert_eq!(labels.len(), MAX_LABELS);
    }

    #[test]
    fn slaney_mel_points_match_essentia_linear_and_log_regions() {
        let points = make_mel_points();
        assert_eq!(points.len(), MEL_BANDS + 2);
        assert!(points[0].abs() < 1e-9);
        assert!((points[MEL_BANDS + 1] - 8_000.0).abs() < 1e-6);
        let step_low = points[2] - points[1];
        let step_mid = points[16] - points[15];
        assert!((step_low - step_mid).abs() < 1e-6);
        let ratio_high_a = points[80] / points[79];
        let ratio_high_b = points[95] / points[94];
        assert!((ratio_high_a - ratio_high_b).abs() < 1e-6);
    }

    #[test]
    fn unit_tri_filterbank_normalizes_high_bands_against_bandwidth() {
        let filters = mel_filterbank();
        let low_weight_sum: f32 = filters[10].iter().map(|&(_, weight)| weight).sum();
        let high_weight_sum: f32 = filters[90].iter().map(|&(_, weight)| weight).sum();
        assert!(low_weight_sum < 0.05, "expected unit_tri low sum, got {low_weight_sum}");
        assert!(high_weight_sum < 0.05, "expected unit_tri high sum, got {high_weight_sum}");
        assert!(
            (high_weight_sum / low_weight_sum - 1.0).abs() < 0.15,
            "expected balanced frequency density, low={low_weight_sum} high={high_weight_sum}"
        );
    }

    #[test]
    fn resample_to_16k_sinc_attenuates_aliasing_above_nyquist() {
        let src_rate = 48_000u32;
        let sample_count = src_rate as usize;
        let passband: Vec<f32> = (0..sample_count)
            .map(|index| (2.0 * PI * 1_000.0 * index as f32 / src_rate as f32).sin())
            .collect();
        let stopband: Vec<f32> = (0..sample_count)
            .map(|index| (2.0 * PI * 12_000.0 * index as f32 / src_rate as f32).sin())
            .collect();
        let pass_out = resample_to_16k_sinc(&passband, src_rate);
        let stop_out = resample_to_16k_sinc(&stopband, src_rate);
        assert_eq!(pass_out.len(), SAMPLE_RATE);
        assert_eq!(stop_out.len(), SAMPLE_RATE);
        let pass_rms = (pass_out[100..pass_out.len() - 100]
            .iter()
            .map(|sample| (*sample as f64) * (*sample as f64))
            .sum::<f64>()
            / (pass_out.len() - 200) as f64)
            .sqrt();
        let stop_rms = (stop_out[100..stop_out.len() - 100]
            .iter()
            .map(|sample| (*sample as f64) * (*sample as f64))
            .sum::<f64>()
            / (stop_out.len() - 200) as f64)
            .sqrt();
        assert!(pass_rms > 0.65, "passband RMS dropped: {pass_rms}");
        assert!(stop_rms < 0.01, "stopband aliasing leaked: {stop_rms}");
    }

    #[test]
    fn normalize_prediction_row_uses_sigmoid_for_logits() {
        let mut logits = vec![-6.0f32; CLASS_COUNT];
        logits[10] = 2.0;
        logits[20] = 2.0;
        normalize_prediction_row(&mut logits).unwrap();
        let expected = (1.0 / (1.0 + (-2.0_f64).exp())) as f32;
        assert!((logits[10] - expected).abs() < 1e-5);
        assert!((logits[20] - expected).abs() < 1e-5);
    }

    #[test]
    fn chunked_sinc_resampler_matches_one_shot_resampler() {
        let src_rate = 44_100u32;
        let input: Vec<f32> = (0..src_rate as usize)
            .map(|index| {
                let time = index as f32 / src_rate as f32;
                0.6 * (2.0 * PI * 440.0 * time).sin() + 0.3 * (2.0 * PI * 1_760.0 * time).cos()
            })
            .collect();
        let expected = resample_to_16k_sinc(&input, src_rate);
        let mut streamed = Vec::new();
        let mut resampler = ChunkedSincResampler::new(src_rate);
        for chunk in input.chunks(1_024) {
            resampler.push(chunk, &mut streamed);
        }
        resampler.finish(&mut streamed);
        assert_eq!(streamed.len(), expected.len());
        let max_diff = streamed
            .iter()
            .zip(&expected)
            .map(|(left, right)| (left - right).abs())
            .fold(0.0f32, f32::max);
        assert!(max_diff < 1e-5, "chunked sinc drift too large: {max_diff}");
    }

    #[test]
    fn prepare_full_track_patches_filters_silence_and_caps_patch_count() {
        let total_samples = SAMPLE_RATE * 180;
        let mut pcm = vec![0.0f32; total_samples];
        for (index, sample) in pcm.iter_mut().enumerate().skip(SAMPLE_RATE * 20).take(SAMPLE_RATE * 140) {
            *sample = 0.25 * (2.0 * PI * 330.0 * index as f32 / SAMPLE_RATE as f32).sin();
        }
        let (tensor, patch_count, active_rms) = prepare_full_track_patches(&pcm).unwrap();
        assert_eq!(patch_count, MAX_FULL_TRACK_PATCHES);
        assert_eq!(tensor.len(), MAX_FULL_TRACK_PATCHES * PATCH_FRAMES * MEL_BANDS);
        assert!(active_rms > 0.12);
    }

    #[test]
    fn prepare_full_track_patches_rejects_pure_silence() {
        let pcm = vec![0.0f32; SAMPLE_RATE * 30];
        let err = prepare_full_track_patches(&pcm).unwrap_err();
        assert_eq!(err, "silent-audio");
    }
}
