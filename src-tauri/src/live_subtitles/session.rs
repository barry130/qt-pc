//! 实时字幕会话：一个显式用户会话 = 一个工作线程 + 一个 PcmTap。
//! 工作线程从 tap 排空 PCM（16k 单声道）攒窗，攒满送 WindowTranscriber，
//! 结果经 emit 回调广播（生产实现 = tauri 事件；测试 = 收集向量）。
//! 会话停止：cancel + tap.close() + 卸下 AudioFx 里的 tap —— 没有
//! 显式会话就不存在任何采样路径，也没有任何后台采集线程。

use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
#[cfg(test)]
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde::Serialize;

use crate::audio::fx::AudioFx;
use crate::audio::pcm_tap::PcmTap;

use super::engine;
use super::wav::{self, Resampler, TARGET_RATE};

/// 工作线程的轮询间隔：攒窗未满时的睡眠，也是停止指令的感知延迟上界。
const POLL: Duration = Duration::from_millis(100);
/// whisper-cli 推理线程数（与 podcast 链路默认一致）。
const WHISPER_THREADS: u8 = 4;

/// 事件回调：生产 = AppHandle emit；测试 = 收集。
pub type EmitFn = Arc<dyn Fn(LiveEvent) + Send + Sync>;

/// 单条实时字幕 cue（时间在会话内容时间轴上，单位毫秒）。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveCue {
    pub start_ms: i64,
    pub end_ms: i64,
    pub text: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveWindowEvent {
    pub session_id: u64,
    pub window_index: u64,
    /// 窗在会话内容时间轴上的起点/终点（16k 采样累计，毫秒）
    pub start_ms: i64,
    pub end_ms: i64,
    pub cues: Vec<LiveCue>,
    /// 本窗音频时长（应等于窗口目标；短于目标 = 音频流结束了）
    pub audio_ms: u64,
    /// 识别耗时（模型加载 + 推理）：字幕滞后量的直接来源
    pub compute_ms: u64,
    /// 本窗期间被背压挤掉/丢失的音频时长（实时性兜底发生了）
    pub dropped_ms: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveErrorEvent {
    pub session_id: u64,
    pub window_index: u64,
    pub message: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveEndedEvent {
    pub session_id: u64,
}

#[derive(Debug, Clone)]
pub enum LiveEvent {
    Window(LiveWindowEvent),
    Error(LiveErrorEvent),
    Ended(LiveEndedEvent),
}

/// 会话状态快照（命令返回值 / stop 返回值）。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveSubtitleStatus {
    pub active: bool,
    pub session_id: Option<u64>,
    pub language: String,
    pub window_ms: u64,
    pub windows_done: u64,
    pub windows_failed: u64,
    pub last_compute_ms: Option<u64>,
}

impl LiveSubtitleStatus {
    pub fn inactive() -> Self {
        Self {
            active: false,
            session_id: None,
            language: String::new(),
            window_ms: 0,
            windows_done: 0,
            windows_failed: 0,
            last_compute_ms: None,
        }
    }
}

/// 单窗转写抽象：生产 = whisper-cli 子进程；测试 = 假实现。
pub trait WindowTranscriber: Send + Sync {
    fn transcribe(&self, wav: &[u8], language: &str, cancel: &AtomicBool) -> Result<Vec<LiveCue>, String>;
    /// 首批有效 PCM 到达时的引擎预热钩子（默认无操作：whisper 子进程引擎
    /// 无需预热）。同步调用，运行在会话工作线程上 —— 不另起线程；失败由
    /// 实现静默（保持首窗 transcribe 的既有报错语义，预热只被会话调一次）。
    fn prewarm(&self, _language: &str) {}
    fn cleanup(&self) {}
}

/// 生产实现：同一份 native.podcastWhisper 引擎资产 + 每会话专属临时目录。
pub struct WhisperTranscriber {
    runtime: engine::WhisperRuntime,
    dir: PathBuf,
}

impl WhisperTranscriber {
    pub fn new(runtime: engine::WhisperRuntime, dir: PathBuf) -> Self {
        Self { runtime, dir }
    }
}

impl WindowTranscriber for WhisperTranscriber {
    fn transcribe(&self, wav: &[u8], language: &str, cancel: &AtomicBool) -> Result<Vec<LiveCue>, String> {
        // 数字静音门控：纯零/±1 bit 窗不进 whisper 引擎（实测静音窗触发幻觉输出）
        if wav::wav_is_digital_silence(wav) {
            return Ok(vec![]);
        }
        engine::transcribe_window(&self.runtime, wav, &self.dir, language, WHISPER_THREADS, cancel)
    }

    fn cleanup(&self) {
        // 会话结束清掉本会话的临时 WAV/JSON（失败静默：缓存目录本来就可再生成）
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

/// 会话参数（命令层负责钳制 window_ms；session 层信任调用方）。
#[derive(Debug, Clone)]
pub struct SessionOptions {
    pub language: String,
    pub window_ms: u64,
}

/// 跨线程共享的会话进度（status 快照读）。
pub struct SessionProgress {
    windows_done: AtomicU64,
    windows_failed: AtomicU64,
    last_compute_ms: AtomicU64,
}

impl SessionProgress {
    fn new() -> Self {
        Self {
            windows_done: AtomicU64::new(0),
            windows_failed: AtomicU64::new(0),
            last_compute_ms: AtomicU64::new(0),
        }
    }
}

/// 一个活跃会话。spawn 即装 tap 开采集；stop 即全量拆除。
pub struct Session {
    pub id: u64,
    pub tap: Arc<PcmTap>,
    cancel: Arc<AtomicBool>,
    progress: Arc<SessionProgress>,
    language: String,
    window_ms: u64,
}

impl Session {
    pub fn spawn(
        id: u64,
        fx: &AudioFx,
        opts: SessionOptions,
        transcriber: Arc<dyn WindowTranscriber>,
        emit: EmitFn,
    ) -> Result<Self, String> {
        let tap = fx
            .subscribe_pcm_tap()
            .map_err(|e| format!("实时采样订阅失败：{e}"))?;
        let cancel = Arc::new(AtomicBool::new(false));
        let progress = Arc::new(SessionProgress::new());
        Self::spawn_inner(
            id,
            tap,
            opts,
            transcriber,
            emit,
            cancel,
            progress,
        )
    }

    fn spawn_inner(
        id: u64,
        tap: Arc<PcmTap>,
        opts: SessionOptions,
        transcriber: Arc<dyn WindowTranscriber>,
        emit: EmitFn,
        cancel: Arc<AtomicBool>,
        progress: Arc<SessionProgress>,
    ) -> Result<Self, String> {
        let session = Self {
            id,
            tap: Arc::clone(&tap),
            cancel: Arc::clone(&cancel),
            progress: Arc::clone(&progress),
            language: opts.language.clone(),
            window_ms: opts.window_ms,
        };
        // 工作线程独立运行；Session 句柄本身不阻塞等待（stop 是信号式拆除，
        // 线程在 ≤POLL + 当前窗推理上限内自行退出）。
        let _ = std::thread::Builder::new()
            .name("live-subtitles".to_string())
            .spawn(move || {
                run_session(id, tap, cancel, opts, transcriber, progress, emit);
            });
        Ok(session)
    }

    /// 活跃状态快照。
    pub fn status(&self) -> LiveSubtitleStatus {
        self.snapshot(true)
    }

    /// 停止会话：信号式拆除（cancel + close tap + 卸载 AudioFx 出口），
    /// 返回结束时的计数快照（active=false）。工作线程随后自行退出。
    pub fn stop(self, fx: &AudioFx) -> LiveSubtitleStatus {
        self.cancel.store(true, Ordering::Relaxed);
        fx.unsubscribe_pcm_tap(&self.tap);
        self.snapshot(false)
    }

    fn snapshot(&self, active: bool) -> LiveSubtitleStatus {
        LiveSubtitleStatus {
            active,
            session_id: Some(self.id),
            language: self.language.clone(),
            window_ms: self.window_ms,
            windows_done: self.progress.windows_done.load(Ordering::Relaxed),
            windows_failed: self.progress.windows_failed.load(Ordering::Relaxed),
            last_compute_ms: {
                let v = self.progress.last_compute_ms.load(Ordering::Relaxed);
                if v == 0 { None } else { Some(v) }
            },
        }
    }
}

/// 工作线程主循环。
#[allow(clippy::too_many_arguments)]
fn run_session(
    session_id: u64,
    tap: Arc<PcmTap>,
    cancel: Arc<AtomicBool>,
    opts: SessionOptions,
    transcriber: Arc<dyn WindowTranscriber>,
    progress: Arc<SessionProgress>,
    emit: EmitFn,
) {
    let target_samples = ((opts.window_ms as usize * TARGET_RATE as usize) / 1000).max(1);
    let mut resampler: Option<Resampler> = None;
    let mut window: Vec<f32> = Vec::new();
    let mut window_index: u64 = 0;
    let mut emitted_samples: u64 = 0; // 会话内容时间轴（16k 样本累计）
    // 首批有效 PCM 只预热一次（会话级标志；实现侧另有已加载检查，双保险）
    let mut prewarmed = false;
    // epoch 对齐：seek/换轨（AudioFx::reset_pcm_taps）清空半窗旧音频；
    // 推理返回后再核对 epoch，旧 epoch 的迟到 cue 不下发（旧音频字幕不覆盖新内容）
    let mut window_epoch = tap.epoch();
    let mut accounted_tap_loss = 0;
    let mut pending_dropped_ms = 0;
    while !cancel.load(Ordering::Relaxed) && !tap.is_closed() {
        let mut chunk = Vec::new();
        // 批内一致：drain 与队列同锁返回 (采样率, epoch)，跨率/旧 epoch
        // 样本在 tap 锁内对账阶段已被整体丢弃，这里不会见到混合批
        let Some((rate, batch_epoch)) = tap.drain_into(&mut chunk) else {
            // 与渲染线程短暂碰锁：下一轮再试，不空转
            std::thread::sleep(Duration::from_millis(2));
            continue;
        };
        if batch_epoch != window_epoch {
            // 旧 epoch 批：半窗清空（旧音频不进新窗口）
            window.clear();
            resampler = None;
            window_epoch = batch_epoch;
        }
        // 非空且采样率已知 → 重采样并追加到窗口；空批不影响已有半窗
        if !chunk.is_empty() && rate != 0 {
            let tap_loss = tap.dropped() + tap.missed();
            pending_dropped_ms += tap_loss.saturating_sub(accounted_tap_loss) * 1000 / u64::from(rate);
            accounted_tap_loss = tap_loss;
            // 首批非数字静音 PCM：提前准备识别引擎（SenseVoice 常驻模型加载
            // 数秒与首窗攒窗并行，播放线程继续向有界 tap 写入；纯静音不触发；
            // 同一会话仅一次；预热失败静默，首窗 transcribe 按原路径报错）
            if !prewarmed && !wav::f32_is_digital_silence(&chunk) {
                prewarmed = true;
                transcriber.prewarm(&opts.language);
            }
            if resampler.as_ref().map(|r| r.src_rate()) != Some(rate) {
                // 采样率变化（换源/换设备）：重建重采样器。epoch 重置已把半窗
                // 旧率样本清掉，这里不会出现跨率混合窗口。
                resampler = Some(Resampler::new(rate));
            }
            if let Some(r) = resampler.as_mut() {
                r.process(&chunk, &mut window);
            }
        }
        // Inference can be slower than playback. Keeping every old window would
        // make captions drift indefinitely; recover with the newest complete window.
        let skipped = catch_up_window(&mut window, target_samples);
        emitted_samples += skipped as u64;
        pending_dropped_ms += skipped as u64 * 1000 / TARGET_RATE as u64;
        if window.len() < target_samples {
            std::thread::sleep(POLL);
            continue;
        }
        let pcm16: Vec<i16> = window.drain(..target_samples).map(wav::f32_to_pcm16).collect();
        let start_ms = (emitted_samples * 1000 / TARGET_RATE as u64) as i64;
        emitted_samples += target_samples as u64;
        let end_ms = (emitted_samples * 1000 / TARGET_RATE as u64) as i64;
        let audio_ms = opts.window_ms.min((end_ms - start_ms) as u64);
        let wav_bytes = wav::pcm16_wav(&pcm16);
        let started = Instant::now();
        let result = transcriber.transcribe(&wav_bytes, &opts.language, &cancel);
        let compute_ms = started.elapsed().as_millis() as u64;
        let dropped_ms = std::mem::take(&mut pending_dropped_ms);
        if cancel.load(Ordering::Relaxed) || tap.is_closed() {
            break;
        }
        if tap.epoch() != window_epoch {
            // 推理期间 seek/换轨：这窗 cue 属于旧 epoch 音频，迟到结果不下发
            window_index += 1;
            continue;
        }
        match result {
            Ok(mut cues) => {
                // Normalize generated ASR text only; publisher/imported transcripts stay unchanged.
                for cue in &mut cues {
                    cue.text = crate::podcast_subtitles::to_simplified(&cue.text);
                }
                progress.windows_done.fetch_add(1, Ordering::Relaxed);
                progress.last_compute_ms.store(compute_ms, Ordering::Relaxed);
                emit(LiveEvent::Window(LiveWindowEvent {
                    session_id,
                    window_index,
                    start_ms,
                    end_ms,
                    cues,
                    audio_ms,
                    compute_ms,
                    dropped_ms,
                }));
            }
            Err(message) if message == engine::CANCELLED => break,
            Err(message) => {
                progress.windows_failed.fetch_add(1, Ordering::Relaxed);
                emit(LiveEvent::Error(LiveErrorEvent { session_id, window_index, message }));
            }
        }
        window_index += 1;
    }
    transcriber.cleanup();
    emit(LiveEvent::Ended(LiveEndedEvent { session_id }));
}

fn catch_up_window(window: &mut Vec<f32>, target_samples: usize) -> usize {
    // One extra window tolerates short compute spikes. The 1s floor also keeps
    // very small test/custom windows from treating ordinary packet bursts as lag.
    let max_pending = target_samples + target_samples.max(TARGET_RATE as usize);
    if window.len() <= max_pending {
        return 0;
    }
    let skipped = window.len() - target_samples;
    window.drain(..skipped);
    skipped
}

#[cfg(test)]
mod tests {
    use super::*;

    struct FakeTranscriber {
        calls: Arc<Mutex<Vec<usize>>>,
    }

    impl WindowTranscriber for FakeTranscriber {
        fn transcribe(&self, wav: &[u8], _language: &str, _cancel: &AtomicBool) -> Result<Vec<LiveCue>, String> {
            self.calls.lock().unwrap().push(wav.len());
            Ok(vec![LiveCue { start_ms: 0, end_ms: 100, text: "這個節目的廣播很清楚".to_string() }])
        }
    }

    fn collect_emit(events: Arc<Mutex<Vec<LiveEvent>>>) -> EmitFn {
        Arc::new(move |event| events.lock().unwrap().push(event))
    }

    #[test]
    fn backlog_recovers_at_latest_audio_and_reports_skipped_duration() {
        let target = TARGET_RATE as usize * 6;
        let mut audio = vec![0.1; target * 3];
        audio.extend(vec![0.8; target]);
        let skipped = catch_up_window(&mut audio, target);
        assert_eq!(skipped, target * 3);
        assert_eq!(skipped * 1000 / TARGET_RATE as usize, 18_000);
        assert_eq!(audio.len(), target);
        assert!(audio.iter().all(|sample| *sample == 0.8));
        assert_eq!(catch_up_window(&mut audio, target), 0);
        let mut short_spike = vec![0.2; target * 2];
        assert_eq!(catch_up_window(&mut short_spike, target), 0);
    }

    #[test]
    fn slow_inference_discards_backlog_before_next_window() {
        struct SlowFirstWindow {
            entered: std::sync::mpsc::Sender<()>,
            release: Mutex<std::sync::mpsc::Receiver<()>>,
            calls: AtomicU64,
        }
        impl WindowTranscriber for SlowFirstWindow {
            fn transcribe(&self, wav: &[u8], _: &str, _: &AtomicBool) -> Result<Vec<LiveCue>, String> {
                if self.calls.fetch_add(1, Ordering::Relaxed) == 0 {
                    self.entered.send(()).unwrap();
                    self.release.lock().unwrap().recv_timeout(Duration::from_secs(10)).unwrap();
                }
                let (pcm, _) = wav[44..].as_chunks::<2>();
                let samples: Vec<i16> = pcm.iter().copied().map(i16::from_le_bytes).collect();
                let mean = samples.iter().map(|x| i64::from(*x)).sum::<i64>() / samples.len() as i64;
                Ok(vec![LiveCue { start_ms: 0, end_ms: 50, text: mean.to_string() }])
            }
        }
        let (entered_tx, entered_rx) = std::sync::mpsc::channel();
        let (release_tx, release_rx) = std::sync::mpsc::channel();
        let fx = AudioFx::new();
        let events = Arc::new(Mutex::new(Vec::new()));
        let session = Session::spawn(92, &fx,
            SessionOptions { language: "en".into(), window_ms: 50 },
            Arc::new(SlowFirstWindow { entered: entered_tx, release: Mutex::new(release_rx), calls: AtomicU64::new(0) }),
            collect_emit(Arc::clone(&events))).unwrap();
        session.tap.set_rate(16_000);
        push_until(&session.tap, 800, |_| 0.1);
        entered_rx.recv_timeout(Duration::from_secs(10)).unwrap();
        push_until(&session.tap, 39_200, |_| 0.1);
        push_until(&session.tap, 800, |_| 0.8);
        release_tx.send(()).unwrap();
        wait_for(&events, |all| windows_of(all).len() >= 2, Duration::from_secs(10));
        session.stop(&fx);
        let all = events.lock().unwrap();
        let windows = windows_of(&all);
        assert!(windows[1].dropped_ms >= 2_450);
        assert!(windows[1].start_ms >= 2_500);
        assert!(windows[1].cues[0].text.parse::<i64>().unwrap() > 25_000,
            "the next inference must use recent audio, not the old quiet backlog");
    }

    fn windows_of(events: &[LiveEvent]) -> Vec<&LiveWindowEvent> {
        events
            .iter()
            .filter_map(|e| if let LiveEvent::Window(w) = e { Some(w) } else { None })
            .collect()
    }

    /// 以 tap 的实际入队计数为准送样本：push 用 try_lock，碰锁竞争按设计
    /// 计 missed（渲染线程永不阻塞）。测试的微秒级突发推送在 CPU 超订阅
    /// 下会整批 missed，导致窗口攒不满 —— 这里重发直至足量入队，近似
    /// 生产「按音频块节奏持续推送」的送达语义。
    fn push_until(tap: &PcmTap, count: u64, sample: impl Fn(u32) -> f32) {
        let target = tap.pushed() + count;
        let mut i = 0u32;
        while tap.pushed() < target {
            tap.push(sample(i));
            i += 1;
        }
    }

    fn wait_for(events: &Arc<Mutex<Vec<LiveEvent>>>, cond: impl Fn(&[LiveEvent]) -> bool, timeout: Duration) {
        let deadline = Instant::now() + timeout;
        while Instant::now() < deadline {
            if cond(&events.lock().unwrap()) {
                return;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        panic!("等待事件超时");
    }

    #[test]
    fn session_streams_simplified_generated_windows_and_stops_clean() {
        let fx = Arc::new(AudioFx::new());
        let events = Arc::new(Mutex::new(Vec::new()));
        let calls = Arc::new(Mutex::new(Vec::new()));
        let transcriber = Arc::new(FakeTranscriber { calls: Arc::clone(&calls) });
        let session = Session::spawn(
            7,
            &fx,
            SessionOptions { language: "zh".to_string(), window_ms: 50 },
            transcriber,
            collect_emit(Arc::clone(&events)),
        )
        .unwrap();
        assert!(fx.pcm_tap_enabled(), "开会话即订阅 tap");
        assert_eq!(
            fx.pcm_taps().unwrap().iter().filter(|t| t.is_some()).count(),
            1
        );
        let tap = Arc::clone(&session.tap);
        tap.set_rate(16_000);

        // 50ms @16k = 800 样本/窗；1700 样本 = 2 个完整窗 + 余量
        push_until(&tap, 1700, |i| (i % 7) as f32 * 0.01);
        wait_for(&events, |all| windows_of(all).len() >= 2, Duration::from_secs(15));

        let status = session.stop(&fx);
        assert!(!fx.pcm_tap_enabled(), "停会话注销订阅");
        assert!(fx.pcm_taps().unwrap().iter().all(|t| t.is_none()));
        assert!(tap.is_closed());
        assert!(!status.active);
        assert_eq!(status.session_id, Some(7));
        assert_eq!(status.windows_done, 2, "应完成两窗");

        wait_for(&events, |all| all.iter().any(|e| matches!(e, LiveEvent::Ended(_))), Duration::from_secs(15));
        let all = events.lock().unwrap();
        let wins = windows_of(&all);
        assert_eq!(wins[0].window_index, 0);
        assert_eq!(wins[0].session_id, 7);
        assert_eq!(wins[0].audio_ms, 50, "窗音频时长 = 目标窗长");
        assert_eq!(wins[0].cues.len(), 1);
        assert_eq!(wins[0].cues[0].text, "这个节目的广播很清楚");
        assert_eq!(wins[1].start_ms, 50, "第二窗时间轴衔接第一窗");
        assert_eq!(calls.lock().unwrap().len(), 2);
        // 送进识别器的 WAV：44 头 + 800 样本 × 2 字节
        assert_eq!(calls.lock().unwrap()[0], 44 + 1600);
        assert_eq!(calls.lock().unwrap()[1], 44 + 1600);
    }

    #[test]
    fn transcriber_error_becomes_error_event_and_session_survives() {
        struct BrokenTranscriber;
        impl WindowTranscriber for BrokenTranscriber {
            fn transcribe(&self, _wav: &[u8], _language: &str, _cancel: &AtomicBool) -> Result<Vec<LiveCue>, String> {
                Err("引擎坏了".to_string())
            }
        }
        let fx = Arc::new(AudioFx::new());
        let events = Arc::new(Mutex::new(Vec::new()));
        let session = Session::spawn(
            9,
            &fx,
            SessionOptions { language: String::new(), window_ms: 50 },
            Arc::new(BrokenTranscriber),
            collect_emit(Arc::clone(&events)),
        )
        .unwrap();
        let tap = Arc::clone(&session.tap);
        tap.set_rate(16_000);
        push_until(&tap, 1700, |_| 0.1);
        wait_for(&events, |all| {
            all.iter().any(|e| matches!(e, LiveEvent::Error(_))) && windows_of(all).is_empty()
        }, Duration::from_secs(15));
        let all = events.lock().unwrap();
        assert!(windows_of(&all).is_empty(), "失败窗不应产出窗口事件");
        assert_eq!(all.iter().filter(|e| matches!(e, LiveEvent::Error(_))).count(), 2, "两窗都报错");
        assert_eq!(
            all.iter().filter_map(|e| if let LiveEvent::Error(err) = e { Some(err.message.as_str()) } else { None }).next(),
            Some("引擎坏了"),
        );
        session.stop(&fx);
    }

    /// prewarm 行为记录器：记 prewarm（带语言）/ transcribe 两次调用面。
    struct PrewarmRecorder {
        prewarms: Arc<Mutex<Vec<String>>>,
        calls: Arc<Mutex<Vec<usize>>>,
    }

    impl WindowTranscriber for PrewarmRecorder {
        fn prewarm(&self, language: &str) {
            self.prewarms.lock().unwrap().push(language.to_string());
        }

        fn transcribe(&self, wav: &[u8], _language: &str, _cancel: &AtomicBool) -> Result<Vec<LiveCue>, String> {
            self.calls.lock().unwrap().push(wav.len());
            Ok(vec![])
        }
    }

    /// RED：首批非数字静音 PCM 到达后、首窗攒满前，会话应已开始准备识别
    /// 引擎（SenseVoice 模型加载数秒与首窗攒窗并行，播放线程继续向有界
    /// tap 写入）。断言面：窗未收齐时 prewarm 已发生、transcribe 尚未发生。
    #[test]
    fn prewarm_starts_before_first_window_completes() {
        let fx = Arc::new(AudioFx::new());
        let prewarms = Arc::new(Mutex::new(Vec::new()));
        let calls = Arc::new(Mutex::new(Vec::new()));
        let session = Session::spawn(
            11,
            &fx,
            SessionOptions { language: "zh".to_string(), window_ms: 50 },
            Arc::new(PrewarmRecorder { prewarms: Arc::clone(&prewarms), calls: Arc::clone(&calls) }),
            Arc::new(|_event: LiveEvent| {}),
        )
        .unwrap();
        let tap = Arc::clone(&session.tap);
        tap.set_rate(16_000);
        // 100 样本 = 6.25ms，远不够 50ms 窗（800 样本）：首窗必未收齐。
        // 并行测试负载下工作线程调度可能延迟，用轮询等 prewarm 发生（时限宽裕），
        // 断言本身不依赖时序：只有 100 样本时窗永不满足、transcribe 必未发生。
        push_until(&tap, 100, |i| (i % 7) as f32 * 0.01);
        let deadline = Instant::now() + Duration::from_secs(10);
        while prewarms.lock().unwrap().is_empty() && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(20));
        }
        assert_eq!(
            prewarms.lock().unwrap().as_slice(),
            ["zh"],
            "首批有效 PCM 即应触发 prewarm"
        );
        assert!(calls.lock().unwrap().is_empty(), "首窗未攒满，不应已有 transcribe");
        session.stop(&fx);
    }

    /// 纯数字静音（全零）不触发 prewarm；静音窗仍按原路径 transcribe。
    #[test]
    fn pure_digital_silence_never_prewarms() {
        let fx = Arc::new(AudioFx::new());
        let prewarms = Arc::new(Mutex::new(Vec::new()));
        let calls = Arc::new(Mutex::new(Vec::new()));
        let events = Arc::new(Mutex::new(Vec::new()));
        let session = Session::spawn(
            12,
            &fx,
            SessionOptions { language: "zh".to_string(), window_ms: 50 },
            Arc::new(PrewarmRecorder { prewarms: Arc::clone(&prewarms), calls: Arc::clone(&calls) }),
            collect_emit(Arc::clone(&events)),
        )
        .unwrap();
        let tap = Arc::clone(&session.tap);
        tap.set_rate(16_000);
        push_until(&tap, 1700, |_| 0.0);
        wait_for(&events, |all| windows_of(all).len() >= 2, Duration::from_secs(15));
        assert_eq!(prewarms.lock().unwrap().len(), 0, "纯数字静音不应触发 prewarm");
        assert_eq!(calls.lock().unwrap().len(), 2, "静音窗仍按原路径 transcribe");
        session.stop(&fx);
    }

    /// 同一会话只 prewarm 一次：跨多窗/多批非静音 PCM 不重复触发。
    #[test]
    fn prewarm_runs_once_per_session() {
        let fx = Arc::new(AudioFx::new());
        let prewarms = Arc::new(Mutex::new(Vec::new()));
        let calls = Arc::new(Mutex::new(Vec::new()));
        let events = Arc::new(Mutex::new(Vec::new()));
        let session = Session::spawn(
            13,
            &fx,
            SessionOptions { language: "zh".to_string(), window_ms: 50 },
            Arc::new(PrewarmRecorder { prewarms: Arc::clone(&prewarms), calls: Arc::clone(&calls) }),
            collect_emit(Arc::clone(&events)),
        )
        .unwrap();
        let tap = Arc::clone(&session.tap);
        tap.set_rate(16_000);
        // 分多批送非静音样本：两窗 + 余量
        push_until(&tap, 1700, |i| (i % 7) as f32 * 0.01);
        wait_for(&events, |all| windows_of(all).len() >= 2, Duration::from_secs(15));
        assert_eq!(prewarms.lock().unwrap().len(), 1, "同一会话只应 prewarm 一次");
        assert_eq!(calls.lock().unwrap().len(), 2);
        session.stop(&fx);
    }

    /// RED（实机已证实模型幻觉，先落红测试）：纯数字静音（全零 PCM16）
    /// 必须不进识别引擎就返回空 cue。当前实现把静音窗原样送进
    /// whisper 引擎（这里用不存在的引擎路径，会得到 Err 而非 Ok(vec![])），
    /// 此测试红；加最低能量门控（|样本|≤1 的数字静音）后绿。
    #[test]
    fn digital_silence_window_returns_empty_cues_without_engine() {
        let runtime = engine::WhisperRuntime {
            engine: PathBuf::from("Z:/不存在的-whisper-cli.exe"),
            model: PathBuf::from("Z:/不存在的-model.bin"),
            cpu_only: true,
        };
        let dir = std::env::temp_dir().join(format!("live-silence-red-{}", std::process::id()));
        let transcriber = WhisperTranscriber::new(runtime, dir);
        // 6 秒纯零 PCM16（与生产默认窗长一致）
        let wav = wav::pcm16_wav(&vec![0i16; 16_000 * 6]);
        let cancel = AtomicBool::new(false);
        let cues = transcriber
            .transcribe(&wav, "zh", &cancel)
            .expect("纯数字静音必须直接返回空 cue，不得触碰识别引擎/模型");
        assert!(cues.is_empty(), "静音窗 cue 应为空，实际：{cues:?}");
    }
}
