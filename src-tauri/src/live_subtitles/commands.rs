//! 实时字幕的 Tauri 命令（根代理负责注册进 lib.rs 的 generate_handler!；
//! 本会话被要求不动 lib.rs/commands.rs）。事件契约：
//! - live-subtitles-window：LiveWindowEvent（camelCase，含 compute_ms/dropped_ms）
//! - live-subtitles-error：LiveErrorEvent（非致命，会话继续）
//! - live-subtitles-state：{sessionId, active}（开/停/结束）

use std::sync::Arc;

use tauri::{AppHandle, Emitter, State};

use crate::AppState;

use super::session::{EmitFn, LiveEvent, SessionOptions, WhisperTranscriber};
use super::LiveSubtitleStatus;

pub const EVENT_WINDOW: &str = "live-subtitles-window";
pub const EVENT_ERROR: &str = "live-subtitles-error";
pub const EVENT_STATE: &str = "live-subtitles-state";

/// 窗口目标时长钳制：2s 下限（SenseVoice 短窗可用），60s 封实时延迟上限；
/// 默认 6s 对齐 root bridge（liveStart 传 6000），延迟感受与识别质量的折中。
const WINDOW_MS_DEFAULT: u64 = 6_000;
const WINDOW_MS_MIN: u64 = 2_000;
const WINDOW_MS_MAX: u64 = 60_000;

#[derive(Debug, PartialEq, Eq)]
enum SelectedEngine<T> {
    SenseVoice,
    Whisper(T),
}

fn select_engine<T>(
    preference: &str,
    sensevoice_downloading: bool,
    model: &super::install::LiveModel,
    whisper: impl FnOnce() -> Result<T, String>,
) -> Result<SelectedEngine<T>, String> {
    let sensevoice_ready = !sensevoice_downloading && model.installed && model.engine_ready;
    if preference == "sensevoice" && !sensevoice_ready {
        return Err("所选 SenseVoice 引擎尚未就绪，请先完成模型安装".into());
    }
    // Unknown persisted preferences follow the frontend parser's auto default.
    if preference != "whisper" && sensevoice_ready {
        return Ok(SelectedEngine::SenseVoice);
    }
    whisper()
        .map(SelectedEngine::Whisper)
        .map_err(|error| format!("所选 Whisper 引擎或推荐 base 模型尚未就绪：{error}"))
}
fn make_emit(app: AppHandle) -> EmitFn {
    Arc::new(move |event| match event {
        LiveEvent::Window(window) => {
            let _ = app.emit(EVENT_WINDOW, window);
        }
        LiveEvent::Error(error) => {
            let _ = app.emit(EVENT_ERROR, error);
        }
        LiveEvent::Ended(ended) => {
            let _ = app.emit(
                EVENT_STATE,
                serde_json::json!({ "sessionId": ended.session_id, "active": false }),
            );
        }
    })
}

/// 开启实时字幕会话：读播客设置的本地引擎（同一份资产），装 PCM 采样出口，
/// 启动工作线程。同一时间只允许一个会话，重复调用顶替旧会话。
#[tauri::command(rename = "live_subtitles_start")]
pub fn cmd_live_subtitles_start(
    app: AppHandle,
    state: State<'_, AppState>,
    language: Option<String>,
    window_ms: Option<u64>,
) -> Result<LiveSubtitleStatus, String> {
    let work_root = crate::app_paths::cache_root(&app).join("live-subtitles");
    let opts = SessionOptions {
        language: language.unwrap_or_default(),
        window_ms: window_ms
            .unwrap_or(WINDOW_MS_DEFAULT)
            .clamp(WINDOW_MS_MIN, WINDOW_MS_MAX),
    };
    let engine_preference = state
        .db
        .as_ref()
        .map(|db| {
            db.with(|conn| {
                crate::db::store::get_setting(
                    conn,
                    crate::settings_keys::SETTING_LIVE_SUBTITLE_ENGINE,
                )
            })
        })
        .transpose()?
        .flatten()
        .unwrap_or_else(|| "auto".to_owned());
    // Keep the shared directory locked from path resolution through session registration.
    let app_for_emit = app.clone();
    let status = super::install::with_install_state(|downloading| {
        let root = crate::subtitle_models::root(&app, state.db.as_deref())?;
        let model_status = super::install::status_with_db(&root, state.db.as_deref())?;
        let selected = select_engine(&engine_preference, downloading, &model_status, || {
            let db = state.db.as_ref().ok_or("数据库不可用，实时字幕暂不可用")?;
            super::engine::runtime(db)
        })?;
        let make_transcriber: Box<dyn FnOnce(u64) -> Arc<dyn super::session::WindowTranscriber>> =
            match selected {
                SelectedEngine::SenseVoice => {
                    let (model, tokens) = super::ffi::sense_voice_paths(&root);
                    let engine_path = std::path::PathBuf::from(model_status.engine_path);
                    Box::new(move |_id| {
                        Arc::new(super::ffi::SenseVoiceTranscriber::with_engine_path(
                            engine_path,
                            model,
                            tokens,
                        ))
                    })
                }
                SelectedEngine::Whisper(runtime) => Box::new(move |id| {
                    Arc::new(WhisperTranscriber::new(
                        runtime,
                        work_root.join(format!("session-{id}")),
                    ))
                }),
            };
        super::start(state.engine.fx(), opts, make_transcriber, move |_id| {
            make_emit(app_for_emit)
        })
    })?;
    let _ = app.emit(EVENT_STATE, &status);
    Ok(status)
}

#[cfg(test)]
mod tests {
    use super::{select_engine, SelectedEngine};

    fn model(installed: bool) -> super::super::install::LiveModel {
        super::super::install::LiveModel {
            installed,
            downloading: false,
            progress_bytes: 0,
            total_bytes: None,
            model_path: String::new(),
            tokens_path: String::new(),
            engine_path: String::new(),
            engine_ready: true,
            error: None,
        }
    }
    #[test]
    fn installed_model_with_unready_engine_cannot_start_sensevoice() {
        let mut unavailable = model(true);
        unavailable.engine_ready = false;
        assert!(select_engine("sensevoice", false, &unavailable, || Ok("whisper")).is_err());
        assert_eq!(
            select_engine("auto", false, &unavailable, || Ok("whisper")),
            Ok(SelectedEngine::Whisper("whisper"))
        );
        assert!(select_engine::<()>("auto", false, &unavailable, || Err(
            "Whisper unavailable".into()
        ))
        .is_err());
    }

    #[test]
    fn auto_prefers_ready_sensevoice_then_uses_ready_whisper() {
        let selected = select_engine("auto", false, &model(true), || {
            Err("Whisper unavailable".into())
        });
        assert_eq!(selected.unwrap(), SelectedEngine::<()>::SenseVoice);

        assert_eq!(
            select_engine("auto", false, &model(false), || Ok("whisper")),
            Ok(SelectedEngine::Whisper("whisper")),
        );
        assert_eq!(
            select_engine("auto", true, &model(true), || Ok("whisper")),
            Ok(SelectedEngine::Whisper("whisper")),
        );
        assert!(
            select_engine::<()>("auto", false, &model(false), || Err("model missing".into()))
                .is_err()
        );
    }

    #[test]
    fn explicit_engines_never_fall_back_and_invalid_preference_means_auto() {
        assert_eq!(
            select_engine("sensevoice", false, &model(true), || Err("unused".into())),
            Ok(SelectedEngine::<()>::SenseVoice),
        );
        assert!(select_engine("sensevoice", false, &model(false), || Ok("whisper")).is_err());
        assert!(select_engine("sensevoice", true, &model(true), || Ok("whisper")).is_err());
        assert_eq!(
            select_engine("whisper", false, &model(true), || Ok("whisper")),
            Ok(SelectedEngine::Whisper("whisper")),
        );
        assert!(select_engine::<()>("whisper", false, &model(true), || Err(
            "model missing".into()
        ))
        .is_err());
        assert_eq!(
            select_engine("legacy-value", false, &model(true), || Ok(())),
            Ok(SelectedEngine::<()>::SenseVoice),
        );
        assert_eq!(
            select_engine("legacy-value", false, &model(false), || Ok("whisper")),
            Ok(SelectedEngine::Whisper("whisper")),
        );
    }
}

/// 停止会话（幂等：没有会话也返回 inactive）。session_id 校验防误停新会话。
#[tauri::command(rename = "live_subtitles_stop")]
pub fn cmd_live_subtitles_stop(
    app: AppHandle,
    state: State<'_, AppState>,
    session_id: Option<u64>,
) -> Result<LiveSubtitleStatus, String> {
    let status = super::stop(state.engine.fx(), session_id)?;
    let _ = app.emit(EVENT_STATE, &status);
    Ok(status)
}

/// 当前会话状态（前端轮询/恢复 UI 用）。
#[tauri::command(rename = "live_subtitles_status")]
pub fn cmd_live_subtitles_status() -> LiveSubtitleStatus {
    super::status()
}
