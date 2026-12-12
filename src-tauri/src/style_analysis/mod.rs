//! 本地曲风与节拍识别原生底座（内嵌标签 → Discogs-EffNet 400 类 → 旧 CED-Tiny 回退 → DSP）
//! 与推荐上报持久化队列命令入口。

pub mod acoustic;
pub mod discogs;
pub mod ffi;
pub mod model;
pub mod offline;
pub mod session;
pub mod tags;
mod ort_ffi;

use std::path::{Path, PathBuf};
use tauri::{AppHandle, Emitter, Manager, State};

use crate::db::store::{
    ack_recommend_queue, cache_recommend_track_feature, clear_all_track_styles,
    enqueue_recommend_item, get_setting, get_track_style, list_all_track_styles,
    list_recommend_queue, upsert_track_style, RecommendQueueItem, TrackStyleRow,
};
use crate::db::Database;
use crate::provider::Track;
use crate::AppState;

use self::model::StyleModelStatus;
use self::tags::EmbeddedStyleTag;

fn resolve_roots(app: &AppHandle, state: &AppState) -> (PathBuf, Option<PathBuf>) {
    let data_root = crate::app_paths::data_root(app);
    let live_root = crate::subtitle_models::root(app, state.db.as_deref()).ok();
    (data_root, live_root)
}

fn is_style_analysis_enabled(db: Option<&Database>) -> bool {
    let Some(database) = db else {
        return true;
    };
    database
        .with(|conn| get_setting(conn, crate::settings_keys::SETTING_STYLE_ANALYSIS_ENABLED))
        .ok()
        .flatten()
        .map(|raw| raw.trim() != "false")
        .unwrap_or(true)
}

async fn verify_and_load_model(
    app: &AppHandle,
    data_root: PathBuf,
    live_root: Option<PathBuf>,
    db: Option<std::sync::Arc<Database>>,
) -> StyleModelStatus {
    if model::is_downloading() {
        return model::current_status(&data_root, live_root.as_deref(), db.as_deref());
    }
    let check_data_root = data_root.clone();
    let check_live_root = live_root.clone();
    let check_db = db.clone();
    let load_result = tokio::task::spawn_blocking(move || {
        session::ensure_model_loaded(
            &check_data_root,
            check_live_root.as_deref(),
            check_db.as_deref(),
        )
    })
    .await
    .unwrap_or_else(|_| Err("曲风识别模型校验任务异常".to_owned()));

    let mut status = model::current_status(&data_root, live_root.as_deref(), db.as_deref());
    if let Err(message) = load_result {
        status.model_loaded = false;
        status.error = Some(message);
    } else {
        status.error = None;
    }
    let _ = app.emit(model::EVENT_PROGRESS, &status);
    status
}

pub fn spawn_startup_model_check(app: &AppHandle) {
    let app_handle = app.clone();
    let state = app.state::<AppState>();
    let (data_root, live_root) = resolve_roots(app, &state);
    let db = state.db.clone();
    tauri::async_runtime::spawn(async move {
        let enabled_db = db.clone();
        let enabled = tokio::task::spawn_blocking(move || {
            is_style_analysis_enabled(enabled_db.as_deref())
        })
        .await
        .unwrap_or(true);
        if !enabled {
            log::info!("[style_analysis] 曲风识别已关闭，跳过启动模型校验与加载");
            return;
        }
        let check_data_root = data_root.clone();
        let check_live_root = live_root.clone();
        let check_db = db.clone();
        let missing_or_invalid = tokio::task::spawn_blocking(move || {
            model::needs_install(
                &check_data_root,
                check_live_root.as_deref(),
                check_db.as_deref(),
            )
        })
        .await
        .unwrap_or(true);
        if missing_or_invalid {
            log::info!("[style_analysis] 启动校验未检测到完整曲风模型，开始后台静默安装");
            if let Err(err) =
                model::install_model(&app_handle, data_root.clone(), live_root.clone(), db.clone())
                    .await
            {
                log::warn!("[style_analysis] 启动静默安装曲风模型失败：{err}");
                return;
            }
            log::info!("[style_analysis] 启动静默安装曲风模型完成");
        }
        let verified = verify_and_load_model(&app_handle, data_root, live_root, db).await;
        if verified.model_loaded {
            log::info!("[style_analysis] 启动校验通过，曲风识别模型已安装并加载完毕");
        } else {
            log::warn!(
                "[style_analysis] 启动模型加载校验未通过：{}",
                verified.error.as_deref().unwrap_or("未知错误")
            );
        }
    });
}

#[tauri::command]
pub fn style_analysis_start(
    app: AppHandle,
    state: State<'_, AppState>,
    track_key: String,
    offset_ms: Option<u64>,
) -> Result<u64, String> {
    let key = track_key.trim().to_owned();
    if key.is_empty() {
        return Err("trackKey 不能为空".into());
    }
    let (data_root, live_root) = resolve_roots(&app, &state);
    let fx = state.engine.fx().clone();
    session::start_session(
        app,
        fx,
        data_root,
        live_root,
        state.db.clone(),
        key,
        offset_ms.unwrap_or(0),
    )
}

#[tauri::command]
pub fn style_analysis_stop() {
    session::stop_session();
}

#[tauri::command]
pub fn style_analysis_stop_manual() {
    session::stop_manual_session();
}

fn build_track_style_key(track: &Track) -> Result<String, String> {
    let track_id = track.id.trim();
    if track_id.is_empty() {
        return Err("曲目 ID 不能为空".into());
    }
    Ok(format!("{}:{}", track.platform.as_str(), track_id))
}

#[tauri::command]
pub async fn style_analysis_start_cached(
    app: AppHandle,
    state: State<'_, AppState>,
    track: Track,
) -> Result<u64, String> {
    let track_key = build_track_style_key(&track)?;
    let local_path = crate::commands::resolve_track_local_file(&state, &track)
        .await
        .map(|hit| PathBuf::from(hit.path));
    let (data_root, live_root) = resolve_roots(&app, &state);
    session::start_cached_session(
        app,
        state.engine.clone(),
        data_root,
        live_root,
        state.db.clone(),
        track_key,
        local_path,
        track.start_ms,
        track.end_ms,
    )
}

#[tauri::command]
pub async fn style_analysis_analyze_offline(
    app: AppHandle,
    state: State<'_, AppState>,
    track: Track,
    url: Option<String>,
    referer: Option<String>,
) -> Result<u64, String> {
    let track_key = build_track_style_key(&track)?;
    let local_path = crate::commands::resolve_track_local_file(&state, &track)
        .await
        .map(|hit| PathBuf::from(hit.path));
    let audio_cache_dir = state
        .cache_root
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .join("audio");
    let (data_root, live_root) = resolve_roots(&app, &state);
    session::start_offline_manual_session(
        app,
        state.engine.clone(),
        data_root,
        live_root,
        state.db.clone(),
        audio_cache_dir,
        track_key,
        local_path,
        track.start_ms,
        track.end_ms,
        url,
        referer,
    )
}
#[tauri::command]
pub fn style_read_embedded_tag(path: String) -> EmbeddedStyleTag {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return EmbeddedStyleTag::default();
    }
    tags::read_embedded_style_tag(Path::new(trimmed))
}

#[tauri::command]
pub fn style_model_status(app: AppHandle, state: State<'_, AppState>) -> StyleModelStatus {
    let (data_root, live_root) = resolve_roots(&app, &state);
    model::current_status(&data_root, live_root.as_deref(), state.db.as_deref())
}

#[tauri::command]
pub async fn style_model_install(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<StyleModelStatus, String> {
    let (data_root, live_root) = resolve_roots(&app, &state);
    let installed = model::install_model(&app, data_root.clone(), live_root.clone(), state.db.clone()).await?;
    if installed.downloading {
        return Ok(installed);
    }
    Ok(verify_and_load_model(&app, data_root, live_root, state.db.clone()).await)
}

#[tauri::command]
pub async fn style_model_verify(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<StyleModelStatus, String> {
    let (data_root, live_root) = resolve_roots(&app, &state);
    Ok(verify_and_load_model(&app, data_root, live_root, state.db.clone()).await)
}

#[tauri::command]
pub fn style_model_unload() {
    if !session::is_active() {
        session::unload_cached_tagger();
    }
}

#[tauri::command]
pub fn style_model_cancel() {
    model::cancel_download();
}

#[tauri::command]
pub fn style_model_delete(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<StyleModelStatus, String> {
    if session::is_active() {
        return Err("正在进行曲风识别，请稍后再删除模型".into());
    }
    session::unload_cached_tagger();
    let (data_root, live_root) = resolve_roots(&app, &state);
    model::delete_model(&data_root, live_root.as_deref(), state.db.as_deref(), false)
}

#[tauri::command]
pub fn style_get(
    state: State<'_, AppState>,
    track_key: String,
) -> Result<Option<TrackStyleRow>, String> {
    let Some(db) = state.db.as_ref() else {
        return Ok(None);
    };
    db.with(|conn| get_track_style(conn, track_key.trim()))
}

#[tauri::command]
pub fn style_get_all(state: State<'_, AppState>) -> Result<Vec<TrackStyleRow>, String> {
    let Some(db) = state.db.as_ref() else {
        return Ok(Vec::new());
    };
    db.with(list_all_track_styles)
}

#[tauri::command]
pub fn style_save(state: State<'_, AppState>, record: TrackStyleRow) -> Result<(), String> {
    let Some(db) = state.db.as_ref() else {
        return Ok(());
    };
    if record.track_key.trim().is_empty() || record.style.trim().is_empty() {
        return Err("曲风记录缺少必需字段".into());
    }
    db.with(|conn| upsert_track_style(conn, &record))
}

#[tauri::command]
pub fn style_clear_all(state: State<'_, AppState>) -> Result<usize, String> {
    let Some(db) = state.db.as_ref() else {
        return Ok(0);
    };
    db.with(clear_all_track_styles)
}

#[tauri::command]
pub fn recommend_queue_list(
    state: State<'_, AppState>,
    account_id: String,
    limit: Option<u32>,
) -> Result<Vec<RecommendQueueItem>, String> {
    let Some(db) = state.db.as_ref() else {
        return Ok(Vec::new());
    };
    db.with(|conn| list_recommend_queue(conn, account_id.trim(), limit.unwrap_or(50)))
}

#[tauri::command]
pub fn recommend_queue_ack(
    state: State<'_, AppState>,
    item_ids: Vec<String>,
) -> Result<usize, String> {
    let Some(db) = state.db.as_ref() else {
        return Ok(0);
    };
    db.with(|conn| ack_recommend_queue(conn, &item_ids))
}

#[tauri::command]
pub fn recommend_queue_enqueue_feature(
    state: State<'_, AppState>,
    report_id: String,
    account_id: String,
    platform: String,
    track_id: String,
    payload_json: String,
) -> Result<(), String> {
    let Some(db) = state.db.as_ref() else {
        return Ok(());
    };
    let plat = platform.trim();
    if !crate::audio::listening::is_server_recommend_platform(plat) {
        return Ok(());
    }
    let rid = report_id.trim();
    if rid.is_empty() || track_id.trim().is_empty() {
        return Err("特征报告缺少 reportId 或 trackId".into());
    }
    db.with(|conn| {
        enqueue_recommend_item(
            conn,
            rid,
            "feature",
            account_id.trim(),
            plat,
            track_id.trim(),
            &payload_json,
        )
    })
}

#[tauri::command]
pub fn recommend_cache_track_feature(
    state: State<'_, AppState>,
    report_id: String,
    platform: String,
    track_id: String,
    payload_json: String,
) -> Result<(), String> {
    let Some(db) = state.db.as_ref() else {
        return Ok(());
    };
    let plat = platform.trim();
    if !crate::audio::listening::is_server_recommend_platform(plat) {
        return Ok(());
    }
    let rid = report_id.trim();
    let tid = track_id.trim();
    if rid.is_empty() || tid.is_empty() {
        return Err("特征报告缺少 reportId 或 trackId".into());
    }
    db.with(|conn| cache_recommend_track_feature(conn, rid, plat, tid, &payload_json))
}

#[tauri::command]
pub fn recommend_set_play_context(
    play_source: String,
    recommendation_id: Option<String>,
    account_id: String,
) {
    crate::audio::listening::set_recommend_play_context(play_source, recommendation_id, account_id);
}
