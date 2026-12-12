//! `acoustic-v1` 纯 Rust 声学频谱与节拍提取器。
//!
//! 与 `qt-uniappx`（Android `PlaybackStyleEngine.kt` / iOS `QtIOSPlaybackStyle.swift`）保持逐公式对齐：
//! - 输入：解码后、EQ/响度均衡/系统音量之前的单声道 `f32` PCM（[-1.0, 1.0]），重采样至 16000 Hz，
//!   采样窗 6400 ms（102400 样本）。
//! - 频谱：1024-pt Hann 窗 STFT（hop=256，bin 宽 15.625 Hz），`bin 1..=495` 计算 6 频段功率占比（同分母，总和=1）
//!   与幅度加权质心（Hz）；`bin 12..=360` 计算线性 Wiener 熵平坦度。
//! - 动态：100 ms 非静音块 `min(12.0, peak / rms)` 线性峰值因子均值（非 dB）。
//! - 节拍：62.5 Hz 频谱通量起音率（次/秒）与 60–185 BPM 归一化自相关强度。

use chfft::RFft1D;
use serde::{Deserialize, Serialize};
use std::f32::consts::PI;

pub const TARGET_SAMPLE_RATE: u32 = 16_000;
pub const TARGET_DURATION_MS: u32 = 6_400;
pub const TARGET_SAMPLES: usize =
    (TARGET_SAMPLE_RATE as usize * TARGET_DURATION_MS as usize) / 1_000;
pub const FEATURE_VERSION: &str = "acoustic-v1";

const FFT_SIZE: usize = 1024;
const HOP_SIZE: usize = 256;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AcousticBands {
    pub sub_bass: f64,
    pub bass: f64,
    pub low_mid: f64,
    pub mid_vocal: f64,
    pub high_presence: f64,
    pub air: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AcousticSummary {
    pub rms: f64,
    pub bpm: u16,
    pub beat_strength: f64,
    pub centroid_hz: f64,
    pub flatness: f64,
    pub crest_factor: f64,
    pub onset_rate: f64,
    pub bands: AcousticBands,
}

/// 线性重采样单声道 `f32` PCM 至 16 kHz（与移动端同口径）。
pub fn resample_to_16k(mono: &[f32], src_rate: u32) -> Vec<f32> {
    if mono.is_empty() || src_rate == 0 {
        return Vec::new();
    }
    if src_rate == TARGET_SAMPLE_RATE {
        return mono.to_vec();
    }
    let ratio = src_rate as f64 / TARGET_SAMPLE_RATE as f64;
    let out_len = ((mono.len() as f64) / ratio).floor().max(1.0) as usize;
    let mut out = Vec::with_capacity(out_len);
    let last_idx = mono.len() - 1;
    for i in 0..out_len {
        let pos = i as f64 * ratio;
        let idx = (pos as usize).min(last_idx);
        let next = (idx + 1).min(last_idx);
        let frac = (pos - idx as f64) as f32;
        out.push(mono[idx] + (mono[next] - mono[idx]) * frac);
    }
    out
}

/// 计算块 RMS（用于静音帧跳过判定）。
pub fn block_rms(samples: &[f32]) -> f64 {
    if samples.is_empty() {
        return 0.0;
    }
    let energy: f64 = samples.iter().map(|&s| (s as f64) * (s as f64)).sum();
    (energy / samples.len() as f64).sqrt()
}

/// 对已重采样至 16 kHz 的单声道 `f32` PCM 提取 `acoustic-v1` 完整原始特征。
pub fn analyze_pcm_16k(samples: &[f32]) -> AcousticSummary {
    if samples.len() < FFT_SIZE {
        return AcousticSummary {
            rms: block_rms(samples),
            bpm: 0,
            beat_strength: 0.0,
            centroid_hz: 0.0,
            flatness: 0.0,
            crest_factor: 1.0,
            onset_rate: 0.0,
            bands: AcousticBands {
                sub_bass: 0.0,
                bass: 0.0,
                low_mid: 0.0,
                mid_vocal: 0.0,
                high_presence: 0.0,
                air: 0.0,
            },
        };
    }

    let overall_rms = block_rms(samples);

    // 100 ms 非静音块线性峰值因子均值（上限 12.0）
    let block_len = (TARGET_SAMPLE_RATE as usize) / 10;
    let mut crest_sum = 0.0f64;
    let mut crest_cnt = 0usize;
    let mut offset = 0usize;
    while offset + block_len <= samples.len() {
        let slice = &samples[offset..offset + block_len];
        let mut sq = 0.0f64;
        let mut peak = 0.0f64;
        for &s in slice {
            let v = (s as f64).abs();
            sq += v * v;
            if v > peak {
                peak = v;
            }
        }
        let rms = (sq / block_len as f64).sqrt();
        if rms > 1e-4 {
            crest_sum += (peak / rms).min(12.0);
            crest_cnt += 1;
        }
        offset += block_len;
    }
    let crest_factor = if crest_cnt > 0 {
        (crest_sum / crest_cnt as f64).max(1.0)
    } else {
        1.0
    };

    let mut hann = Vec::with_capacity(FFT_SIZE);
    for i in 0..FFT_SIZE {
        let w = 0.5 * (1.0 - (2.0 * PI * i as f32 / (FFT_SIZE as f32 - 1.0)).cos());
        hann.push(w);
    }

    let num_frames = (samples.len() - FFT_SIZE) / HOP_SIZE + 1;
    let mut fft = RFft1D::<f32>::new(FFT_SIZE);
    let mut frame_buf = vec![0.0f32; FFT_SIZE];
    let mut prev_mag = vec![0.0f64; FFT_SIZE / 2 + 1];
    let mut onset_env = Vec::with_capacity(num_frames);

    let bin_hz = TARGET_SAMPLE_RATE as f64 / FFT_SIZE as f64;
    let mut sub_bass_sum = 0.0f64;
    let mut bass_sum = 0.0f64;
    let mut low_mid_sum = 0.0f64;
    let mut mid_vocal_sum = 0.0f64;
    let mut high_pres_sum = 0.0f64;
    let mut air_sum = 0.0f64;
    let mut centroid_weighted = 0.0f64;
    let mut centroid_total = 0.0f64;
    let mut flatness_sum = 0.0f64;
    let mut flatness_cnt = 0usize;

    for f in 0..num_frames {
        let start = f * HOP_SIZE;
        for i in 0..FFT_SIZE {
            frame_buf[i] = samples[start + i] * hann[i];
        }
        let spectrum = fft.forward(&frame_buf);
        let mut flux = 0.0f64;
        let mut flat_log_sum = 0.0f64;
        let mut flat_lin_sum = 0.0f64;
        let mut flat_bins = 0usize;

        let max_bin = 495usize.min(spectrum.len().saturating_sub(1));
        for k in 1..=max_bin {
            let re = spectrum[k].re as f64;
            let im = spectrum[k].im as f64;
            let power = re * re + im * im;
            let mag = power.sqrt();

            let diff = mag - prev_mag[k];
            if diff > 0.0 {
                flux += diff;
            }
            prev_mag[k] = mag;

            if k <= 6 {
                sub_bass_sum += power;
            } else if k <= 15 {
                bass_sum += power;
            } else if k <= 40 {
                low_mid_sum += power;
            } else if k <= 180 {
                mid_vocal_sum += power;
            } else if k <= 360 {
                high_pres_sum += power;
            } else {
                air_sum += power;
            }

            centroid_weighted += (k as f64) * bin_hz * mag;
            centroid_total += mag;

            if (12..=360).contains(&k) {
                flat_log_sum += (power + 1e-12).ln();
                flat_lin_sum += power;
                flat_bins += 1;
            }
        }
        onset_env.push(flux);

        if flat_bins > 0 && flat_lin_sum > 1e-12 {
            let geo = (flat_log_sum / flat_bins as f64).exp();
            let arith = flat_lin_sum / flat_bins as f64;
            flatness_sum += (geo / arith).clamp(0.0, 1.0);
            flatness_cnt += 1;
        }
    }

    let total_power =
        (sub_bass_sum + bass_sum + low_mid_sum + mid_vocal_sum + high_pres_sum + air_sum)
            .max(1e-12);
    let centroid_hz = if centroid_total > 1e-9 {
        centroid_weighted / centroid_total
    } else {
        0.0
    };
    let flatness = if flatness_cnt > 0 {
        flatness_sum / flatness_cnt as f64
    } else {
        0.0
    };
    let (bpm, beat_strength, onset_rate) = estimate_tempo(&onset_env);

    AcousticSummary {
        rms: overall_rms,
        bpm,
        beat_strength,
        centroid_hz,
        flatness,
        crest_factor,
        onset_rate,
        bands: AcousticBands {
            sub_bass: sub_bass_sum / total_power,
            bass: bass_sum / total_power,
            low_mid: low_mid_sum / total_power,
            mid_vocal: mid_vocal_sum / total_power,
            high_presence: high_pres_sum / total_power,
            air: air_sum / total_power,
        },
    }
}

fn estimate_tempo(env: &[f64]) -> (u16, f64, f64) {
    if env.len() < 80 {
        return (0, 0.0, 0.0);
    }
    let env_rate = TARGET_SAMPLE_RATE as f64 / HOP_SIZE as f64;
    let mut novelty = vec![0.0f64; env.len()];
    let win = 8usize;
    for i in 0..env.len() {
        let lo = i.saturating_sub(win);
        let hi = (i + win).min(env.len() - 1);
        let mut sum = 0.0;
        let cnt = (hi - lo + 1).max(1);
        for &v in &env[lo..=hi] {
            sum += v;
        }
        let d = env[i] - (sum / cnt as f64);
        novelty[i] = d.max(0.0);
    }
    let mean_nov = novelty.iter().sum::<f64>() / novelty.len() as f64;
    let energy0: f64 = novelty.iter().map(|v| v * v).sum();
    if energy0 <= 1e-9 {
        return (0, 0.0, 0.0);
    }

    let mut peaks = 0usize;
    let peak_thresh = mean_nov * 1.85;
    let mut last_peak: isize = -6;
    for i in 1..novelty.len() - 1 {
        if novelty[i] > peak_thresh
            && novelty[i] >= novelty[i - 1]
            && novelty[i] >= novelty[i + 1]
            && (i as isize) - last_peak >= 5
        {
            peaks += 1;
            last_peak = i as isize;
        }
    }
    let duration_sec = novelty.len() as f64 / env_rate;
    let onset_rate = if duration_sec > 0.5 {
        peaks as f64 / duration_sec
    } else {
        0.0
    };

    let min_lag = (env_rate * 60.0 / 185.0).round() as usize;
    let max_lag = (env_rate * 60.0 / 60.0).round() as usize;
    let mut acf = vec![0.0f64; max_lag * 2 + 2];
    let acf_hi = (acf.len() - 1).min(novelty.len() / 2);
    for lag in (min_lag / 2).max(1)..=acf_hi {
        let mut s = 0.0;
        let limit = novelty.len() - lag;
        for i in 0..limit {
            s += novelty[i] * novelty[i + lag];
        }
        acf[lag] = s / energy0;
    }

    let mut best_lag = 0usize;
    let mut best_score = 0.0f64;
    let mut best_raw = 0.0f64;
    let search_hi = max_lag.min(novelty.len() / 2);
    for lag in min_lag..=search_hi {
        let bpm_cand = 60.0 * env_rate / lag as f64;
        let log_diff = (bpm_cand / 120.0).ln() / 2.0f64.ln();
        let prior = (-0.5 * (log_diff / 0.52).powi(2)).exp();
        let double_lag = if lag * 2 < acf.len() {
            acf[lag * 2]
        } else {
            0.0
        };
        let half_lag = if lag / 2 >= 1 { acf[lag / 2] } else { 0.0 };
        let combined = acf[lag] + 0.35 * double_lag + 0.18 * half_lag;
        let score = combined * (0.65 + 0.35 * prior);
        if score > best_score {
            best_score = score;
            best_lag = lag;
            best_raw = acf[lag];
        }
    }

    if best_lag == 0 || best_raw < 0.06 {
        return (0, best_raw.clamp(0.0, 1.0), onset_rate);
    }
    let bpm = (60.0 * env_rate / best_lag as f64)
        .round()
        .clamp(60.0, 185.0) as u16;
    (bpm, best_raw.clamp(0.0, 1.0), onset_rate)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pure_sine_reports_expected_centroid_low_flatness_and_unit_band_sum() {
        let mut pcm = Vec::with_capacity(TARGET_SAMPLES);
        for i in 0..TARGET_SAMPLES {
            let t = i as f32 / TARGET_SAMPLE_RATE as f32;
            pcm.push(0.5 * (2.0 * PI * 1000.0 * t).sin());
        }
        let summary = analyze_pcm_16k(&pcm);
        assert!((summary.rms - 0.5 / 2.0f64.sqrt()).abs() < 0.02);
        assert!(
            (summary.centroid_hz - 1000.0).abs() < 40.0,
            "got {}",
            summary.centroid_hz
        );
        assert!(summary.flatness < 0.08, "got {}", summary.flatness);
        assert!(summary.bands.mid_vocal > 0.90);
        let band_sum = summary.bands.sub_bass
            + summary.bands.bass
            + summary.bands.low_mid
            + summary.bands.mid_vocal
            + summary.bands.high_presence
            + summary.bands.air;
        assert!((band_sum - 1.0).abs() < 1e-6);
        assert!((summary.crest_factor - 2.0f64.sqrt()).abs() < 0.15);
    }

    #[test]
    fn periodic_kick_train_detects_120_bpm() {
        let mut pcm = vec![0.0f32; TARGET_SAMPLES];
        let period = TARGET_SAMPLE_RATE as usize / 2;
        for beat in 0..(TARGET_SAMPLES / period) {
            let start = beat * period;
            for k in 0..960 {
                if start + k < pcm.len() {
                    let env = (-(k as f32) / 220.0).exp();
                    let tone = (2.0 * PI * 90.0 * k as f32 / TARGET_SAMPLE_RATE as f32).sin();
                    pcm[start + k] = 0.8 * env * tone;
                }
            }
        }
        let summary = analyze_pcm_16k(&pcm);
        assert!(
            (116..=124).contains(&summary.bpm),
            "expected ~120 BPM, got {} (beat_strength={})",
            summary.bpm,
            summary.beat_strength
        );
        assert!(summary.beat_strength > 0.25);
        assert!(summary.onset_rate > 1.2);
    }

    #[test]
    fn resample_44100_to_16000_preserves_duration() {
        let src = vec![0.25f32; 44_100];
        let out = resample_to_16k(&src, 44_100);
        assert!((out.len() as isize - 16_000).abs() <= 2);
        assert!((out[8000] - 0.25).abs() < 1e-5);
    }
}
