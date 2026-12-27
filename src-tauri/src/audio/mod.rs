//! 音频引擎（DESIGN §7.4）：专属音频线程 + mpsc 命令通道。
//!
//! `cpal::Stream`（rodio 的 `MixerDeviceSink`）不是 `Send`，不能放进 Tauri `State`。
//! 结构：Tauri 命令（任意线程）→ `mpsc::Sender<AudioCmd>` → 专属线程独占
//! `MixerDeviceSink` + `Player` 串行处理；状态放 `Arc<RwLock<PlaybackStateSnapshot>>`。

pub mod decoder;
pub mod engine;
pub mod fx;
pub mod pcm_tap;

/// live_subtitles（track D）：实时字幕会话后端。文件在 src-tauri/src/live_subtitles/**，
/// 经 #[path] 桥接由 audio 声明，lib.rs/commands.rs 保持零改动；根代理接管注册时
/// 可改为 lib.rs 顶层 mod live_subtitles; 并删除本属性（命令路径相应变为
/// live_subtitles::commands::*，否则保持 audio::live_subtitles::commands::*）。
#[path = "../live_subtitles/mod.rs"]
pub mod live_subtitles;

pub mod device_source;
pub mod listening;
mod pcm_buffer;
mod pitch;
pub mod pitch_setting;
pub mod play_intent;
pub mod playback_commit;
pub mod queue;
pub mod range_reader;
pub mod render_control;
pub mod replay_gain;
mod resampler;
mod source;
mod speed_setting;
pub mod state;
pub mod wasapi_exclusive;

#[cfg(test)]
mod playback_speed_tests;

pub use engine::{AudioCmd, AudioEngine, PlaySource};
pub use fx::{AudioFx, DspSource, EqParams, FadeParams, FxState, SpectrumTap, EQ_BAND_HZ};
pub use pcm_tap::{PcmTap, PCM_TAP_CAPACITY};
pub use queue::Queue;
pub use replay_gain::{ReplayGainMode, TrackGain};
pub use state::{PlayMode, PlaybackStateSnapshot, PlaybackStatus, Quality};
pub use wasapi_exclusive::OutputMode;
