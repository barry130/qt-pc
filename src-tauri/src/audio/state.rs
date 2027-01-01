//! PlaybackState 全量快照（DESIGN §7.2）：语义变化才推送，高频进度走 position-changed。

use serde::{Deserialize, Serialize};

use crate::provider::types::SourceId;
use crate::provider::types::Track;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum PlaybackStatus {
    Stopped,
    Loading,
    Buffering,
    Playing,
    Paused,
    Error,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum PlayMode {
    ListLoop,
    OneLoop,
    Random,
}

/// 音质档位（serde 值对齐前端/移动端的 "128" / "320" / "flac"，
/// 以及音源包声明的任意档位）。
///
/// 这里**不再**有第二份 `Quality` 枚举（音源包全面开放）：档位清单由音源包
/// 声明，宿主只透传字符串，所以 `audio::state::Quality` 直接复用 provider
/// 的那一个类型，`From` / `into_provider` 两层转换随之删除。
pub use crate::provider::types::Quality;

/// 全量快照，字段与 DESIGN §7.2 一一对应。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlaybackStateSnapshot {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub restored_queue_revision: Option<u64>,
    /// Present only while the user has selected a DLNA renderer.
    pub cast: Option<crate::dlna::CastState>,
    pub track_id: Option<String>,
    pub source_id: Option<SourceId>,
    pub status: PlaybackStatus,
    pub position_ms: u64,
    pub duration_ms: u64,
    pub buffered_ms: u64,
    pub stream_cache_complete: Option<bool>,
    pub volume: f32,
    pub muted: bool,
    pub play_mode: PlayMode,
    pub quality: Quality,
    pub queue_index: Option<usize>,
    pub queue_len: usize,
    pub is_local: bool,
    pub url_fetched_at: Option<u64>,
    /// 当前实际播放地址（在线曲目才有；前端播放条调试面板展示用）
    pub play_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub preload_request_id: Option<u64>,
    pub error: Option<String>,
    /// 睡眠定时：Some(请求的毫秒数) = 定时已武装；展示倒计时读取 end_at_ms。
    /// None = 未定时。到期 / 取消 / 「播完当前歌停止」触发后回 None。
    pub sleep_timer_ms: Option<u64>,
    /// Absolute display deadline; the audio thread still expires on its monotonic clock.
    /// Stable across track changes, remounts and re-arming the same duration.
    pub sleep_timer_end_at_ms: Option<u64>,
    /// 睡眠定时模式：true = 播完当前曲目后停止（无倒计时语义）
    pub sleep_after_track: bool,
    /// 播放倍速（0.5 ~ 2.0，1.0 = 原速）。进度 / seek 的内容时间域已由引擎换算。
    pub speed: f32,
    /// 当前曲目（渲染播放条直接用，避免前端二次查询）
    pub track: Option<Track>,
    /// 当前音频输出设备名（设置页显示用）
    pub output_device: String,
    /// 实际播放码率（kbps）：按**真正挂载的那条流**的总字节数 ÷ 时长换算。
    ///
    /// None = 测不出来（本地文件 / 服务端没给长度 / 时长未知），前端此时不显示
    /// 码率 —— 显示 0 会被读成"码率极低"，那是假消息。
    pub bitrate_kbps: Option<u32>,
}

impl Default for PlaybackStateSnapshot {
    fn default() -> Self {
        Self {
            restored_queue_revision: None,
            cast: None,
            track_id: None,
            source_id: None,
            status: PlaybackStatus::Stopped,
            position_ms: 0,
            duration_ms: 0,
            buffered_ms: 0,
            stream_cache_complete: None,
            volume: 0.8,
            muted: false,
            play_mode: PlayMode::ListLoop,
            quality: Quality::default(),
            queue_index: None,
            queue_len: 0,
            is_local: false,
            url_fetched_at: None,
            play_url: None,
            preload_request_id: None,
            error: None,
            sleep_timer_ms: None,
            sleep_timer_end_at_ms: None,
            sleep_after_track: false,
            speed: 1.0,
            track: None,
            output_device: String::new(),
            bitrate_kbps: None,
        }
    }
}
