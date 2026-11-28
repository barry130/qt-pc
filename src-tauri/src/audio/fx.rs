//! 播放链音频效果（DESIGN §7.4 扩展）：均衡器 / 响度归一化 / 淡入淡出 / 频谱采样。
//!
//! 结构：`DspSource` 是挂在解码器外的 `Source` 包装器（`mount_decoder` 里
//! `sink.append(DspSource::new(decoder, fx, epoch, spectrum_tap))`），rodio 在它外层再包
//! speed/track_position/amplify 控制链 —— 所以：
//! - `try_seek` 收到的是**解码器时间域**的位置（外层 rodio Speed 已按倍速换算），
//!   直接转发即可；转发同时必须复位滤波器状态，否则 seek 后有爆音；
//! - 采样率 / 声道数如实透传解码器（均衡器系数按解码率设计，位置统计由
//!   外层 TrackPosition 完成）。
//!
//! 线程模型：`AudioFx` 由引擎线程（命令处理）写、**音频渲染线程**读。
//! 渲染线程上任何阻塞都会直接出声卡欠载，所以读取一律 `try_read`/`try_lock`，
//! 拿不到锁就用上一块的参数快照继续（参数变化最多晚一块生效，约 25ms）。
//! rodio 自己在渲染线程上也用 Mutex 同步音量/倍速（5ms 周期），先例一致。

use std::sync::atomic::{AtomicBool, AtomicI32, AtomicU32, Ordering};
use std::sync::{Arc, RwLock};
use std::time::Duration;

use rodio::source::SeekError;
use rodio::{ChannelCount, SampleRate, Source};
use tauri::Emitter;

/// 十段均衡器中心频率（ISO 一倍频程），前后端共用同一组值。
pub const EQ_BAND_HZ: [f32; 10] = [
    31.0, 62.0, 125.0, 250.0, 500.0, 1000.0, 2000.0, 4000.0, 8000.0, 16000.0,
];

/// 峰值滤波器品质因数：一倍频程间隔下 1.2 的带间交叠适中，共振不过分。
const EQ_Q: f32 = 1.2;

/// 单段增益的夹紧范围（±12 dB），前端滑条范围与此一致。
pub const EQ_GAIN_LIMIT_DB: f32 = 12.0;

/// 前置放大夹紧范围（dB）。
pub const EQ_PREAMP_LIMIT_DB: f32 = 12.0;

/// 保持播放时长的变调范围（半音）。
pub const PITCH_SEMITONES_MIN: i32 = -12;
pub const PITCH_SEMITONES_MAX: i32 = 12;

// ---------- 可持久化参数（serde camelCase，与前端 types 对齐） ----------

/// 均衡器参数（settings["fx.eq"]，前端 EqParams 同构）。
#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct EqParams {
    pub enabled: bool,
    /// 前置放大（dB）。均衡器开启时自动再叠加 -max(正增益) 防削波。
    pub preamp_db: f32,
    /// 十段增益（dB），与 EQ_BAND_HZ 一一对应。
    pub gains_db: [f32; 10],
}

impl Default for EqParams {
    fn default() -> Self {
        Self {
            enabled: false,
            preamp_db: 0.0,
            gains_db: [0.0; 10],
        }
    }
}

/// 淡入淡出参数（settings["fx.fade"]，前端 FadeParams 同构）。
#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct FadeParams {
    pub enabled: bool,
    /// 单次淡入 / 淡出时长（ms）。
    pub duration_ms: u64,
}

impl Default for FadeParams {
    fn default() -> Self {
        Self {
            enabled: false,
            duration_ms: 300,
        }
    }
}

/// 音效现状快照（cmd_get_fx_state 回给设置页）。
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FxState {
    pub eq: EqParams,
    /// 独立变调（半音），不改变播放速度和总时长。
    pub pitch_semitones: i32,
    pub loudnorm: bool,
    pub fade: FadeParams,
    /// 播放条频谱背景（前端画方块，数据来自 SpectrumTap 的实时频谱）
    pub spectrum: bool,
    /// ReplayGain 静态增益模式："off" / "track" / "album"（A1）
    pub replay_gain: String,
}

// ---------- 共享设置 ----------

/// 淡入淡出当前指令：引擎线程在 Play/Pause/Seek 时写入，渲染线程逐块读取。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum FadeKind {
    None,
    In,
    Out,
}

#[derive(Debug, Clone, Copy)]
struct FadeCommand {
    kind: FadeKind,
    /// 指令发起时刻（epoch 单调毫秒，与引擎 epoch 同源）
    start_ms: u64,
}

/// 引擎线程与音频渲染线程共享的音效设置。所有字段独立加锁：
/// 改均衡器不该跟改响度归一化互相排队。
/// PCM 订阅槽上限：实时字幕 + 播放识曲 + 余量。订阅/注销只发生在管理线程，
/// 渲染线程经 try_read 做固定容量快照（Copy 数组，无堆分配）。
pub const MAX_PCM_TAPS: usize = 4;

pub struct AudioFx {
    eq: RwLock<EqParams>,
    pitch_semitones: AtomicI32,
    loudnorm: AtomicBool,
    /// ReplayGain 静态增益（线性系数，1.0 = 不处理）。存 f32 的位模式：
    /// 音频线程每次挂载曲目读一次，原子读比 RwLock 便宜且不可能阻塞。
    static_gain: AtomicU32,
    /// 播放条频谱背景开关：关掉时 DspSource 的采样路径零开销直通
    spectrum: AtomicBool,
    /// 实时 PCM 采样订阅槽（live_subtitles 会话 / 识曲播放采样）：固定容量
    /// 数组（堆分配只在订阅线程发生）；订阅即建独立 tap 占槽，注销即清槽并
    /// 关闭；渲染线程只经 pcm_tap_on 原子感知 + try_read 固定容量快照
    ///（Copy，零堆分配），无订阅者时采样路径零开销。多订阅者并存
    ///（实时字幕 + 播放识曲可同时运行），同一解码帧喂给全部订阅者。
    pcm_taps: RwLock<[Option<Arc<super::pcm_tap::PcmTap>>; MAX_PCM_TAPS]>,
    pcm_tap_on: AtomicBool,
    fade: RwLock<FadeParams>,
    fade_cmd: RwLock<FadeCommand>,
}

impl AudioFx {
    pub fn new() -> Self {
        Self {
            eq: RwLock::new(EqParams::default()),
            pitch_semitones: AtomicI32::new(0),
            loudnorm: AtomicBool::new(false),
            static_gain: AtomicU32::new(1.0f32.to_bits()),
            spectrum: AtomicBool::new(false),
            pcm_taps: RwLock::new(std::array::from_fn(|_| None)),
            pcm_tap_on: AtomicBool::new(false),
            fade: RwLock::new(FadeParams::default()),
            fade_cmd: RwLock::new(FadeCommand {
                kind: FadeKind::None,
                start_ms: 0,
            }),
        }
    }

    /// 整体替换均衡器参数（cmd_set_eq）。
    pub fn set_eq(&self, p: EqParams) {
        if let Ok(mut g) = self.eq.write() {
            *g = p;
        }
    }

    pub fn eq_params(&self) -> EqParams {
        self.eq.read().map(|g| g.clone()).unwrap_or_default()
    }

    /// 设置变调半音并返回夹紧后的值；音频线程在下一个分析块边界读取。
    pub fn set_pitch_semitones(&self, semitones: i32) -> i32 {
        let normalized = semitones.clamp(PITCH_SEMITONES_MIN, PITCH_SEMITONES_MAX);
        self.pitch_semitones.store(normalized, Ordering::Release);
        normalized
    }

    pub fn pitch_semitones(&self) -> i32 {
        self.pitch_semitones.load(Ordering::Acquire)
    }

    pub fn set_loudnorm(&self, on: bool) {
        self.loudnorm.store(on, Ordering::Relaxed);
    }

    pub fn loudnorm(&self) -> bool {
        self.loudnorm.load(Ordering::Relaxed)
    }

    /// 设置 ReplayGain 静态增益（线性系数）。挂载曲目时由引擎线程写入，
    /// 音频线程在 `DspSource::refresh_span` 里快照一次。
    pub fn set_static_gain(&self, linear: f32) {
        let linear = if linear.is_finite() && linear > 0.0 {
            linear
        } else {
            1.0
        };
        self.static_gain.store(linear.to_bits(), Ordering::Relaxed);
    }

    pub fn static_gain(&self) -> f32 {
        f32::from_bits(self.static_gain.load(Ordering::Relaxed))
    }

    pub fn set_spectrum(&self, on: bool) {
        self.spectrum.store(on, Ordering::Relaxed);
    }

    pub fn spectrum_enabled(&self) -> bool {
        self.spectrum.load(Ordering::Relaxed)
    }

    /// 订阅实时 PCM 采样：创建独立 tap 注册进列表并返回给调用方排空
    /// （live_subtitles 工作线程 / 播放识曲采样线程）。各订阅者独立环形缓冲
    /// 与独立背压计数，同一解码帧喂全部订阅者，互不影响；无订阅者零开销。
    pub fn subscribe_pcm_tap(&self) -> Result<Arc<super::pcm_tap::PcmTap>, String> {
        let tap = super::pcm_tap::PcmTap::new();
        let mut taps = self.pcm_taps.write().unwrap_or_else(|p| p.into_inner());
        let Some(slot) = taps.iter_mut().find(|s| s.is_none()) else {
            // 固定容量：订阅槽满显式失败，绝不静默丢订阅
            return Err("PCM 订阅槽已满（最多同时 4 路采样）".into());
        };
        *slot = Some(Arc::clone(&tap));
        self.pcm_tap_on.store(true, Ordering::Release);
        Ok(tap)
    }

    /// 注销订阅：移出列表并关闭 tap（渲染线程在途 push 被 closed 挡住）；
    /// 最后一个订阅者卸下后采样路径回到零开销直通。
    pub fn unsubscribe_pcm_tap(&self, tap: &Arc<super::pcm_tap::PcmTap>) {
        let mut taps = self.pcm_taps.write().unwrap_or_else(|p| p.into_inner());
        if let Some(slot) = taps
            .iter_mut()
            .find(|s| s.as_ref().is_some_and(|t| Arc::ptr_eq(t, tap)))
        {
            *slot = None;
        }
        tap.close();
        self.pcm_tap_on
            .store(taps.iter().any(|s| s.is_some()), Ordering::Release);
    }

    /// 固定容量快照（渲染线程安全）：try_read + 数组 Copy，零堆分配。
    /// 写端短暂持锁时返回 None，调用方沿用上一次快照（过期订阅已 closed,
    /// push 自然 no-op），绝不阻塞音频回调。
    pub fn pcm_taps(&self) -> Option<[Option<Arc<super::pcm_tap::PcmTap>>; MAX_PCM_TAPS]> {
        // Copy 不可得（Option<Arc> 非 Copy）；clone = 4 次 Arc 引用计数
        // 自增，无堆分配，音频回调开销可忽略
        self.pcm_taps.try_read().map(|g| g.clone()).ok()
    }

    /// epoch 重置：seek/换轨/采样率变化时由引擎线程调用——清空全部订阅者的
    /// 在途样本并推进 epoch；消费方据此丢弃半窗旧音频与"旧 epoch 迟到推理"。
    pub fn reset_pcm_taps(&self) {
        if let Ok(taps) = self.pcm_taps.read() {
            for tap in taps.iter().flatten() {
                tap.reset();
            }
        }
    }

    /// 渲染线程每块边界的快路径开关。
    pub fn pcm_tap_enabled(&self) -> bool {
        self.pcm_tap_on.load(Ordering::Acquire)
    }

    pub fn set_fade(&self, p: FadeParams) {
        if let Ok(mut g) = self.fade.write() {
            *g = p;
        }
    }

    pub fn fade_params(&self) -> FadeParams {
        self.fade.read().map(|g| g.clone()).unwrap_or_default()
    }

    /// 发起淡入（恢复播放 / 新曲自动播放）。
    pub fn begin_fade_in(&self, now_ms: u64) {
        if let Ok(mut cmd) = self.fade_cmd.write() {
            *cmd = FadeCommand {
                kind: FadeKind::In,
                start_ms: now_ms,
            };
        }
    }

    /// 发起淡出（暂停）。到期后引擎线程真正 pause 并调 [`Self::clear_fade`]。
    pub fn begin_fade_out(&self, now_ms: u64) {
        if let Ok(mut cmd) = self.fade_cmd.write() {
            *cmd = FadeCommand {
                kind: FadeKind::Out,
                start_ms: now_ms,
            };
        }
    }

    /// 取消淡入淡出，增益立即回到 1（seek / 换曲 / 暂停完成时调用）。
    pub fn clear_fade(&self) {
        if let Ok(mut cmd) = self.fade_cmd.write() {
            *cmd = FadeCommand {
                kind: FadeKind::None,
                start_ms: 0,
            };
        }
    }

    /// 淡入淡出是否启用（引擎在 Play/Pause 时查，决定要不要走渐变路径）。
    pub fn fade_enabled(&self) -> bool {
        self.fade.read().map(|f| f.enabled).unwrap_or(false)
    }

    /// 淡入淡出时长（ms；读不到锁时按 300 兜底，仅影响 deadline 精度）。
    pub fn fade_duration_ms(&self) -> u64 {
        self.fade
            .read()
            .map(|f| f.duration_ms.max(1))
            .unwrap_or(300)
    }

    /// 当前音效状态快照（设置页回读）。
    pub fn state(&self) -> FxState {
        FxState {
            eq: self.eq_params(),
            pitch_semitones: self.pitch_semitones(),
            loudnorm: self.loudnorm(),
            fade: self.fade_params(),
            spectrum: self.spectrum_enabled(),
            replay_gain: super::replay_gain::mode().as_setting().to_string(),
        }
    }
}

impl Default for AudioFx {
    fn default() -> Self {
        Self::new()
    }
}

// ---------- 双二阶滤波器（RBJ cookbook，peaking EQ） ----------

/// Transposed Direct Form II 双二阶段。系数在换参数 / 换采样率时整体重建。
#[derive(Debug, Clone, Copy)]
struct Biquad {
    b0: f32,
    b1: f32,
    b2: f32,
    a1: f32,
    a2: f32,
    z1: f64,
    z2: f64,
}

impl Biquad {
    fn peaking(fs: f32, f0: f32, gain_db: f32, q: f32) -> Self {
        let a = 10f32.powf(gain_db / 40.0);
        // f0 超过奈奎斯特（低采样率 + 高频段）时夹回去：alpha 变大 → 趋近恒等
        let w0 = 2.0 * std::f32::consts::PI * f0.min(fs / 2.0 - 1.0) / fs;
        let alpha = w0.sin() / (2.0 * q);
        let a0 = 1.0 + alpha / a;
        Self {
            b0: (1.0 + alpha * a) / a0,
            b1: (-2.0 * w0.cos()) / a0,
            b2: (1.0 - alpha * a) / a0,
            a1: (-2.0 * w0.cos()) / a0,
            a2: (1.0 - alpha / a) / a0,
            z1: 0.0,
            z2: 0.0,
        }
    }

    #[inline]
    fn process(&mut self, x: f32) -> f32 {
        // Transposed Direct Form II，全 f64 状态（十段级联下数值余量更足）
        let xf = x as f64;
        let y = self.b0 as f64 * xf + self.z1;
        self.z1 = self.b1 as f64 * xf - self.a1 as f64 * y + self.z2;
        self.z2 = self.b2 as f64 * xf - self.a2 as f64 * y;
        y as f32
    }

    fn reset(&mut self) {
        self.z1 = 0.0;
        self.z2 = 0.0;
    }
}

/// 一条声道上的整条均衡器链。
struct EqChannel {
    bands: Vec<Biquad>,
}

impl EqChannel {
    fn build(fs: f32, gains_db: &[f32; 10]) -> Self {
        Self {
            bands: EQ_BAND_HZ
                .iter()
                .zip(gains_db.iter())
                .map(|(&f0, &g)| Biquad::peaking(fs, f0, g, EQ_Q))
                .collect(),
        }
    }

    #[inline]
    fn process(&mut self, x: f32) -> f32 {
        let mut s = x;
        for b in &mut self.bands {
            s = b.process(s);
        }
        s
    }

    fn reset(&mut self) {
        for b in &mut self.bands {
            b.reset();
        }
    }
}

/// 均衡器是否实际在处理信号（关着或十段全 0 且前置放大为 0 时走零开销直通）。
fn eq_active(p: &EqParams) -> bool {
    if !p.enabled {
        return false;
    }
    p.preamp_db.abs() > 0.01 || p.gains_db.iter().any(|g| g.abs() > 0.01)
}

// ---------- 响度归一化 ----------

/// 响度归一化目标（RMS，线性）：约 -19 dBFS。主流流媒体的响度目标在
/// -14 ~ -19 LUFS 之间；RMS 与 LUFS 在多数音乐上接近，取保守的 -19 免得
/// 把动态大的曲目顶得太响。
const LOUDNORM_TARGET_RMS: f64 = 0.112;
/// 响度测量时间常数（秒）：足够长才不会随乐句起伏「抽吸」，
/// 足够短才能在几秒内跟上不同源之间的响度差。
const LOUDNORM_TAU_SECS: f64 = 8.0;
/// 增益平滑时间常数（秒）：听感上增益变化应是「缓缓推上去」。
const LOUDNORM_GAIN_TAU_SECS: f64 = 0.8;
/// 静音门限（RMS 平方）：低于它的块不参与测量（曲间空白不能把增益顶上天）。
/// 取 RMS ≈ 0.01（-40 dBFS）：只排除数字静音 / 房间底噪，
/// 真正安静的音乐（-35 dBFS 左右）仍会被归一化。
const LOUDNORM_FLOOR_SQ: f64 = 1.0e-4;
/// 增益夹紧范围：-12 ~ +12 dB。
const LOUDNORM_MAX_BOOST: f64 = 3.981;
const LOUDNORM_MAX_CUT: f64 = 0.251;

/// 响度归一化状态机：逐块测量输入响度 → 目标增益（慢）→ 施加增益（更慢）。
#[derive(Debug, Clone)]
struct LoudNormState {
    /// 长期平均信号功率（EMA of mean-square）
    mean_sq: f64,
    /// 当前施加的增益（线性）
    gain: f64,
    /// 本块累积：sum(x²) 与样本数（测的是**输入**响度，与增益解耦）
    acc_sq: f64,
    acc_n: u64,
}

impl LoudNormState {
    fn new() -> Self {
        Self {
            mean_sq: 0.0,
            gain: 1.0,
            acc_sq: 0.0,
            acc_n: 0,
        }
    }

    #[inline]
    fn accumulate(&mut self, x: f32) {
        let v = x as f64;
        self.acc_sq += v * v;
        self.acc_n += 1;
    }

    /// 块边界：用刚累积的块更新响度估计与目标增益。`span_secs` 是块时长。
    fn finish_span(&mut self, span_secs: f64) {
        if self.acc_n == 0 {
            return;
        }
        let rms_sq = self.acc_sq / self.acc_n as f64;
        self.acc_sq = 0.0;
        self.acc_n = 0;
        if rms_sq > LOUDNORM_FLOOR_SQ {
            let alpha = (span_secs / LOUDNORM_TAU_SECS).min(1.0);
            self.mean_sq += alpha * (rms_sq - self.mean_sq);
        }
        let target = if self.mean_sq > 0.0 {
            (LOUDNORM_TARGET_RMS * LOUDNORM_TARGET_RMS / self.mean_sq)
                .sqrt()
                .clamp(LOUDNORM_MAX_CUT, LOUDNORM_MAX_BOOST)
        } else {
            1.0
        };
        let k = (span_secs / LOUDNORM_GAIN_TAU_SECS).min(1.0);
        self.gain += k * (target - self.gain);
    }

    fn reset(&mut self) {
        *self = Self::new();
    }
}

/// 软限幅：|x| ≤ 0.95 直通，超出部分用 tanh 膝点压回 ±1。
/// 只在有可能抬增益的处理（EQ / 响度归一化）生效时调用，
/// 纯直通 / 纯衰减路径保持逐位不变。
#[inline]
fn soft_limit(x: f32) -> f32 {
    const KNEE: f32 = 0.95;
    if x > KNEE {
        let over = (x - KNEE) / (1.0 - KNEE);
        KNEE + (1.0 - KNEE) * over.tanh()
    } else if x < -KNEE {
        let over = (-x - KNEE) / (1.0 - KNEE);
        -(KNEE + (1.0 - KNEE) * over.tanh())
    } else {
        x
    }
}

// ---------- 频谱采样（播放条背景的实时频谱） ----------

/// FFT 窗长：2048 点 @44.1kHz ≈ 46ms，频率分辨率 ~21.5Hz，够分出低音乐器
const SPECTRUM_FFT_SIZE: usize = 2048;
/// 对数频段数（40Hz ~ 16kHz），前端按播放条宽度插值成更多方块
const SPECTRUM_BANDS: usize = 48;
/// 事件节流：约 22fps，肉眼已流畅，IPC 与 FFT 开销都可忽略
const SPECTRUM_EMIT_INTERVAL_MS: u64 = 45;
/// 频段范围：40Hz 以下的次声只有直流漂移，16kHz 以上人耳基本无感
const SPECTRUM_F_MIN_HZ: f32 = 40.0;
const SPECTRUM_F_MAX_HZ: f32 = 16_000.0;
/// 满幅正弦经 hann 窗后的峰值 bin 幅度 ≈ N/4（窗增益 0.5 × 实信号系数 2），
/// 归一化基准用它，dB 映射到 [SPECTRUM_DB_FLOOR, SPECTRUM_DB_CEIL] → 0..1
const SPECTRUM_DB_FLOOR: f32 = -48.0;
const SPECTRUM_DB_CEIL: f32 = -3.0;

/// 推给前端的单帧频谱：bands 里是 0..1 的归一化能量
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SpectrumEvent {
    pub bands: Vec<f32>,
}

/// 手写迭代式 radix-2 Cooley-Tukey FFT（N 为 2 的幂）。
/// 不引入 rustfft：定点 2048 点、无分配、约 40 行，配对拍单测保证正确性。
fn fft_inplace(re: &mut [f32], im: &mut [f32]) {
    let n = re.len();
    debug_assert!(n.is_power_of_two());
    debug_assert_eq!(n, im.len());
    // 位反转重排
    let bits = n.trailing_zeros();
    for i in 0..n {
        let rev = i.reverse_bits() >> (usize::BITS - bits);
        if i < rev {
            re.swap(i, rev);
            im.swap(i, rev);
        }
    }
    // 蝶形：len 为当前子 DFT 长度
    let mut len = 2;
    while len <= n {
        let ang = -2.0 * std::f32::consts::PI / len as f32;
        let (step_re, step_im) = (ang.cos(), ang.sin());
        for start in (0..n).step_by(len) {
            let mut wr = 1.0f32;
            let mut wi = 0.0f32;
            for k in 0..len / 2 {
                let a = start + k;
                let b = a + len / 2;
                let tr = re[b] * wr - im[b] * wi;
                let ti = re[b] * wi + im[b] * wr;
                re[b] = re[a] - tr;
                im[b] = im[a] - ti;
                re[a] += tr;
                im[a] += ti;
                let (nwr, nwi) = (wr * step_re - wi * step_im, wr * step_im + wi * step_re);
                wr = nwr;
                wi = nwi;
            }
        }
        len <<= 1;
    }
}

/// 对数频段的 bin 边界（半开区间 [lo, hi)），rate 变化时重算。
fn band_edges(rate: u32) -> Vec<(usize, usize)> {
    let half = SPECTRUM_FFT_SIZE / 2;
    let nyquist = rate as f32 / 2.0;
    let f_lo = SPECTRUM_F_MIN_HZ.min(nyquist * 0.5);
    let f_hi = SPECTRUM_F_MAX_HZ.min(nyquist * 0.95);
    let ratio = (f_hi / f_lo).powf(1.0 / SPECTRUM_BANDS as f32);
    (0..SPECTRUM_BANDS)
        .map(|b| {
            let lo_hz = f_lo * ratio.powi(b as i32);
            let hi_hz = f_lo * ratio.powi(b as i32 + 1);
            let lo = ((lo_hz / nyquist) * half as f32).floor() as usize;
            let hi = (((hi_hz / nyquist) * half as f32).ceil() as usize).max(lo + 1);
            (lo.min(half - 1), hi.min(half))
        })
        .collect()
}

/// 频谱事件的中转信箱：音频渲染线程只 `offer`（一次 try_lock，失败即丢帧），
/// 由专属发射线程 `take` 后做 `emit`。
///
/// 为什么要中转：`DspSource::next()` 跑在 cpal 输出回调线程上，任何阻塞都会
/// 直接欠载爆音（见本文件顶部约定）。`emit` 要做 JSON 序列化 + 跨线程派发到
/// webview，webview 正忙（大列表重排、动画）时会把音频回调拖过缓冲期
/// （评审 2026-10-29：之前直接在音频线程里 emit）。
struct SpectrumMailbox {
    slot: std::sync::Mutex<Option<Vec<f32>>>,
    ready: std::sync::Condvar,
    closed: std::sync::atomic::AtomicBool,
}

impl SpectrumMailbox {
    fn new() -> Self {
        Self {
            slot: std::sync::Mutex::new(None),
            ready: std::sync::Condvar::new(),
            closed: std::sync::atomic::AtomicBool::new(false),
        }
    }

    /// 音频线程调用：只试一次锁，拿不到就丢掉这一帧（频谱少一帧没人看得出来，
    /// 但音频回调不能等）。
    fn offer(&self, bands: Vec<f32>) {
        if let Ok(mut slot) = self.slot.try_lock() {
            // 新帧覆盖旧帧：频谱是「当前状态」，积压旧帧只会让画面延迟
            *slot = Some(bands);
            self.ready.notify_one();
        }
    }

    /// 发射线程调用：等到有新帧或 tap 被 drop（closed）为止。
    fn take(&self) -> Option<Vec<f32>> {
        let mut slot = self.slot.lock().ok()?;
        loop {
            if let Some(bands) = slot.take() {
                return Some(bands);
            }
            if self.closed.load(std::sync::atomic::Ordering::Relaxed) {
                return None;
            }
            slot = self.ready.wait(slot).ok()?;
        }
    }

    fn close(&self) {
        self.closed.store(true, std::sync::atomic::Ordering::Relaxed);
        self.ready.notify_all();
    }
}

/// 挂在 DspSource 上的频谱采样器：解码域样本混成单声道进环形缓冲，
/// 攒满一个窗就做 FFT 分频段，节流后经 AppHandle 推 `spectrum` 事件。
///
/// 线程约束：所有方法都在音频渲染线程（DspSource::next）上调用；
/// FFT 固定 2048 点、零分配，单次几十微秒，对实时路径安全。
/// `app` 为 None 时（单测）只算不发。
pub struct SpectrumTap {
    /// 频谱帧出口（None = 单测，只算不发）
    mailbox: Option<std::sync::Arc<SpectrumMailbox>>,
    ring: Vec<f32>,
    /// 环形缓冲写位置
    write_pos: usize,
    /// 自上次 FFT 以来累计的样本数（帧间隔一到就分析）
    pending: usize,
    window: Vec<f32>,
    re: Vec<f32>,
    im: Vec<f32>,
    edges: Vec<(usize, usize)>,
    rate: u32,
    last_emit: Option<std::time::Instant>,
}

impl SpectrumTap {
    pub fn new(app: Option<tauri::AppHandle>) -> Self {
        let mailbox = app.map(|app| {
            let mailbox = std::sync::Arc::new(SpectrumMailbox::new());
            let reader = std::sync::Arc::clone(&mailbox);
            // 一个播放器一条发射线程：约 20Hz，等条件变量不占 CPU。
            let _ = std::thread::Builder::new()
                .name("spectrum-emit".into())
                .spawn(move || {
                    while let Some(bands) = reader.take() {
                        let _ = app.emit("spectrum", SpectrumEvent { bands });
                    }
                });
            mailbox
        });
        let mut tap = Self {
            mailbox,
            ring: vec![0.0; SPECTRUM_FFT_SIZE],
            write_pos: 0,
            pending: 0,
            window: Vec::new(),
            re: Vec::new(),
            im: Vec::new(),
            edges: band_edges(44_100),
            rate: 44_100,
            last_emit: None,
        };
        tap.build_window();
        tap
    }

    fn build_window(&mut self) {
        // hann 窗：抑制 FFT 截断的频谱泄漏
        let n = SPECTRUM_FFT_SIZE as f32;
        self.window = (0..SPECTRUM_FFT_SIZE)
            .map(|i| 0.5 * (1.0 - (2.0 * std::f32::consts::PI * i as f32 / n).cos()))
            .collect();
        self.re = vec![0.0; SPECTRUM_FFT_SIZE];
        self.im = vec![0.0; SPECTRUM_FFT_SIZE];
    }

    /// 采样率变化时重算窗与频段边界（DspSource::refresh_span 调）。
    fn set_rate(&mut self, rate: u32) {
        if rate != self.rate {
            self.rate = rate;
            self.edges = band_edges(rate);
            self.build_window();
        }
    }

    /// seek 后旧样本已失效：清空累计，避免下一帧混入跳变前的历史。
    fn reset(&mut self) {
        self.write_pos = 0;
        self.pending = 0;
    }

    /// 喂入一个样本（解码域、多声道交织流）。攒满一个 FFT 窗时返回
    /// 归一化频段能量（节流窗口内返回 None）。
    fn push(&mut self, sample: f32) -> Option<Vec<f32>> {
        self.ring[self.write_pos] = sample;
        self.write_pos = (self.write_pos + 1) % SPECTRUM_FFT_SIZE;
        self.pending += 1;
        if self.pending < SPECTRUM_FFT_SIZE {
            return None;
        }
        self.pending = 0;

        // 节流：窗口间隔内直接丢弃这次分析
        let now = std::time::Instant::now();
        if let Some(last) = self.last_emit {
            if (now.duration_since(last).as_millis() as u64) < SPECTRUM_EMIT_INTERVAL_MS {
                return None;
            }
        }
        self.last_emit = Some(now);

        // 环形缓冲按正确时序展开 + 加窗
        for i in 0..SPECTRUM_FFT_SIZE {
            let idx = (self.write_pos + i) % SPECTRUM_FFT_SIZE;
            self.re[i] = self.ring[idx] * self.window[i];
            self.im[i] = 0.0;
        }
        fft_inplace(&mut self.re, &mut self.im);

        let norm_base = SPECTRUM_FFT_SIZE as f32 / 4.0;
        let bands: Vec<f32> = self
            .edges
            .iter()
            .map(|(lo, hi)| {
                let mut peak = 0.0f32;
                for bin in *lo..*hi {
                    let m = (self.re[bin] * self.re[bin] + self.im[bin] * self.im[bin]).sqrt();
                    peak = peak.max(m);
                }
                let db = 20.0 * (peak / norm_base + 1e-9).log10();
                ((db - SPECTRUM_DB_FLOOR) / (SPECTRUM_DB_CEIL - SPECTRUM_DB_FLOOR)).clamp(0.0, 1.0)
            })
            .collect();
        Some(bands)
    }

    /// 把一帧频谱交给发射线程（信箱为 None 时静默丢弃，单测用）。
    ///
    /// 不在音频线程上直接 `app.emit`：见 SpectrumMailbox 的注释。
    fn emit(&self, bands: Vec<f32>) {
        if let Some(mailbox) = &self.mailbox {
            mailbox.offer(bands);
        }
    }
}

impl Drop for SpectrumTap {
    fn drop(&mut self) {
        // 播放器销毁时叫醒发射线程让它退出（线程持有 Arc，不 close 会一直等）
        if let Some(mailbox) = &self.mailbox {
            mailbox.close();
        }
    }
}

// ---------- DspSource ----------

/// 挂在解码器外的效果链 Source。见模块注释的线程与时间域约定。
pub struct DspSource {
    inner: Box<dyn Source + Send>,
    fx: Arc<AudioFx>,
    epoch: std::time::Instant,

    // 每块刷新的参数快照（try_lock 失败沿用旧值）
    span_left: usize,
    /// 块内已消费的样本数（淡入淡出的块内插值基准）
    span_elapsed: usize,
    /// 块起始时刻（epoch 单调毫秒）
    span_now_ms: u64,
    channels: usize,
    eq: Option<Vec<EqChannel>>,
    /// 当前均衡器链对应的 (参数, 采样率, 声道数)：任一变化都重建系数
    eq_sig: Option<(EqParams, u32, usize)>,
    preamp: f32,
    loudnorm: bool,
    /// ReplayGain 静态增益快照（1.0 = 不处理；见 `refresh_span`）
    static_gain: f32,
    fade_kind: FadeKind,
    fade_start_ms: u64,
    fade_dur_ms: u64,
    norm: LoudNormState,
    /// 频谱采样器（None = 无处推送，如单测）；开关状态缓存在 spectrum_on，
    /// 关闭时 next() 里的采样路径零开销
    spectrum: Option<SpectrumTap>,
    spectrum_on: bool,
    /// 频谱混音累加器：交织流按帧（所有声道）求和取均值后再进采样器
    spectrum_acc: f32,
    /// 实时 PCM 订阅者快照（live_subtitles / 播放识曲）：固定容量数组
    ///（try_read 取，Copy 无堆分配），开关缓存在 pcm_on，关闭时 next()
    /// 里的采样路径零开销；多订阅者同一解码帧逐个喂
    pcm_taps: [Option<Arc<super::pcm_tap::PcmTap>>; MAX_PCM_TAPS],
    pcm_on: bool,
    /// PCM 采样混音累加器：与频谱同一口径（交织帧求均值），独立于频谱开关
    pcm_acc: f32,
    /// 帧内声道游标（采样按声道交织到达）
    ch_pos: usize,
}

impl DspSource {
    pub fn new(
        inner: Box<dyn Source + Send>,
        fx: Arc<AudioFx>,
        epoch: std::time::Instant,
        spectrum: Option<SpectrumTap>,
    ) -> Self {
        let spectrum_on = fx.spectrum_enabled();
        let pcm_on = fx.pcm_tap_enabled();
        let pcm_taps = if pcm_on {
            fx.pcm_taps().unwrap_or([const { None }; MAX_PCM_TAPS])
        } else {
            [const { None }; MAX_PCM_TAPS]
        };
        let inner = Box::new(super::pitch::PitchSource::new(inner, Arc::clone(&fx)));
        Self {
            inner,
            fx,
            epoch,
            span_left: 0,
            span_elapsed: 0,
            span_now_ms: 0,
            channels: 2,
            eq: None,
            eq_sig: None,
            preamp: 1.0,
            loudnorm: false,
            static_gain: 1.0,
            fade_kind: FadeKind::None,
            fade_start_ms: 0,
            fade_dur_ms: 0,
            norm: LoudNormState::new(),
            spectrum,
            spectrum_on,
            spectrum_acc: 0.0,
            pcm_taps,
            pcm_on,
            pcm_acc: 0.0,
            ch_pos: 0,
        }
    }

    /// 块边界：读参数、必要时重建滤波器、结算响度块。
    fn refresh_span(&mut self) {
        let rate = self.inner.sample_rate().get();
        let channels = (self.inner.channels().get() as usize).max(1);
        self.channels = channels;
        self.span_now_ms = self.epoch.elapsed().as_millis() as u64;
        self.span_elapsed = 0;

        // 频谱采样：跟随采样率；开关状态这里统一快照，刚开启时清一次
        // 残留样本（关着的那些秒里 ring 里存的是旧音频）
        if let Some(tap) = &mut self.spectrum {
            tap.set_rate(rate);
        }
        let on = self.fx.spectrum_enabled();
        if on && !self.spectrum_on {
            if let Some(tap) = &mut self.spectrum {
                tap.reset();
            }
        }
        self.spectrum_on = on;

        // 实时 PCM 采样：每块重新快照订阅列表，订阅/注销在下一个块边界
        // 生效；采样率跟随当前流，喂给全部订阅者（帧口径一致）
        self.pcm_on = self.fx.pcm_tap_enabled();
        // try_read 失败沿用旧快照：被注销的 tap 已 closed（push no-op），
        // 新订阅最迟在下一个拿到锁的块边界接入
        if self.pcm_on {
            // try_read 失败沿用旧快照（clone 仅引用计数）；新订阅最迟在
            // 下一个块边界接入
            self.pcm_taps = self.fx.pcm_taps().unwrap_or_else(|| self.pcm_taps.clone());
        }
        for tap in self.pcm_taps.iter().flatten() {
            tap.set_rate(rate);
        }

        // ReplayGain 静态增益：换曲目时引擎线程写，这里每块读一次原子
        // （块内保持一致，避免一个块里两种增益拼在一起）
        self.static_gain = self.fx.static_gain();

        // 均衡器：参数 / 采样率 / 声道数任一变化都重建系数
        if let Ok(p) = self.fx.eq.try_read() {
            let p = p.clone();
            let active = eq_active(&p);
            let rebuild = match &self.eq_sig {
                Some((cp, cr, cc)) => *cp != p || *cr != rate || *cc != channels,
                None => true,
            };
            if active {
                if rebuild || self.eq.is_none() {
                    self.eq = Some(
                        (0..channels)
                            .map(|_| EqChannel::build(rate as f32, &p.gains_db))
                            .collect(),
                    );
                }
                // 自动防削波前置放大：用户值 - 最大正增益（全负增益不补偿）
                let max_boost = p.gains_db.iter().copied().fold(0.0f32, f32::max);
                self.preamp = 10f32.powf((p.preamp_db - max_boost) / 20.0);
            } else {
                // 关闭 = 直通；链留着不重建，eq_sig 照常记录，重开时按需重建
                self.eq = None;
                self.preamp = 1.0;
            }
            self.eq_sig = Some((p, rate, channels));
        }

        self.loudnorm = self.fx.loudnorm();
        if let Ok(fp) = self.fx.fade.try_read() {
            self.fade_dur_ms = fp.duration_ms.max(1);
        }
        if let Ok(cmd) = self.fx.fade_cmd.try_read() {
            self.fade_kind = cmd.kind;
            self.fade_start_ms = cmd.start_ms;
        }

        // 响度块结算 + 增益向目标靠拢（先测上一块，再按块长平滑）
        let span_len = self.inner.current_span_len().unwrap_or(4096).max(1);
        let span_secs = span_len as f64 / rate as f64 / channels as f64;
        self.norm.finish_span(span_secs);
        if !self.loudnorm {
            self.norm.reset();
        }

        self.span_left = span_len;
    }

    /// 当前样本的淡入淡出增益（块内按样本推进，块间无跳变）。
    #[inline]
    fn fade_gain(&self) -> f32 {
        match self.fade_kind {
            FadeKind::None => 1.0,
            FadeKind::In | FadeKind::Out => {
                if self.fade_dur_ms == 0 {
                    return 1.0;
                }
                let per_sample_ms =
                    1000.0 / self.inner.sample_rate().get() as f32 / self.channels as f32;
                let elapsed_ms = self.span_now_ms as f32 + self.span_elapsed as f32 * per_sample_ms
                    - self.fade_start_ms as f32;
                let t = (elapsed_ms.max(0.0) / self.fade_dur_ms as f32).clamp(0.0, 1.0);
                match self.fade_kind {
                    FadeKind::In => t,
                    FadeKind::Out => 1.0 - t,
                    FadeKind::None => 1.0,
                }
            }
        }
    }
}

impl Iterator for DspSource {
    type Item = f32;

    fn next(&mut self) -> Option<f32> {
        let x = self.inner.next()?;
        if self.span_left == 0 {
            self.refresh_span();
        }
        self.span_left = self.span_left.saturating_sub(1);

        let ch = self.ch_pos;
        self.ch_pos = (self.ch_pos + 1) % self.channels;

        // 频谱采样（解码域样本：效果关闭时与输出逐位相同；开 EQ/归一化时
        // 装饰背景不跟随效果，换取快路径零成本和固定的视觉标尺）。
        // 交织的多声道样本先按帧混成单声道（直接喂交织流会让频谱按奈奎斯特折叠）。
        // FFT 在攒满一个窗的那次 next() 里做（几十微秒），实时路径可承受。
        if self.spectrum_on {
            self.spectrum_acc += x;
            if self.ch_pos == 0 {
                let frame = self.spectrum_acc / self.channels as f32;
                self.spectrum_acc = 0.0;
                if let Some(tap) = &mut self.spectrum {
                    if let Some(bands) = tap.push(frame) {
                        tap.emit(bands);
                    }
                }
            }
        }

        // 实时 PCM 采样：与频谱同一解码域/混音口径（交织帧求均值）；
        // 读者是订阅方工作线程（live_subtitles / 识曲），push 永不阻塞
        //（try_lock 语义）；多订阅者同帧逐个喂，无订阅者直通零开销
        if self.pcm_on && self.pcm_taps.iter().any(|t| t.is_some()) {
            self.pcm_acc += x;
            if self.ch_pos == 0 {
                let frame = self.pcm_acc / self.channels as f32;
                self.pcm_acc = 0.0;
                for tap in self.pcm_taps.iter().flatten() {
                    tap.push(frame);
                }
            }
        }

        // 直通快路径：三种效果都没开，逐位透传
        if self.eq.is_none()
            && !self.loudnorm
            && self.static_gain == 1.0
            && self.fade_kind == FadeKind::None
        {
            return Some(x);
        }

        // ReplayGain 静态增益在效果链最前面：它是「这首曲子本来就该多大」，
        // 后面的均衡器 / 归一化都应当在已经对齐过的响度上工作。
        let mut s = x * self.static_gain;
        if let Some(chs) = &mut self.eq {
            if let Some(c) = chs.get_mut(ch) {
                s = c.process(s);
            }
            s *= self.preamp;
        }
        // 只有「往外放大」才需要软限幅；静态增益 < 1 是压低，不可能削波
        let boosting = self.eq.is_some() || self.loudnorm || self.static_gain > 1.0;
        if self.loudnorm {
            self.norm.accumulate(x);
            s = (s as f64 * self.norm.gain) as f32;
        }
        s *= self.fade_gain();
        self.span_elapsed += 1;
        if boosting {
            s = soft_limit(s);
        }
        Some(s)
    }

    fn size_hint(&self) -> (usize, Option<usize>) {
        self.inner.size_hint()
    }
}

impl Source for DspSource {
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
        // seek 落点之外的历史样本不能再进滤波器（IIR 状态对应旧位置），
        // 全部清零 —— 否则拖动进度条后有一声「啵」。
        if let Some(chs) = &mut self.eq {
            for c in chs {
                c.reset();
            }
        }
        // 响度估计保留（同一首曲子的响度不因 seek 改变），只丢未结算的半块
        self.norm.acc_sq = 0.0;
        self.norm.acc_n = 0;
        self.spectrum_acc = 0.0;
        if let Some(tap) = &mut self.spectrum {
            tap.reset();
        }
        self.span_left = 0;
        self.span_elapsed = 0;
        self.ch_pos = 0;
        self.inner.try_seek(pos)
    }
}

// ---------- 多声道降混 ----------

/// 多声道（5.1 / 7.1 / quad …）→ 立体声的降混 `Source`。
///
/// 为什么必须自己降混：rodio 的 `ChannelCountConverter` 在 `from > to` 时**只取前
/// `to` 个声道、其余直接丢弃**（rodio-0.22.2 `src/conversions/channels.rs:51-90`）。
/// 于是 5.1 环绕曲目播到声卡只剩 FL/FR —— 中置（人声与主旋律常在这里）、环绕、
/// LFE 全部消失，混音电平还比立体声母带低 6~10 dB。2026-10-31 用户报的
/// 「某首全景声曲目在线首播几乎没声音、下一首再回来就正常」正是此：
/// 首播 probe 到 5.1 FLAC 被砍成前两声道，重播时上游回退成 mp3 立体声，所以"正常"。
///
/// 权重取常用降混矩阵：`L = FL + 0.7071·(FC + SL) + 0.5·LFE`，R 对称；其他声道数
/// 按各自缺失的声位移除对应项（见 `mix_frame`）。降混后峰值可能超过 1.0，
/// 用 `soft_limit` 压回 ±1（与 EQ / 响度归一化同一条膝点，直通路径仍逐位不变）。
///
/// 矩阵与 LFE 权重的实测依据（用户报的那首 5.1 FLAC，取 60s）：各声道 rms
/// FL −25.1 / FR −24.7 / FC −20.8 / LFE −23.0 / RL −24.8 / RR −25.2 dBFS。
/// 中置最响（人声与主旋律在这里），只留 FL/FR 还低了 ~6 dB；降混后整段
/// −16.9 dBFS、峰值 1.057（60s 内仅 0.001% 样本越过 0.95 膝点）。LFE 的低频
/// 比主声道高 8.8 dB，按 0.5 并入后低频只补 ~1.6 dB，既补回下潜又不会轰头，
/// 因此保留 LFE 项（ITU-R BS.775 的电影降混是直接丢 LFE，音乐场景不同）。
pub struct DownmixToStereo {
    inner: Box<dyn Source + Send>,
    src_ch: usize,
    frame: Vec<f32>,
    out: [f32; 2],
    /// 2 = 下一帧还没算出来
    out_pos: usize,
}

impl DownmixToStereo {
    pub fn new(inner: Box<dyn Source + Send>) -> Self {
        let src_ch = (inner.channels().get() as usize).max(1);
        Self {
            inner,
            src_ch,
            frame: vec![0.0; src_ch],
            out: [0.0, 0.0],
            out_pos: 2,
        }
    }

    /// 读满一帧。流结束（不足一帧）返回 false：半帧整帧丢弃，不能切在半帧上。
    fn fill_frame(&mut self) -> bool {
        for slot in self.frame.iter_mut() {
            match self.inner.next() {
                Some(v) => *slot = v,
                None => return false,
            }
        }
        true
    }
}

/// 一帧（按声道交织的整帧）→ 一帧立体声。
///
/// 声道顺序按 WAV/FLAC 的默认通道分配：5.1(side) = FL FR FC LFE SL SR，
/// 7.1 = FL FR FC LFE BL BR SL SR，6.1 = FL FR FC LFE BC SL SR，
/// quad = FL FR BL BR，5.0 = FL FR FC BL BR，3.0 = FL FR FC。
fn mix_frame(frame: &[f32]) -> [f32; 2] {
    // 中置 / 环绕 → 左右，-3dB 功率守恒（1/√2）
    const C: f32 = std::f32::consts::FRAC_1_SQRT_2;
    const LFE: f32 = 0.5;
    let at = |i: usize| frame.get(i).copied().unwrap_or(0.0);
    match frame.len() {
        0 => [0.0, 0.0],
        // 单声道：双声道复制，不再走 rodio 的复制路径（保持一致的电平）
        1 => [at(0), at(0)],
        2 => [at(0), at(1)],
        3 => [at(0) + C * at(2), at(1) + C * at(2)],
        4 => [at(0) + C * at(2), at(1) + C * at(3)],
        5 => [
            at(0) + C * (at(2) + at(3)),
            at(1) + C * (at(2) + at(4)),
        ],
        6 => [
            at(0) + C * (at(2) + at(4)) + LFE * at(3),
            at(1) + C * (at(2) + at(5)) + LFE * at(3),
        ],
        7 => [
            at(0) + C * (at(2) + at(4) + at(5)) + LFE * at(3),
            at(1) + C * (at(2) + at(4) + at(6)) + LFE * at(3),
        ],
        8 => [
            at(0) + C * (at(2) + at(4) + at(6)) + LFE * at(3),
            at(1) + C * (at(2) + at(5) + at(7)) + LFE * at(3),
        ],
        // 未知宽布局：前两个当左右，其余按 1/√k 功率守恒并入两侧（宁可糊也不要丢内容）。
        // 不能用固定系数：12 声道这类最坏情形会把 10 条声道各按 0.353 叠起来 →
        // 总和 3.5 倍满幅，soft_limit 被推到底，听感是糊而响的失真。
        n => {
            let g = C / ((n - 2) as f32).sqrt();
            let mut l = at(0);
            let mut r = at(1);
            for i in 2..n {
                let v = at(i) * g;
                l += v;
                r += v;
            }
            [l, r]
        }
    }
}

impl Iterator for DownmixToStereo {
    type Item = f32;

    /// 下界/上界都换算成「帧数 × 2」：留半帧会让 rodio 的 Take 切在帧中间，
    /// 之后的样本全部错位一个声道（听感是持续的爆音）。
    fn size_hint(&self) -> (usize, Option<usize>) {
        let ch = self.src_ch.max(1);
        let (lower, upper) = self.inner.size_hint();
        (lower / ch * 2, upper.map(|n| n / ch * 2))
    }

    fn next(&mut self) -> Option<f32> {
        if self.out_pos >= 2 {
            if !self.fill_frame() {
                return None;
            }
            let [l, r] = mix_frame(&self.frame);
            self.out = [soft_limit(l), soft_limit(r)];
            self.out_pos = 0;
        }
        let v = self.out[self.out_pos];
        self.out_pos += 1;
        Some(v)
    }
}

impl Source for DownmixToStereo {
    fn current_span_len(&self) -> Option<usize> {
        // 样本数按声道数同比例缩小：不折算的话 rodio 的 Take 会切在半帧上，
        // 每次块边界都错位一个声道，声音会变成一堆爆音。
        self.inner
            .current_span_len()
            .map(|n| (n / self.src_ch.max(1)) * 2)
    }

    fn channels(&self) -> ChannelCount {
        ChannelCount::new(2).expect("2 声道恒有效")
    }

    fn sample_rate(&self) -> SampleRate {
        self.inner.sample_rate()
    }

    fn total_duration(&self) -> Option<Duration> {
        self.inner.total_duration()
    }

    fn try_seek(&mut self, pos: Duration) -> Result<(), SeekError> {
        // 丢掉未播完的输出帧，避免 seek 后先响一声旧位置
        self.out_pos = 2;
        self.inner.try_seek(pos)
    }
}


#[cfg(test)]
mod tests {
    use super::*;

    // ---------- 频谱采样 ----------

    /// FFT 与朴素 DFT 对拍：N=64 随机信号，误差应在 f32 精度量级
    #[test]
    fn fft_matches_naive_dft() {
        let n = 64;
        let mut re: Vec<f32> = (0..n)
            .map(|i| ((i * 37) % 13) as f32 * 0.17 - 1.0)
            .collect();
        let mut im: Vec<f32> = (0..n).map(|i| ((i * 11) % 7) as f32 * 0.23 - 0.5).collect();
        fft_inplace(&mut re, &mut im);
        for k in 0..n {
            let mut expect_re = 0.0f32;
            let mut expect_im = 0.0f32;
            for t in 0..n {
                let ang = -2.0 * std::f32::consts::PI * (k * t) as f32 / n as f32;
                let (x, y) = (
                    ((t * 37) % 13) as f32 * 0.17 - 1.0,
                    ((t * 11) % 7) as f32 * 0.23 - 0.5,
                );
                expect_re += x * ang.cos() - y * ang.sin();
                expect_im += x * ang.sin() + y * ang.cos();
            }
            assert!(
                (re[k] - expect_re).abs() < 1e-3 && (im[k] - expect_im).abs() < 1e-3,
                "bin {k}: got ({}, {}), want ({}, {})",
                re[k],
                im[k],
                expect_re,
                expect_im
            );
        }
    }

    /// 1kHz 满幅正弦应主要落在对应频段且归一化后接近满格
    #[test]
    fn spectrum_band_energy_maps_to_unit_range() {
        let rate = 44_100u32;
        let mut tap = SpectrumTap::new(None);
        tap.set_rate(rate);
        // 首窗无节流拦截：喂满 2048 个样本后 push 一定返回一帧频段
        let mut bands = None;
        for i in 0..SPECTRUM_FFT_SIZE {
            let t = i as f32 / rate as f32;
            bands = tap.push((2.0 * std::f32::consts::PI * 1000.0 * t).sin());
        }
        let bands = bands.expect("第一个满窗应产出频段");
        // 1kHz 对应的 bin 落在哪个频段
        let half = SPECTRUM_FFT_SIZE / 2;
        let bin = (1000.0 / (rate as f32 / 2.0) * half as f32).round() as usize;
        let idx = tap
            .edges
            .iter()
            .position(|(lo, hi)| bin >= *lo && bin < *hi)
            .expect("1kHz 必须落在频段范围内");
        assert!(
            bands[idx] > 0.9,
            "1kHz 满幅正弦应接近满格，实际 {}",
            bands[idx]
        );
    }

    /// 频段边界单调不重叠，覆盖 40Hz..16kHz
    #[test]
    fn band_edges_are_monotonic_and_covered() {
        let edges = band_edges(44_100);
        assert_eq!(edges.len(), SPECTRUM_BANDS);
        for w in edges.windows(2) {
            assert!(w[0].1 <= w[1].0 + 1, "频段应首尾衔接不重叠");
            assert!(w[0].0 < w[0].1, "每个频段至少一个 bin");
        }
        // 首段有效；末段封顶在 16kHz（< 奈奎斯特），终点不得越过半谱 bin 数
        assert!(edges[0].0 < edges[0].1);
        assert!(edges.last().unwrap().1 <= SPECTRUM_FFT_SIZE / 2);
    }

    // ---------- 均衡器 ----------

    #[test]
    fn eq_inactive_when_disabled_or_flat() {
        let mut p = EqParams::default();
        assert!(!eq_active(&p), "默认关闭");

        p.enabled = true;
        assert!(!eq_active(&p), "十段全 0 且前置放大 0 = 直通");

        p.gains_db[3] = 0.001;
        assert!(!eq_active(&p), "微小于阈值视为 0");

        p.gains_db[3] = 3.0;
        assert!(eq_active(&p));
        p.gains_db[3] = 0.0;
        p.preamp_db = -2.0;
        assert!(eq_active(&p), "只动前置放大也算开启");
    }

    #[test]
    fn peaking_at_zero_gain_is_unity() {
        // 0 dB 峰值滤波器 b1==a1、b2==a2、b0==1：TDF2 下应逐样本恒等
        let mut b = Biquad::peaking(44100.0, 1000.0, 0.0, EQ_Q);
        for i in 0..64 {
            let x = ((i as f32) * 0.1).sin();
            assert!((b.process(x) - x).abs() < 1e-6, "0dB 滤波器不改变样本");
        }
    }

    #[test]
    fn peaking_boosts_band_frequency() {
        // +12dB @1kHz：稳态 1kHz 正弦的峰值应 ≈ 4（+12dB）；31Hz 处几乎不变。
        // 注意必须测**稳态峰值**——单个样本点的值由相位决定，不代表幅度。
        let fs = 44100.0f32;
        let mut b = Biquad::peaking(fs, 1000.0, 12.0, EQ_Q);
        let mut peak = 0.0f32;
        for i in 0..fs as usize / 10 {
            let x = (2.0 * std::f32::consts::PI * 1000.0 * i as f32 / fs).sin();
            let y = b.process(x);
            if i > fs as usize / 10 - 1000 {
                peak = peak.max(y.abs());
            }
        }
        assert!(
            (peak - 10f32.powf(12.0 / 20.0)).abs() < 0.1,
            "1kHz 增益段稳态峰值应 ≈ 4（实际 {peak}）"
        );

        let mut b2 = Biquad::peaking(fs, 1000.0, 12.0, EQ_Q);
        let mut low_peak = 0.0f32;
        for i in 0..fs as usize / 10 {
            let x = (2.0 * std::f32::consts::PI * 31.0 * i as f32 / fs).sin();
            let y = b2.process(x);
            if i > fs as usize / 10 - 1000 {
                low_peak = low_peak.max(y.abs());
            }
        }
        assert!(
            low_peak < 1.05,
            "31Hz 远离 1kHz 峰值，增益应接近 1（实际 {low_peak}）"
        );
    }

    // ---------- 响度归一化 ----------

    #[test]
    fn loudnorm_gain_clamped() {
        // 极响的块（RMS≈1）→ 目标增益应压到下限而不是无限削
        let mut st = LoudNormState::new();
        for _ in 0..512 {
            st.accumulate(0.999);
        }
        st.finish_span(0.01);
        for _ in 0..2000 {
            for _ in 0..512 {
                st.accumulate(0.999);
            }
            st.finish_span(0.01);
        }
        assert!(
            (st.gain - LOUDNORM_MAX_CUT).abs() < 1e-6,
            "极响输入增益应收敛到 -12dB 下限（实际 {}）",
            st.gain
        );

        // 极轻的块（RMS 0.02，目标增益 +15dB 超上限）→ 增益收敛到 +12dB 上限
        let mut st2 = LoudNormState::new();
        for _ in 0..4000 {
            for _ in 0..512 {
                st2.accumulate(0.02);
            }
            st2.finish_span(0.01);
        }
        assert!(
            (st2.gain - LOUDNORM_MAX_BOOST).abs() < 1e-6,
            "极轻输入增益应收敛到 +12dB 上限（实际 {}）",
            st2.gain
        );
    }

    #[test]
    fn loudnorm_silence_does_not_adapt() {
        let mut st = LoudNormState::new();
        // 先测一段正常响度
        for _ in 0..512 {
            st.accumulate(0.15);
        }
        st.finish_span(0.01);
        let g_before = st.gain;
        // 静音块：不参与测量，增益不应被推向 Boost
        for _ in 0..2000 {
            st.finish_span(0.01);
        }
        assert!(st.mean_sq > 0.0, "静音块不能清空已测响度");
        assert!(
            (st.gain - g_before).abs() < 1e-9,
            "纯静音期间增益应冻结（{} → {}）",
            g_before,
            st.gain
        );
    }

    // ---------- 软限幅 ----------

    #[test]
    fn soft_limit_passthrough_below_knee() {
        for x in [-0.94f32, -0.5, 0.0, 0.5, 0.94] {
            assert_eq!(soft_limit(x), x, "膝点内应逐位直通");
        }
    }

    #[test]
    fn soft_limit_tames_peaks() {
        assert!(soft_limit(1.7) <= 1.0, "削峰不超过满幅");
        assert!(soft_limit(-1.7) >= -1.0);
        assert!(soft_limit(1.7) > 0.95, "削峰不改变符号且保留响度");
        // 连续性：膝点处不跳变
        assert!((soft_limit(0.95) - 0.95).abs() < 1e-6);
    }

    // ---------- 多声道降混 ----------

    /// 最简单的定长交织源：给降混测试喂确定样本（不够一帧时提前结束）。
    struct RawSource {
        data: Vec<f32>,
        pos: usize,
        channels: ChannelCount,
        rate: SampleRate,
        span: Option<usize>,
    }

    impl RawSource {
        fn new(data: Vec<f32>, channels: u16, span: Option<usize>) -> Self {
            Self {
                data,
                pos: 0,
                channels: ChannelCount::new(channels).expect("声道数非零"),
                rate: SampleRate::new(44_100).expect("采样率非零"),
                span,
            }
        }
    }

    impl Iterator for RawSource {
        type Item = f32;

        fn next(&mut self) -> Option<f32> {
            let v = self.data.get(self.pos).copied();
            if v.is_some() {
                self.pos += 1;
            }
            v
        }
    }

    impl Source for RawSource {
        fn current_span_len(&self) -> Option<usize> {
            self.span
        }

        fn channels(&self) -> ChannelCount {
            self.channels
        }

        fn sample_rate(&self) -> SampleRate {
            self.rate
        }

        fn total_duration(&self) -> Option<Duration> {
            None
        }
    }

    #[test]
    fn downmix_51_folds_center_and_surround() {
        // 5.1(side) = FL FR FC LFE SL SR
        let [l, r] = mix_frame(&[1.0, 2.0, 3.0, 4.0, 5.0, 6.0]);
        let c = std::f32::consts::FRAC_1_SQRT_2;
        let want_l = 1.0 + c * (3.0 + 5.0) + 0.5 * 4.0;
        let want_r = 2.0 + c * (3.0 + 6.0) + 0.5 * 4.0;
        assert!((l - want_l).abs() < 1e-4, "左声道应含中置与左环绕: {l} vs {want_l}");
        assert!((r - want_r).abs() < 1e-4, "右声道应含中置与右环绕: {r} vs {want_r}");
        // 只取前两声道的旧行为会得到 1.0 / 2.0（约低 18dB），这里必须明显更大
        assert!(l > 1.0 + c * 3.0, "中置必须参与降混");
    }

    #[test]
    fn downmix_reports_stereo_and_halves_frame_count() {
        // 3 帧 6 声道 = 18 个样本 → 3 帧 2 声道 = 6 个样本
        // 数值压在膝点以下，避免被 soft_limit 削峰干扰断言
        let src = RawSource::new((0..18).map(|i| i as f32 / 20.0).collect(), 6, None);
        let mut dm = DownmixToStereo::new(Box::new(src));
        assert_eq!(dm.channels().get(), 2, "输出的声道数必须是 2");
        let out: Vec<f32> = dm.by_ref().collect();
        assert_eq!(out.len(), 6, "样本数按帧折算，不能留半帧");
        // 第一帧 FL=0 FR=.05 FC=.1 LFE=.15 SL=.2 SR=.25
        let c = std::f32::consts::FRAC_1_SQRT_2;
        let want_l = 0.0 + c * (0.1 + 0.2) + 0.5 * 0.15;
        let want_r = 0.05 + c * (0.1 + 0.25) + 0.5 * 0.15;
        assert!((out[0] - want_l).abs() < 1e-4, "{} vs {}", out[0], want_l);
        assert!((out[1] - want_r).abs() < 1e-4, "{} vs {}", out[1], want_r);
    }

    #[test]
    fn downmix_span_len_is_frame_aligned() {
        let src = RawSource::new(vec![0.0; 12], 6, Some(12));
        let dm = DownmixToStereo::new(Box::new(src));
        assert_eq!(dm.current_span_len(), Some(4), "12 个 6 声道样本 = 2 帧 = 4 个立体声样本");
    }

    #[test]
    fn downmix_tames_overshoot() {
        // 满幅 5.1 降混后峰值会超过 1.0，必须被软限幅压住
        let src = RawSource::new(vec![1.0; 6], 6, None);
        let mut dm = DownmixToStereo::new(Box::new(src));
        let out: Vec<f32> = dm.by_ref().collect();
        assert_eq!(out.len(), 2);
        assert!(out[0] <= 1.0 && out[0] > 0.95, "超幅应压回 ±1 内且保留响度: {}", out[0]);
    }

    #[test]
    fn downmix_quad_and_50_map_expected_channels() {
        let c = std::f32::consts::FRAC_1_SQRT_2;
        // quad = FL FR BL BR
        let [l, r] = mix_frame(&[1.0, 2.0, 3.0, 4.0]);
        assert!((l - (1.0 + c * 3.0)).abs() < 1e-4, "quad 左: {l}");
        assert!((r - (2.0 + c * 4.0)).abs() < 1e-4, "quad 右: {r}");
        // 5.0 = FL FR FC BL BR（没有 LFE，构型里第 3 个样本是中置）
        let [l, r] = mix_frame(&[1.0, 2.0, 3.0, 4.0, 5.0]);
        assert!((l - (1.0 + c * (3.0 + 4.0))).abs() < 1e-4, "5.0 左: {l}");
        assert!((r - (2.0 + c * (3.0 + 5.0))).abs() < 1e-4, "5.0 右: {r}");
    }

    #[test]
    fn downmix_61_and_71_use_back_and_side_channels() {
        let c = std::f32::consts::FRAC_1_SQRT_2;
        // 6.1 = FL FR FC LFE BC SL SR：后中置需同时进左右，环绕各归一侧
        let [l, r] = mix_frame(&[1.0, 2.0, 3.0, 4.0, 5.0, 6.0, 7.0]);
        let want = 0.5 * 4.0;
        assert!((l - (1.0 + c * (3.0 + 5.0 + 6.0) + want)).abs() < 1e-4, "6.1 左: {l}");
        assert!((r - (2.0 + c * (3.0 + 5.0 + 7.0) + want)).abs() < 1e-4, "6.1 右: {r}");
        // 7.1 = FL FR FC LFE BL BR SL SR
        let [l, r] = mix_frame(&[1.0, 2.0, 3.0, 4.0, 5.0, 6.0, 7.0, 8.0]);
        assert!((l - (1.0 + c * (3.0 + 5.0 + 7.0) + want)).abs() < 1e-4, "7.1 左: {l}");
        assert!((r - (2.0 + c * (3.0 + 6.0 + 8.0) + want)).abs() < 1e-4, "7.1 右: {r}");
    }

    #[test]
    fn downmix_wide_layout_is_power_normalized() {
        // 12 声道未知布局：多出来的 10 条按 1/√10 并入，不能线性叠成 3.5 倍
        let c = std::f32::consts::FRAC_1_SQRT_2;
        let mut frame = vec![0.0f32; 12];
        frame[2..].iter_mut().for_each(|s| *s = 1.0);
        let [l, r] = mix_frame(&frame);
        let want = 10.0 * c / 10.0f32.sqrt();
        assert!((l - want).abs() < 1e-4, "宽布局左: {l} vs {want}");
        assert!((r - want).abs() < 1e-4, "宽布局右: {r} vs {want}");
    }

    #[test]
    fn downmix_drops_partial_frame_at_eof() {
        // 不到一帧的尾巴整帧丢弃，宁可少一个样本也不要错位
        let src = RawSource::new(vec![0.1, 0.2, 0.3], 6, None);
        let mut dm = DownmixToStereo::new(Box::new(src));
        let out: Vec<f32> = dm.by_ref().collect();
        assert!(out.is_empty(), "不足一帧不应产出任何样本");
    }

    // ---------- 实时 PCM 采样（live_subtitles / 识曲多订阅） ----------

    /// 订阅契约：未订阅零采样；订阅后立体声按帧混单声道、采样率跟随解码器；
    /// 多订阅者（字幕 + 识曲）同帧各得一份；reset 清空在途并推进 epoch；
    /// 注销后零残留，最后一个订阅者卸下即回到零开销直通。
    #[test]
    fn pcm_taps_feed_all_subscribers_only_while_subscribed() {
        let fx = Arc::new(AudioFx::new());
        assert!(!fx.pcm_tap_enabled(), "未订阅不应存在采样路径");

        let tap = fx.subscribe_pcm_tap().unwrap();
        let tap2 = fx.subscribe_pcm_tap().unwrap();
        assert!(fx.pcm_tap_enabled(), "订阅即生效");
        assert_eq!(
            fx.pcm_taps().unwrap().iter().filter(|t| t.is_some()).count(),
            2
        );

        // 双订阅者同时活跃：8 个立体声样本 = 4 个单声道帧，各得一份
        let src = RawSource::new(vec![0.5; 8], 2, Some(8));
        let mut dsp = DspSource::new(Box::new(src), Arc::clone(&fx), std::time::Instant::now(), None);
        let _ = dsp.by_ref().count();
        let mut a = Vec::new();
        let mut b = Vec::new();
        assert!(tap.drain_into(&mut a).is_some());
        assert!(tap2.drain_into(&mut b).is_some());
        assert_eq!(a, vec![0.5; 4], "订阅者一：8 立体声样本 = 4 单声道帧");
        assert_eq!(b, vec![0.5; 4], "订阅者二同帧各得一份");
        assert_eq!(tap.sample_rate(), 44_100, "refresh_span 跟随解码器采样率");

        // epoch reset：在途样本清空、epoch 推进（旧 epoch 迟到结果可丢弃）
        tap.push(0.25);
        let epoch = tap.epoch();
        fx.reset_pcm_taps();
        let mut stale = Vec::new();
        assert!(tap.drain_into(&mut stale).is_some());
        assert!(stale.is_empty(), "reset 清空在途样本");
        assert_eq!(tap.epoch(), epoch + 1, "epoch 必须推进");

        // 注销订阅者一：只剩订阅者二被喂
        fx.unsubscribe_pcm_tap(&tap);
        assert!(tap.is_closed(), "注销即关闭");
        assert!(fx.pcm_tap_enabled(), "订阅者二仍在");
        let src = RawSource::new(vec![0.25; 8], 2, Some(8));
        let mut dsp = DspSource::new(Box::new(src), Arc::clone(&fx), std::time::Instant::now(), None);
        let _ = dsp.by_ref().count();
        let mut a2 = Vec::new();
        let _ = tap.drain_into(&mut a2);
        assert!(a2.is_empty(), "注销后不再被喂");
        let mut b2 = Vec::new();
        assert!(tap2.drain_into(&mut b2).is_some());
        assert_eq!(b2, vec![0.25; 4], "在册订阅者继续采样");

        // 注销最后一个：回到零开销直通
        fx.unsubscribe_pcm_tap(&tap2);
        assert!(!fx.pcm_tap_enabled());
        assert!(fx.pcm_taps().unwrap().iter().all(|t| t.is_none()));

        // 固定容量：最多 MAX_PCM_TAPS 路订阅，超限显式失败
        let extra: Vec<_> = (0..MAX_PCM_TAPS)
            .map(|_| fx.subscribe_pcm_tap().unwrap())
            .collect();
        assert!(fx.subscribe_pcm_tap().is_err(), "超过订阅槽上限必须显式失败");
        for t in &extra {
            fx.unsubscribe_pcm_tap(t);
        }
        assert!(!fx.pcm_tap_enabled());
    }
}
