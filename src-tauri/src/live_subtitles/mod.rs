//! 实时直播字幕（track D）：从活跃播放链非阻塞取 PCM，逐窗送本地 whisper 引擎。
//!
//! - 采样出口：crate::audio::pcm_tap（渲染线程 try_lock，永不阻塞）
//! - 会话：crate::audio::live_subtitles::session（显式开/停，无会话零采集）
//! - 引擎：crate::audio::live_subtitles::engine（native.podcastWhisper 同一资产）
//! - 命令：crate::audio::live_subtitles::commands（由根代理注册进 generate_handler）
//!
//! 模块声明方式：live_subtitles 的文件在 src-tauri/src/live_subtitles/**，经 audio/mod.rs
//! 的 #[path] 桥接声明，lib.rs/commands.rs 保持零改动。根代理接管注册时可改为在
//! lib.rs 声明顶层 mod live_subtitles; 并删除桥接属性，命令路径从
//! audio::live_subtitles::commands::* 变为 live_subtitles::commands::*。

pub mod commands;
pub(crate) mod engine;
pub mod ffi;
pub mod install;
pub(crate) mod session;
pub(crate) mod wav;

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

use crate::audio::AudioFx;
use session::{EmitFn, Session};

pub use engine::CONFIG_KEY;
pub use session::{
    LiveCue, LiveEndedEvent, LiveErrorEvent, LiveEvent, LiveSubtitleStatus, LiveWindowEvent,
    SessionOptions, WhisperTranscriber, WindowTranscriber,
};

/// 当前会话槽位：应用内同时最多一个实时字幕会话（新开顶替旧的）。
static CURRENT: OnceLock<Mutex<Option<Session>>> = OnceLock::new();
static NEXT_ID: AtomicU64 = AtomicU64::new(1);

fn slot() -> &'static Mutex<Option<Session>> {
    CURRENT.get_or_init(|| Mutex::new(None))
}

/// 开启新会话（顶替既有会话）。make_transcriber / make_emit 拿到分配的会话 id，
/// 生产命令据此建 per-session 临时目录与事件发射闭包。
pub fn start(
    fx: &AudioFx,
    opts: SessionOptions,
    make_transcriber: impl FnOnce(u64) -> Arc<dyn WindowTranscriber>,
    make_emit: impl FnOnce(u64) -> EmitFn,
) -> Result<LiveSubtitleStatus, String> {
    let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
    let mut guard = slot().lock().unwrap_or_else(|e| e.into_inner());
    if let Some(old) = guard.take() {
        old.stop(fx);
    }
    let session = Session::spawn(id, fx, opts, make_transcriber(id), make_emit(id))?;
    let status = session.status();
    *guard = Some(session);
    Ok(status)
}

/// 停止当前会话。给了 session_id 时必须匹配，否则视为“已结束”返回错误而不误停新会话。
pub fn stop(fx: &AudioFx, session_id: Option<u64>) -> Result<LiveSubtitleStatus, String> {
    let mut guard = slot().lock().unwrap_or_else(|e| e.into_inner());
    if let (Some(id), Some(current)) = (session_id, guard.as_ref()) {
        if current.id != id {
            return Err(format!("会话 {id} 已结束，当前会话是 {}", current.id));
        }
    }
    match guard.take() {
        Some(session) => Ok(session.stop(fx)),
        None => Ok(LiveSubtitleStatus::inactive()),
    }
}

/// 当前会话状态（未开会话 = inactive）。
pub fn status() -> LiveSubtitleStatus {
    let guard = slot().lock().unwrap_or_else(|e| e.into_inner());
    match guard.as_ref() {
        Some(session) => session.status(),
        None => LiveSubtitleStatus::inactive(),
    }
}

/// 广播等独立播放链使用的共享采样出口。
///
/// 这里返回当前会话的 tap，而不是为广播再创建一套字幕会话：实时字幕
/// 在应用内始终只有一个识别工作线程，广播切回音乐时仍可继续消费同一会话。
pub fn active_tap() -> Option<Arc<crate::audio::pcm_tap::PcmTap>> {
    let guard = slot().try_lock().ok()?;
    guard.as_ref().map(|session| Arc::clone(&session.tap))
}
