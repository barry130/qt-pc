//! 实时字幕的音频整形：解码率单声道 f32 → 16 kHz PCM16 WAV。
//! 与 podcast_subtitles::audio 的生产口径一致（whisper-cli 输入固定 16k/mono），
//! 但那个模块的 window_wav 是 pub(super)（track A 所有），这里自包含同布局实现。

/// whisper-cli 的固定输入采样率（与其内部 WHISPER_SAMPLE_RATE 一致）。
pub const TARGET_RATE: u32 = 16_000;

/// 流式线性插值重采样（src_rate → 16 kHz 单声道）。运行在 live_subtitles
/// 工作线程上（非渲染线程）；与 whisper.cpp CLI 自带重采样同一量级，
/// 语音频段（<8kHz）线性插值的损失可忽略。
pub struct Resampler {
    src_rate: u32,
    /// 下一个输出样本在当前输入区间内的位置（0..1，步长 = src/16k）
    cursor: f64,
    /// 上一个输入样本（插值左端点）
    prev: f32,
    started: bool,
}

impl Resampler {
    pub fn new(src_rate: u32) -> Self {
        Self { src_rate: src_rate.max(1), cursor: 0.0, prev: 0.0, started: false }
    }

    pub fn src_rate(&self) -> u32 {
        self.src_rate
    }

    /// 输入一段单声道样本，重采样结果追加到 output。
    pub fn process(&mut self, input: &[f32], output: &mut Vec<f32>) {
        let step = f64::from(self.src_rate) / f64::from(TARGET_RATE);
        if step <= 0.0 {
            return;
        }
        for &x in input {
            if self.started {
                while self.cursor <= 1.0 {
                    let t = self.cursor as f32;
                    output.push(self.prev + (x - self.prev) * t);
                    self.cursor += step;
                }
                self.cursor -= 1.0;
            }
            self.prev = x;
            self.started = true;
        }
    }
}

/// f32 → PCM16，与 podcast 链路同一钳位口径。
pub fn f32_to_pcm16(sample: f32) -> i16 {
    let sample = if sample.is_finite() { sample } else { 0.0 };
    (sample.clamp(-1.0, 1.0) * i16::MAX as f32) as i16
}

/// 44 字节 WAV 头 + PCM16 数据（16 kHz / mono），布局与 podcast 链路逐字节一致。
pub fn pcm16_wav(pcm: &[i16]) -> Vec<u8> {
    let mut wav = Vec::with_capacity(pcm.len() * 2 + 44);
    wav.extend_from_slice(b"RIFF");
    wav.extend_from_slice(&((pcm.len() as u32 * 2) + 36).to_le_bytes());
    wav.extend_from_slice(b"WAVEfmt ");
    wav.extend_from_slice(&16u32.to_le_bytes());
    wav.extend_from_slice(&1u16.to_le_bytes());
    wav.extend_from_slice(&1u16.to_le_bytes());
    wav.extend_from_slice(&TARGET_RATE.to_le_bytes());
    wav.extend_from_slice(&(TARGET_RATE * 2).to_le_bytes());
    wav.extend_from_slice(&2u16.to_le_bytes());
    wav.extend_from_slice(&16u16.to_le_bytes());
    wav.extend_from_slice(b"data");
    wav.extend_from_slice(&(pcm.len() as u32 * 2).to_le_bytes());
    wav.extend(pcm.iter().flat_map(|s| s.to_le_bytes()));
    wav
}

/// 定位 WAV data 块（RIFF/WAVE + 块遍历）；仅门控用，容错返回 None。
fn wav_data_chunk(wav: &[u8]) -> Option<&[u8]> {
    if wav.len() < 12 || &wav[0..4] != b"RIFF" || &wav[8..12] != b"WAVE" {
        return None;
    }
    let mut pos = 12usize;
    while pos + 8 <= wav.len() {
        let id = &wav[pos..pos + 4];
        let size = u32::from_le_bytes([wav[pos + 4], wav[pos + 5], wav[pos + 6], wav[pos + 7]]) as usize;
        let body = pos + 8;
        if id == b"data" {
            let end = body.checked_add(size)?.min(wav.len());
            return Some(&wav[body..end]);
        }
        // RIFF 块按 2 字节对齐前进
        pos = body.checked_add(size)?.checked_add(size & 1)?;
    }
    None
}

/// 数字静音门控：WAV（本模块 pcm16_wav 的 16k/mono/PCM16 输出）中所有
/// PCM16 样本绝对值 ≤ 1 bit（数字零/±1）即纯数字静音。仅数字静音口径，
/// 不构成一般 VAD，不挡小音量真实语音；解析失败/空数据按非静音处理
/// （交给识别引擎按原路径报错）。实测 SenseVoice/whisper 对纯静音窗会
/// 产生幻觉输出，调用方应在进入引擎/模型前短路返回空窗。
pub fn wav_is_digital_silence(wav: &[u8]) -> bool {
    match wav_data_chunk(wav) {
        Some(data) => {
            let (samples, _) = data.as_chunks::<2>();
            !data.is_empty() && samples.iter().all(|b| i16::from_le_bytes(*b).unsigned_abs() <= 1)
        }
        None => false,
    }
}

/// f32 批级数字静音（与 wav_is_digital_silence 同一量化口径：f32→PCM16 后
/// |样本|≤1）。仅数字静音，不挡小音量真实语音；空批按非静音处理。
/// 预热心控用：首批 PCM 是否值得把识别引擎（SenseVoice 常驻模型）提前备好。
pub fn f32_is_digital_silence(samples: &[f32]) -> bool {
    !samples.is_empty() && samples.iter().all(|s| f32_to_pcm16(*s).unsigned_abs() <= 1)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resampler_is_identity_at_target_rate() {
        let mut r = Resampler::new(16_000);
        let mut out = Vec::new();
        r.process(&[0.0, 0.5, 1.0, -0.25], &mut out);
        assert_eq!(out.len(), 4, "16k 输入应原样通过");
        for (a, b) in out.iter().zip([0.0, 0.5, 1.0, -0.25]) {
            assert!((a - b).abs() < 1e-6, "{a} vs {b}");
        }
    }

    #[test]
    fn resampler_halves_32k_input() {
        let mut r = Resampler::new(32_000);
        let mut out = Vec::new();
        r.process(&[0.0, 1.0, 2.0, 3.0, 4.0], &mut out);
        assert_eq!(out, vec![0.0, 2.0, 4.0], "32k→16k 应近似减半取样");
    }

    #[test]
    fn resampler_doubles_8k_input_linearly() {
        let mut r = Resampler::new(8_000);
        let mut out = Vec::new();
        r.process(&[0.0, 2.0], &mut out);
        assert_eq!(out, vec![0.0, 1.0, 2.0], "8k→16k 线性插值补点");
    }

    #[test]
    fn resampler_ratio_holds_over_long_stream() {
        let mut r = Resampler::new(44_100);
        let mut out = Vec::new();
        let input: Vec<f32> = (0..44_100).map(|i| (i % 97) as f32 * 0.01).collect();
        r.process(&input, &mut out);
        assert!((out.len() as i64 - 16_000).abs() <= 2, "44.1k→16k 比例成立：{}", out.len());
    }

    #[test]
    fn wav_header_matches_podcast_layout() {
        let wav = pcm16_wav(&[0i16; 160]);
        assert_eq!(wav.len(), 44 + 320);
        assert_eq!(&wav[0..4], b"RIFF");
        assert_eq!(u32::from_le_bytes([wav[24], wav[25], wav[26], wav[27]]), 16_000, "采样率字段");
        assert_eq!(u32::from_le_bytes([wav[28], wav[29], wav[30], wav[31]]), 32_000, "字节率字段");
        assert_eq!(u16::from_le_bytes([wav[32], wav[33]]), 2, "块对齐");
        assert_eq!(u16::from_le_bytes([wav[34], wav[35]]), 16, "位深");
        assert_eq!(u32::from_le_bytes([wav[40], wav[41], wav[42], wav[43]]), 320, "data 长度");
    }

    #[test]
    fn pcm16_clamps_and_sanitizes() {
        assert_eq!(f32_to_pcm16(0.5), (0.5 * i16::MAX as f32) as i16);
        assert_eq!(f32_to_pcm16(2.0), i16::MAX, "超界钳到满幅");
        assert_eq!(f32_to_pcm16(-2.0), -i16::MAX, "负向同样钳位");
        assert_eq!(f32_to_pcm16(f32::NAN), 0, "NaN 按 0");
    }

    #[test]
    fn digital_silence_gate_accepts_only_zero_or_unit_bits() {
        assert!(wav_is_digital_silence(&pcm16_wav(&[0i16; 8])), "全零 = 数字静音");
        assert!(wav_is_digital_silence(&pcm16_wav(&[0, 1, -1, 0, 1, -1])), "±1 bit = 数字静音");
        assert!(!wav_is_digital_silence(&pcm16_wav(&[0, 0, 2, 0])), "出现 |样本|=2 即非静音");
        assert!(!wav_is_digital_silence(&pcm16_wav(&[0, 0, 100, -100])), "小音量模拟信号不被挡");
        assert!(!wav_is_digital_silence(&pcm16_wav(&[])), "空数据不判静音（空窗由既有早退兜底）");
        assert!(!wav_is_digital_silence(b"RIFFxxxx"), "非 WAV 按非静音处理");
    }
}
