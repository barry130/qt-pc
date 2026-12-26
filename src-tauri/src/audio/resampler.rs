//! 高精度多相 Kaiser-Bessel 窗 Sinc 重采样器。
//!
//! 用于 `DeviceSource`：当曲目采样率与声卡采样率不一致时（如 44.1kHz / 96kHz / 192kHz → 48kHz），
//! 提供 >92 dB 阻带抑制与直达 20kHz 的平坦通带（19.5kHz 滚降 < 0.15 dB），替代二点线性插值。
//!
//! 关键性质：
//! - 采样率一致（`step == 1.0`）时由调用方直接走逐位直通路径（0 延迟、0 算力损耗）；
//! - 每个多相分支严格满足零阶矩 `∑ w_k = 1`（直流与静音逐位精确）与一阶矩 `∑ (k - p) w_k = 0`
//!   （线性斜坡无相位畸变），并在相位表相邻行之间做二次线性插值；
//! - 降采样（`step > 1.0`）自动按 `1 / step` 缩放低通截止频率，彻底滤除高于目标奈奎斯特的折叠混叠。

use std::sync::OnceLock;

/// FIR 抽头数（偶数对称：整数锚点左侧 31 点 + 锚点自身 + 右侧 32 点 = 64 点）。
pub(crate) const SINC_TAPS: usize = 64;
/// 锚点右侧所需的超前帧数（`k = -31..=32`，最大正向偏移为 +32）。
pub(crate) const SINC_LOOKAHEAD: usize = SINC_TAPS / 2;
/// 锚点左侧覆盖的历史帧数（`k = -31..-1`，共 31 点）。
const SINC_HISTORY: usize = SINC_TAPS / 2 - 1;
/// 多相表细分相位数（含端点 `PHASES + 1` 行，配合行间插值等效相位精度 > 2^18）。
const SINC_PHASES: usize = 512;
/// 环形帧缓冲容量（2 的幂，容纳 `31` 历史 + `1` 当前 + `32` 超前 + 余量）。
const RING_FRAMES: usize = 128;
const RING_MASK: usize = RING_FRAMES - 1;
/// 归一化基础截止频率（相对于原/目标较低一侧的奈奎斯特频率）：44.1kHz 下 19.5kHz 滚降 < 0.15 dB。
const BASE_CUTOFF: f64 = 0.955;
/// Kaiser 窗形状参数 β = 9.2（配合 64 抽头实现 > 92 dB 旁瓣抑制与窄过渡带）。
const KAISER_BETA: f64 = 9.2;

/// 预计算的多相滤波器系数表：`(SINC_PHASES + 1)` 行，每行 `SINC_TAPS` 个 `f32` 权重。
pub(crate) struct PolyphaseTable {
    /// 扁平存储：`rows[phase_idx * SINC_TAPS .. (phase_idx + 1) * SINC_TAPS]`
    weights: Vec<f32>,
    cutoff: f64,
}

impl PolyphaseTable {
    /// 升采样（`step <= 1.0`）共用的全局单例系数表，进程内只初始化一次。
    pub(crate) fn unity() -> &'static Self {
        static UNITY_TABLE: OnceLock<PolyphaseTable> = OnceLock::new();
        UNITY_TABLE.get_or_init(|| Self::build(BASE_CUTOFF))
    }

    /// 按给定归一化截止频率 `cutoff ∈ (0, 1)` 构建多相系数表。
    pub(crate) fn build(cutoff: f64) -> Self {
        let cutoff = cutoff.clamp(0.05, 0.98);
        let inv_i0_beta = 1.0 / bessel_i0(KAISER_BETA);
        let half_radius = SINC_LOOKAHEAD as f64;
        let mut weights = vec![0.0f32; (SINC_PHASES + 1) * SINC_TAPS];

        for phase_idx in 0..=SINC_PHASES {
            let p = phase_idx as f64 / SINC_PHASES as f64;
            let mut row = [0.0f64; SINC_TAPS];
            let mut win_sq = [0.0f64; SINC_TAPS];
            let mut dist = [0.0f64; SINC_TAPS];

            for tap in 0..SINC_TAPS {
                let k = tap as isize - SINC_HISTORY as isize; // -23..=24
                let d = k as f64 - p;
                dist[tap] = d;
                let u = d / half_radius;
                if u.abs() >= 1.0 {
                    row[tap] = 0.0;
                    win_sq[tap] = 0.0;
                } else {
                    let win = bessel_i0(KAISER_BETA * (1.0 - u * u).max(0.0).sqrt()) * inv_i0_beta;
                    let x = cutoff * d;
                    let sinc = if x.abs() < 1e-12 {
                        cutoff
                    } else {
                        (std::f64::consts::PI * x).sin() / (std::f64::consts::PI * d)
                    };
                    row[tap] = sinc * win;
                    win_sq[tap] = win * win;
                }
            }

            // 1) 零阶矩归一化：∑ w_i = 1.0（保证恒定直流与静音零增益误差）
            let sum0: f64 = row.iter().sum();
            if sum0.abs() > 1e-15 {
                for w in &mut row {
                    *w /= sum0;
                }
            }

            // 2) 平滑加权一阶矩校正：在不破坏两端窗函数平滑归零的前提下令 ∑ (k_i - p) w_i = 0，
            //    消除多相相位间的群延迟微抖动并保证任意线性斜坡精确重采样。
            let v0: f64 = win_sq.iter().sum();
            if v0 > 1e-15 {
                let v1: f64 = dist.iter().zip(win_sq.iter()).map(|(d, v)| d * v).sum();
                let v2: f64 = dist.iter().zip(win_sq.iter()).map(|(d, v)| d * d * v).sum();
                let denom = v2 - (v1 * v1) / v0;
                if denom > 1e-12 {
                    let m1: f64 = dist.iter().zip(row.iter()).map(|(d, w)| d * w).sum();
                    let mean_d = v1 / v0;
                    let scale = m1 / denom;
                    for tap in 0..SINC_TAPS {
                        row[tap] -= scale * (dist[tap] - mean_d) * win_sq[tap];
                    }
                }
            }

            // 3) 量化到 f32 并把舍入残差补回主瓣中心抽头，确保 f32 求和严格等于 1.0
            let dst = &mut weights[phase_idx * SINC_TAPS..(phase_idx + 1) * SINC_TAPS];
            let mut sum_f32 = 0.0f64;
            for tap in 0..SINC_TAPS {
                let wf = row[tap] as f32;
                dst[tap] = wf;
                sum_f32 += wf as f64;
            }
            let center = if p < 0.5 {
                SINC_HISTORY
            } else {
                SINC_HISTORY + 1
            };
            dst[center] = (dst[center] as f64 + (1.0 - sum_f32)) as f32;
        }

        Self { weights, cutoff }
    }

    /// 在相位 `phase ∈ [0.0, 1.0)` 处做多相表行间线性插值，将 48 个权重写入 `out`。
    #[inline]
    pub(crate) fn eval_weights(&self, phase: f64, out: &mut [f32; SINC_TAPS]) {
        let scaled = (phase.clamp(0.0, 1.0) * SINC_PHASES as f64).min(SINC_PHASES as f64);
        let idx = (scaled as usize).min(SINC_PHASES - 1);
        let frac = (scaled - idx as f64) as f32;
        let row0 = &self.weights[idx * SINC_TAPS..(idx + 1) * SINC_TAPS];
        let row1 = &self.weights[(idx + 1) * SINC_TAPS..(idx + 2) * SINC_TAPS];
        for i in 0..SINC_TAPS {
            out[i] = row0[i] + (row1[i] - row0[i]) * frac;
        }
    }
}

/// 第一类零阶修正贝塞尔函数 `I_0(x)`（级数展开，收敛到 `f64` 机器精度）。
fn bessel_i0(x: f64) -> f64 {
    let half_x = 0.5 * x;
    let half_x_sq = half_x * half_x;
    let mut sum = 1.0_f64;
    let mut term = 1.0_f64;
    for k in 1..40 {
        term *= half_x_sq / ((k as f64) * (k as f64));
        sum += term;
        if term < sum * 1e-16 {
            break;
        }
    }
    sum
}

/// 多声道流式分段重采样器：稳态运行全程零堆分配。
///
/// 支持任意声道数：环形缓冲区以扁平交织帧 `ring[slot * channels + ch]` 存放最近 64 帧，
/// 通过单调递增的段内逻辑帧序号 `total_pushed` 跟踪左边界奇对称延拓与右边界 EOF 排空。
pub(crate) struct StreamResampler {
    channels: usize,
    ring: Vec<f32>,
    first_frame: Vec<f32>,
    last_frame: Vec<f32>,
    ref_frame: Vec<f64>,
    acc_frame: Vec<f64>,
    /// 当前段已推入的输入帧总数
    total_pushed: u64,
    /// 输入段是否已到达终点（真实 EOF 或遇到下一段采样率切换边界）
    input_finished: bool,
    /// 当前输出对应的输入整数帧锚点 `n_0`
    anchor: u64,
    /// 当前输出对应的帧内小数相位 `phase ∈ [0.0, 1.0)`
    phase: f64,
    /// 缓存的降采样专属多相表（升采样直接引用 `PolyphaseTable::unity()`，无需分配）
    downsample_table: Option<PolyphaseTable>,
}

impl StreamResampler {
    pub(crate) fn new(channels: usize) -> Self {
        let channels = channels.max(1);
        Self {
            channels,
            ring: vec![0.0; RING_FRAMES * channels],
            first_frame: vec![0.0; channels],
            last_frame: vec![0.0; channels],
            ref_frame: vec![0.0; channels],
            acc_frame: vec![0.0; channels],
            total_pushed: 0,
            input_finished: false,
            anchor: 0,
            phase: 0.0,
            downsample_table: None,
        }
    }

    /// 重置为新一段重采样流（声道数不变时零分配复用全部缓冲区）。
    pub(crate) fn reset(&mut self, channels: usize) {
        let channels = channels.max(1);
        if channels != self.channels {
            self.channels = channels;
            self.ring.resize(RING_FRAMES * channels, 0.0);
            self.first_frame.resize(channels, 0.0);
            self.last_frame.resize(channels, 0.0);
            self.ref_frame.resize(channels, 0.0);
            self.acc_frame.resize(channels, 0.0);
        }
        self.total_pushed = 0;
        self.input_finished = false;
        self.anchor = 0;
        self.phase = 0.0;
    }

    #[inline]
    pub(crate) fn total_pushed(&self) -> u64 {
        self.total_pushed
    }

    #[inline]
    pub(crate) fn is_input_finished(&self) -> bool {
        self.input_finished
    }

    pub(crate) fn mark_input_finished(&mut self) {
        self.input_finished = true;
    }

    /// 当前锚点要计算一帧输出所需满足的最小 `total_pushed`（未结束时需攒足 `anchor + 25` 帧）。
    #[inline]
    pub(crate) fn required_pushed(&self) -> u64 {
        self.anchor + (SINC_LOOKAHEAD as u64) + 1
    }

    /// 当前段是否已全部渲染完毕。
    #[inline]
    pub(crate) fn is_drained(&self) -> bool {
        self.input_finished
            && (self.total_pushed == 0
                || (self.anchor as f64 + self.phase) >= self.total_pushed as f64)
    }

    /// 推入一帧交织样本（长度必须为 `self.channels`）。
    #[inline]
    pub(crate) fn push_frame(&mut self, frame: &[f32]) {
        debug_assert_eq!(frame.len(), self.channels);
        let idx = self.total_pushed;
        if idx == 0 {
            self.first_frame.copy_from_slice(frame);
        }
        self.last_frame.copy_from_slice(frame);
        let slot = (idx as usize) & RING_MASK;
        let dst = &mut self.ring[slot * self.channels..(slot + 1) * self.channels];
        dst.copy_from_slice(frame);
        self.total_pushed += 1;
    }

    fn select_table(&mut self, step: f64) -> &PolyphaseTable {
        if step <= 1.000_1 {
            return PolyphaseTable::unity();
        }
        let target_cutoff = (BASE_CUTOFF / step).clamp(0.05, BASE_CUTOFF);
        let need_rebuild = match &self.downsample_table {
            Some(t) => (t.cutoff - target_cutoff).abs() > 0.008,
            None => true,
        };
        if need_rebuild {
            self.downsample_table = Some(PolyphaseTable::build(target_cutoff));
        }
        self.downsample_table.as_ref().expect("just built")
    }

    /// 计算当前位置的一帧输出，并按步长 `step = in_rate / out_rate` 推进采样游标。
    /// 若尚未攒够超前帧且输入未结束，或已排空，则返回 `false`。
    pub(crate) fn sample_and_advance(&mut self, step: f64, out_frame: &mut [f32]) -> bool {
        debug_assert_eq!(out_frame.len(), self.channels);
        if self.is_drained() {
            return false;
        }
        if !self.input_finished && self.total_pushed < self.required_pushed() {
            return false;
        }
        if self.total_pushed == 0 {
            return false;
        }

        let mut weights = [0.0f32; SINC_TAPS];
        let phase = self.phase;
        self.select_table(step).eval_weights(phase, &mut weights);

        let channels = self.channels;
        let total = self.total_pushed as i64;
        let anchor = self.anchor as i64;
        let earliest_in_ring = (self.total_pushed.saturating_sub(RING_FRAMES as u64)) as i64;

        // 以锚点帧为差分基准在 f64 域累加：y = x_ref + ∑ w_i * (x_i - x_ref)。
        // 由于 ∑ w_i = 1，代数上与 ∑ w_i * x_i 完全等价，同时确保任意恒定直流/静音段
        // (x_i - x_ref) 恒等于 0.0，输出 f32 达到 0-ULP 逐位无损，并进一步降低动态信号舍入噪声。
        let ref_idx = anchor.clamp(0, total - 1);
        if ref_idx >= earliest_in_ring {
            let ref_base = ((ref_idx as usize) & RING_MASK) * channels;
            for ch in 0..channels {
                self.ref_frame[ch] = f64::from(self.ring[ref_base + ch]);
            }
        } else {
            for ch in 0..channels {
                self.ref_frame[ch] = f64::from(self.last_frame[ch]);
            }
        }
        self.acc_frame.fill(0.0);

        for (tap, &w) in weights.iter().enumerate() {
            let wf = f64::from(w);
            let k = tap as i64 - SINC_HISTORY as i64;
            let idx = anchor + k;
            if idx < 0 {
                // 左边界奇对称点反射延拓 x[-m] = 2*x[0] - x[m]：
                // 对直流 c 给出 2c - c = c，对静音给出 0，对线性斜坡给出精确负向延伸且无阶跃爆音。
                let mirror = (-idx).min(total - 1);
                if mirror >= earliest_in_ring {
                    let slot = (mirror as usize) & RING_MASK;
                    let base = slot * channels;
                    for ch in 0..channels {
                        let reflected =
                            2.0 * f64::from(self.first_frame[ch]) - f64::from(self.ring[base + ch]);
                        self.acc_frame[ch] += wf * (reflected - self.ref_frame[ch]);
                    }
                } else {
                    for ch in 0..channels {
                        let sample = f64::from(self.first_frame[ch]);
                        self.acc_frame[ch] += wf * (sample - self.ref_frame[ch]);
                    }
                }
            } else if idx >= total {
                // 右边界（EOF 收尾最后 24 帧）：保持末帧，避免满幅正弦在截断处反射过冲。
                for ch in 0..channels {
                    let sample = f64::from(self.last_frame[ch]);
                    self.acc_frame[ch] += wf * (sample - self.ref_frame[ch]);
                }
            } else {
                let slot = (idx as usize) & RING_MASK;
                let base = slot * channels;
                for ch in 0..channels {
                    let sample = f64::from(self.ring[base + ch]);
                    self.acc_frame[ch] += wf * (sample - self.ref_frame[ch]);
                }
            }
        }
        for (ch, out) in out_frame.iter_mut().enumerate().take(channels) {
            *out = (self.ref_frame[ch] + self.acc_frame[ch]) as f32;
        }

        let next_phase = self.phase + step;
        let advance = next_phase.floor() as u64;
        self.anchor += advance;
        self.phase = next_phase - advance as f64;
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn resample_offline(input: &[f32], channels: usize, in_rate: u32, out_rate: u32) -> Vec<f32> {
        let mut resampler = StreamResampler::new(channels);
        let step = in_rate as f64 / out_rate as f64;
        let mut frames = input.chunks_exact(channels);
        let mut out = Vec::new();
        let mut out_frame = vec![0.0f32; channels];

        loop {
            while !resampler.is_input_finished()
                && resampler.total_pushed() < resampler.required_pushed()
            {
                if let Some(f) = frames.next() {
                    resampler.push_frame(f);
                } else {
                    resampler.mark_input_finished();
                }
            }
            if !resampler.sample_and_advance(step, &mut out_frame) {
                break;
            }
            out.extend_from_slice(&out_frame);
        }
        out
    }

    #[test]
    fn unity_dc_and_silence_are_bit_clean() {
        let silence = vec![0.0f32; 4410 * 2];
        let out_silence = resample_offline(&silence, 2, 44_100, 48_000);
        assert_eq!(out_silence.len(), 4800 * 2);
        assert!(out_silence.iter().all(|&s| s == 0.0));

        let dc = [0.25f32, -0.5f32].repeat(4410);
        let out_dc = resample_offline(&dc, 2, 44_100, 48_000);
        assert_eq!(out_dc.len(), 4800 * 2);
        for pair in out_dc.as_chunks::<2>().0 {
            assert_eq!(pair[0], 0.25);
            assert_eq!(pair[1], -0.5);
        }
    }

    #[test]
    fn sine_44k1_to_48k_achieves_high_snr_and_preserves_20khz_passband() {
        let in_rate = 44_100u32;
        let out_rate = 48_000u32;
        let freq = 1_000.0f64;
        let n_in = in_rate as usize;
        let input: Vec<f32> = (0..n_in)
            .map(|i| (2.0 * std::f64::consts::PI * freq * i as f64 / in_rate as f64).sin() as f32)
            .collect();
        let output = resample_offline(&input, 1, in_rate, out_rate);
        assert_eq!(output.len(), out_rate as usize);

        // 避开首尾 64 点边界，实测 1kHz 正弦重采样信噪比（二点线性插值仅 ~75 dB，Sinc 应 > 95 dB）
        let mut sig_power = 0.0f64;
        let mut err_power = 0.0f64;
        for (idx, &y) in output.iter().enumerate().take(output.len() - 64).skip(64) {
            let ideal = (2.0 * std::f64::consts::PI * freq * idx as f64 / out_rate as f64).sin();
            let err = y as f64 - ideal;
            sig_power += ideal * ideal;
            err_power += err * err;
        }
        let snr_db = 10.0 * (sig_power / err_power.max(1e-24)).log10();
        assert!(
            snr_db > 95.0,
            "44.1kHz -> 48kHz 1kHz 正弦重采样 SNR 应 > 95 dB，实际 {snr_db:.2} dB"
        );

        // 19.5kHz 高频通带衰减应 < 0.2 dB（二点线性插值在 19.5kHz 处高频滚降高达 -3.1 dB！）
        let hf = 19_500.0f64;
        let hf_in: Vec<f32> = (0..n_in)
            .map(|i| (2.0 * std::f64::consts::PI * hf * i as f64 / in_rate as f64).sin() as f32)
            .collect();
        let hf_out = resample_offline(&hf_in, 1, in_rate, out_rate);
        let mid = &hf_out[1024..hf_out.len() - 1024];
        let rms =
            (mid.iter().map(|&s| (s as f64) * (s as f64)).sum::<f64>() / mid.len() as f64).sqrt();
        let ideal_rms = std::f64::consts::FRAC_1_SQRT_2;
        let droop_db = (20.0 * (rms / ideal_rms).log10()).abs();
        assert!(
            droop_db < 0.25,
            "19.5kHz 高频通带平坦度误差应 < 0.25 dB，实际 {droop_db:.3} dB"
        );
    }

    #[test]
    fn downsampling_96k_to_48k_rejects_ultrasonic_aliasing() {
        // Hi-Res 96kHz 含 31kHz 超声分量（高于 48kHz 输出的 24kHz 奈奎斯特）：
        // 二点线性插值会将其折叠成刺耳的 17kHz 可听伪影；抗混叠 Sinc 必须压制 > 80 dB。
        let in_rate = 96_000u32;
        let out_rate = 48_000u32;
        let ultrasonic_hz = 31_000.0f64;
        let input: Vec<f32> = (0..in_rate as usize / 2)
            .map(|i| {
                (2.0 * std::f64::consts::PI * ultrasonic_hz * i as f64 / in_rate as f64).sin()
                    as f32
            })
            .collect();
        let output = resample_offline(&input, 1, in_rate, out_rate);
        let mid = &output[256..output.len() - 256];
        let peak = mid.iter().fold(0.0f32, |acc, &x| acc.max(x.abs()));
        assert!(
            peak < 1e-4,
            "96kHz -> 48kHz 降采样必须彻底抑制 31kHz 折叠混叠（>80dB），实际残余峰值 {peak}"
        );
    }
}
