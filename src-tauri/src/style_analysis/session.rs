//! 一次性播放曲风采样会话（复用 `AudioFx::subscribe_pcm_tap()`，采集满 6.4s 16kHz PCM 即刻注销）。
//!
//! 关键工程约束：
//! - 音频渲染线程零额外开销：无采样会话时 `pcm_taps` 槽位为空；采集满 102,400 样本或超时/取消/切歌即通过 RAII Guard 立刻 `unsubscribe_pcm_tap`。
//! - 严格防串歌：记录首个有效音频块到达时的 `epoch`，一旦 `epoch` 变动立即中止本轮会话，绝不把上一首歌的音频混入下一首。
//! - 静音保护：跳过块 RMS < 0.0035 的前置静音段，超时（24 秒）仍未凑满则返回 `"silent-audio"`。
//! - 模型懒加载与句柄可释放：Discogs-EffNet Session 常驻缓存，删除模型前统一释放句柄。

use serde::Serialize;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};

use crate::audio::pcm_tap::PcmTap;
use crate::audio::range_reader::RangeShared;
use crate::audio::state::PlaybackStatus;
use crate::audio::{AudioEngine, AudioFx};
use crate::db::Database;

use super::acoustic::{block_rms, TARGET_SAMPLES, TARGET_SAMPLE_RATE};
use super::discogs::{resample_to_16k_sinc, DiscogsModel};
use super::ffi::AudioTagLabel;
use super::model::{
    model_files_verified, model_path, resolve_onnx_runtime_library, STYLE_MODEL_ID,
    STYLE_MODEL_REVISION,
};
use super::offline;

pub const EVENT_RESULT: &str = "style-analysis-result";
pub const EVENT_ERROR: &str = "style-analysis-error";

pub const MODE_PLAYBACK_TAP: &str = "playback-tap";
pub const MODE_PLAYBACK_CACHE: &str = "playback-cache";
pub const MODE_OFFLINE_MANUAL: &str = "offline-manual";

const SILENCE_RMS_THRESHOLD: f64 = 0.0035;
const CAPTURE_TIMEOUT: Duration = Duration::from_secs(24);
const POLL_INTERVAL: Duration = Duration::from_millis(60);

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StyleAnalysisResultPayload {
    pub session_id: u64,
    pub track_key: String,
    pub offset_ms: u64,
    pub engine: String,
    pub window_rms: f64,
    pub model_id: Option<String>,
    pub model_version: Option<String>,
    pub model_attempted_version: Option<String>,
    pub model_attempt_status: String,
    pub full_track: bool,
    pub mode: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub labels: Option<Vec<AudioTagLabel>>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StyleAnalysisErrorPayload {
    pub session_id: u64,
    pub track_key: String,
    pub reason: String,
    pub mode: String,
}

struct ActiveSession {
    id: u64,
    cancel: Arc<AtomicBool>,
}

static NEXT_SESSION_ID: AtomicU64 = AtomicU64::new(1);
static PLAYBACK_SESSION: OnceLock<Mutex<Option<ActiveSession>>> = OnceLock::new();
static MANUAL_SESSION: OnceLock<Mutex<Option<ActiveSession>>> = OnceLock::new();

fn playback_session_slot() -> &'static Mutex<Option<ActiveSession>> {
    PLAYBACK_SESSION.get_or_init(|| Mutex::new(None))
}

fn manual_session_slot() -> &'static Mutex<Option<ActiveSession>> {
    MANUAL_SESSION.get_or_init(|| Mutex::new(None))
}

struct CachedDiscogsModel {
    lib_path: PathBuf,
    model_path: PathBuf,
    engine: DiscogsModel,
}

static DISCOGS_CACHE: OnceLock<Mutex<Option<CachedDiscogsModel>>> = OnceLock::new();

fn discogs_slot() -> &'static Mutex<Option<CachedDiscogsModel>> {
    DISCOGS_CACHE.get_or_init(|| Mutex::new(None))
}

/// 释放缓存的 ONNX 实例（删除模型或运行库前调用，确保 Windows 下无文件占用）。
pub fn unload_cached_tagger() {
    *discogs_slot().lock().unwrap_or_else(|p| p.into_inner()) = None;
}

pub fn is_model_loaded(target_model_path: &Path) -> bool {
    discogs_slot()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .as_ref()
        .is_some_and(|cached| cached.model_path == target_model_path)
}

pub fn ensure_model_loaded(
    data_root: &Path,
    live_root: Option<&Path>,
    db: Option<&Database>,
) -> Result<(), String> {
    if !model_files_verified(data_root) {
        return Err("曲风识别模型未安装或文件校验失败".to_owned());
    }
    let Some(lib_path) = resolve_onnx_runtime_library(data_root, live_root, db) else {
        return Err("曲风识别运行库未就绪或校验失败".to_owned());
    };
    let effnet_model_path = model_path(data_root);
    let mut guard = discogs_slot()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let need_reload = match guard.as_ref() {
        Some(cached) => cached.lib_path != lib_path || cached.model_path != effnet_model_path,
        None => true,
    };
    if need_reload {
        *guard = None;
        let engine = DiscogsModel::load(&lib_path, &effnet_model_path)?;
        *guard = Some(CachedDiscogsModel {
            lib_path,
            model_path: effnet_model_path,
            engine,
        });
    }
    Ok(())
}

fn infer_with_cached_discogs(
    lib_path: &Path,
    model_path: &Path,
    pcm_16k: &[f32],
) -> Result<Vec<AudioTagLabel>, String> {
    let mut guard = discogs_slot().lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let need_reload = match guard.as_ref() {
        Some(cached) => cached.lib_path != lib_path || cached.model_path != model_path,
        None => true,
    };
    if need_reload {
        *guard = None;
        let engine = DiscogsModel::load(lib_path, model_path)?;
        *guard = Some(CachedDiscogsModel {
            lib_path: lib_path.to_path_buf(),
            model_path: model_path.to_path_buf(),
            engine,
        });
    }
    guard
        .as_ref()
        .ok_or_else(|| "Discogs-EffNet 引擎未初始化".to_owned())?
        .engine
        .infer(pcm_16k)
}

fn infer_full_track_with_cached_discogs(
    lib_path: &Path,
    model_path: &Path,
    pcm_16k: &[f32],
    cancel: &AtomicBool,
) -> Result<(Vec<AudioTagLabel>, f64), String> {
    let mut guard = discogs_slot()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let need_reload = match guard.as_ref() {
        Some(cached) => cached.lib_path != lib_path || cached.model_path != model_path,
        None => true,
    };
    if need_reload {
        *guard = None;
        let engine = DiscogsModel::load(lib_path, model_path)?;
        *guard = Some(CachedDiscogsModel {
            lib_path: lib_path.to_path_buf(),
            model_path: model_path.to_path_buf(),
            engine,
        });
    }
    guard
        .as_ref()
        .ok_or_else(|| "Discogs-EffNet 引擎未初始化".to_owned())?
        .engine
        .infer_full_track(pcm_16k, cancel)
}

struct TapGuard {
    fx: Arc<AudioFx>,
    tap: Arc<PcmTap>,
}

impl Drop for TapGuard {
    fn drop(&mut self) {
        self.fx.unsubscribe_pcm_tap(&self.tap);
    }
}

pub fn is_active() -> bool {
    let playback_active = playback_session_slot()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .is_some();
    if playback_active {
        return true;
    }
    manual_session_slot()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .is_some()
}

pub fn stop_session() {
    let mut guard = playback_session_slot()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if let Some(old) = guard.take() {
        log::debug!("[style-analysis] stop requested session={}", old.id);
        old.cancel.store(true, Ordering::SeqCst);
    }
}

pub fn stop_manual_session() {
    let mut guard = manual_session_slot()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if let Some(old) = guard.take() {
        log::debug!("[style-analysis] manual stop requested session={}", old.id);
        old.cancel.store(true, Ordering::SeqCst);
    }
}

fn register_session(
    slot: &Mutex<Option<ActiveSession>>,
    session_id: u64,
    cancel: Arc<AtomicBool>,
) {
    let mut guard = slot.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    if let Some(old) = guard.take() {
        old.cancel.store(true, Ordering::SeqCst);
    }
    *guard = Some(ActiveSession {
        id: session_id,
        cancel,
    });
}

fn finish_session_slot(slot: &Mutex<Option<ActiveSession>>, session_id: u64) {
    let mut guard = slot.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    if guard.as_ref().is_some_and(|active| active.id == session_id) {
        *guard = None;
    }
}

/// 启动一次性曲风采样会话（新会话自动取消旧会话）。返回本次会话 ID。
pub fn start_session(
    app: AppHandle,
    fx: Arc<AudioFx>,
    data_root: PathBuf,
    live_root: Option<PathBuf>,
    db: Option<Arc<Database>>,
    track_key: String,
    offset_ms: u64,
) -> Result<u64, String> {
    let tap = fx.subscribe_pcm_tap()?;
    let id = NEXT_SESSION_ID.fetch_add(1, Ordering::Relaxed);
    log::debug!(
        "[style-analysis] capture start session={id} key={track_key} offset_ms={offset_ms}"
    );
    let cancel = Arc::new(AtomicBool::new(false));
    register_session(playback_session_slot(), id, Arc::clone(&cancel));

    let worker_cancel = Arc::clone(&cancel);
    let tap_guard = TapGuard { fx, tap };
    let spawn_res = std::thread::Builder::new()
        .name(format!("style-analysis-{id}"))
        .spawn(move || {
            run_capture_worker(
                id,
                app,
                tap_guard,
                worker_cancel,
                data_root,
                live_root,
                db,
                track_key,
                offset_ms,
            );
            finish_session_slot(playback_session_slot(), id);
        });

    if let Err(err) = spawn_res {
        finish_session_slot(playback_session_slot(), id);
        return Err(format!("曲风识别采样线程启动失败：{err}"));
    }

    Ok(id)
}

#[allow(clippy::too_many_arguments)]
pub fn start_cached_session(
    app: AppHandle,
    engine: AudioEngine,
    data_root: PathBuf,
    live_root: Option<PathBuf>,
    db: Option<Arc<Database>>,
    track_key: String,
    local_path: Option<PathBuf>,
    start_ms: Option<u64>,
    end_ms: Option<u64>,
) -> Result<u64, String> {
    let source = analysis_source(&engine, &track_key, local_path, None)?;
    let session_id = NEXT_SESSION_ID.fetch_add(1, Ordering::Relaxed);
    log::debug!("[style-analysis] cached start session={session_id} key={track_key}");
    let cancel = Arc::new(AtomicBool::new(false));
    register_session(playback_session_slot(), session_id, Arc::clone(&cancel));

    let worker_cancel = Arc::clone(&cancel);
    let spawn_res = std::thread::Builder::new()
        .name(format!("style-cache-{session_id}"))
        .spawn(move || {
            run_full_track_worker(
                session_id,
                MODE_PLAYBACK_CACHE,
                app,
                worker_cancel,
                data_root,
                live_root,
                db,
                track_key,
                source,
                start_ms,
                end_ms,
            );
            finish_session_slot(playback_session_slot(), session_id);
        });

    if let Err(err) = spawn_res {
        finish_session_slot(playback_session_slot(), session_id);
        return Err(format!("整首缓存曲风识别线程启动失败：{err}"));
    }

    Ok(session_id)
}

#[allow(clippy::too_many_arguments)]
pub fn start_offline_manual_session(
    app: AppHandle,
    engine: AudioEngine,
    data_root: PathBuf,
    live_root: Option<PathBuf>,
    db: Option<Arc<Database>>,
    audio_cache_dir: PathBuf,
    track_key: String,
    local_path: Option<PathBuf>,
    start_ms: Option<u64>,
    end_ms: Option<u64>,
    url: Option<String>,
    referer: Option<String>,
) -> Result<u64, String> {
    let download = url.filter(|address| !address.trim().is_empty()).map(|url| {
        AnalysisSource::Download { url, referer, cache_dir: audio_cache_dir }
    });
    let source = analysis_source(&engine, &track_key, local_path, download)?;
    let session_id = NEXT_SESSION_ID.fetch_add(1, Ordering::Relaxed);
    log::debug!("[style-analysis] offline manual start session={session_id} key={track_key}");
    let cancel = Arc::new(AtomicBool::new(false));
    register_session(manual_session_slot(), session_id, Arc::clone(&cancel));

    let worker_cancel = Arc::clone(&cancel);
    let spawn_res = std::thread::Builder::new()
        .name(format!("style-offline-{session_id}"))
        .spawn(move || {
            run_full_track_worker(
                session_id,
                MODE_OFFLINE_MANUAL,
                app,
                worker_cancel,
                data_root,
                live_root,
                db,
                track_key,
                source,
                start_ms,
                end_ms,
            );
            finish_session_slot(manual_session_slot(), session_id);
        });

    if let Err(err) = spawn_res {
        finish_session_slot(manual_session_slot(), session_id);
        return Err(format!("离线曲风识别线程启动失败：{err}"));
    }

    Ok(session_id)
}

fn emit_error(app: &AppHandle, session_id: u64, track_key: String, mode: &str, reason: String) {
    let _ = app.emit(
        EVENT_ERROR,
        StyleAnalysisErrorPayload {
            session_id,
            track_key,
            reason,
            mode: mode.to_owned(),
        },
    );
}

fn verify_model_runtime(
    data_root: &Path,
    live_root: Option<&Path>,
    db: Option<&Database>,
) -> Result<PathBuf, &'static str> {
    if !model_files_verified(data_root) {
        return Err("model-not-installed");
    }
    resolve_onnx_runtime_library(data_root, live_root, db).ok_or("model-runtime-unavailable")
}

enum AnalysisSource {
    File(PathBuf),
    Cache(Arc<RangeShared>),
    Download { url: String, referer: Option<String>, cache_dir: PathBuf },
}

fn analysis_source(
    engine: &AudioEngine,
    track_key: &str,
    local_path: Option<PathBuf>,
    download: Option<AnalysisSource>,
) -> Result<AnalysisSource, String> {
    if let Some((_, stream)) = engine.current_stream_cache().filter(|(key, _)| key == track_key) {
        return stream.complete().then_some(AnalysisSource::Cache(stream))
            .ok_or_else(|| "cache-incomplete".to_owned());
    }
    if let Some(path) = local_path {
        return Ok(AnalysisSource::File(path));
    }
    let playback = engine.snapshot();
    let current = playback.track.as_ref().is_some_and(|track| {
        format!("{}:{}", track.platform.as_str(), track.id) == track_key
    });
    if current && playback.cast.is_none() && matches!(playback.status,
        PlaybackStatus::Playing | PlaybackStatus::Loading | PlaybackStatus::Buffering) {
        return Err("cache-incomplete".to_owned());
    }
    download.ok_or_else(|| "cache-unavailable".to_owned())
}

#[allow(clippy::too_many_arguments)]
fn emit_full_track_inference(
    app: &AppHandle,
    session_id: u64,
    track_key: String,
    mode: &str,
    lib_path: &Path,
    data_root: &Path,
    pcm_16k: &[f32],
    cancel: &AtomicBool,
) {
    if cancel.load(Ordering::SeqCst) {
        return;
    }
    let effnet_model_path = model_path(data_root);
    let inference_result =
        infer_full_track_with_cached_discogs(lib_path, &effnet_model_path, pcm_16k, cancel);
    if cancel.load(Ordering::SeqCst) {
        return;
    }
    match inference_result {
        Ok((predicted, active_rms)) => {
            let (model_id, model_version, labels, model_attempt_status) = if !predicted.is_empty() {
                (
                    Some(STYLE_MODEL_ID.to_owned()),
                    Some(STYLE_MODEL_REVISION.to_owned()),
                    Some(predicted),
                    "labels-available",
                )
            } else {
                (None, None, None, "empty")
            };
            let payload = StyleAnalysisResultPayload {
                session_id,
                track_key,
                offset_ms: 0,
                engine: "model".to_owned(),
                window_rms: active_rms,
                model_id,
                model_version,
                model_attempted_version: Some(STYLE_MODEL_REVISION.to_owned()),
                model_attempt_status: model_attempt_status.to_owned(),
                full_track: true,
                mode: mode.to_owned(),
                labels,
            };
            if let Err(error) = app.emit(EVENT_RESULT, payload) {
                log::warn!("[style-analysis] full-track result delivery failed session={session_id}: {error}");
            }
        }
        Err(error) => {
            if error == "cancelled" || cancel.load(Ordering::SeqCst) {
                return;
            }
            log::warn!("[style-analysis] full-track Discogs-EffNet failed session={session_id}: {error}");
            emit_error(app, session_id, track_key, mode, error);
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn run_full_track_worker(
    session_id: u64,
    mode: &str,
    app: AppHandle,
    cancel: Arc<AtomicBool>,
    data_root: PathBuf,
    live_root: Option<PathBuf>,
    db: Option<Arc<Database>>,
    track_key: String,
    source: AnalysisSource,
    start_ms: Option<u64>,
    end_ms: Option<u64>,
) {
    let lib_path = match verify_model_runtime(&data_root, live_root.as_deref(), db.as_deref()) {
        Ok(path) => path,
        Err(reason) => {
            emit_error(&app, session_id, track_key, mode, reason.to_owned());
            return;
        }
    };

    let pcm_result = match source {
        AnalysisSource::File(path) => offline::decode_file_to_16k_mono(&path, start_ms, end_ms, &cancel),
        AnalysisSource::Cache(stream) => offline::decode_file_to_16k_mono(stream.path(), start_ms, end_ms, &cancel),
        AnalysisSource::Download { url, referer, cache_dir } => decode_from_temp_download(
            &url, referer.as_deref(), &cache_dir, start_ms, end_ms, &cancel,
        ),
    };

    let pcm_16k = match pcm_result {
        Ok(samples) => samples,
        Err(reason) => {
            if reason == "cancelled" || cancel.load(Ordering::SeqCst) {
                return;
            }
            log::warn!("[style-analysis] {mode} decode failed session={session_id}: {reason}");
            emit_error(&app, session_id, track_key, mode, reason);
            return;
        }
    };

    emit_full_track_inference(
        &app,
        session_id,
        track_key,
        mode,
        &lib_path,
        &data_root,
        &pcm_16k,
        &cancel,
    );
}

fn decode_from_temp_download(
    url: &str,
    referer: Option<&str>,
    audio_cache_dir: &Path,
    start_ms: Option<u64>,
    end_ms: Option<u64>,
    cancel: &AtomicBool,
) -> Result<Vec<f32>, String> {
    let temp_file = offline::download_url_to_temp_cache(
        url,
        referer.unwrap_or(""),
        audio_cache_dir,
        cancel,
    )?;
    let decoded = offline::decode_file_to_16k_mono(temp_file.path(), start_ms, end_ms, cancel);
    drop(temp_file);
    decoded
}

#[allow(clippy::too_many_arguments)]
fn run_capture_worker(
    session_id: u64,
    app: AppHandle,
    tap_guard: TapGuard,
    cancel: Arc<AtomicBool>,
    data_root: PathBuf,
    live_root: Option<PathBuf>,
    db: Option<Arc<Database>>,
    track_key: String,
    offset_ms: u64,
) {
    let started = Instant::now();
    let mut raw_pcm = Vec::<f32>::new();
    let mut raw_chunk = Vec::<f32>::with_capacity(8192);
    let mut locked_epoch: Option<u64> = None;
    let mut locked_rate: Option<u32> = None;
    let mut target_raw_samples = TARGET_SAMPLES;
    let mut progress_at = started;

    loop {
        if cancel.load(Ordering::SeqCst) || tap_guard.tap.is_closed() {
            log::debug!(
                "[style-analysis] capture cancelled session={session_id} samples={}",
                raw_pcm.len()
            );
            return;
        }
        if started.elapsed() >= CAPTURE_TIMEOUT {
            log::warn!(
                "[style-analysis] capture timeout session={session_id} samples={} pushed={} missed={} dropped={} rate={}",
                raw_pcm.len(), tap_guard.tap.pushed(), tap_guard.tap.missed(),
                tap_guard.tap.dropped(), tap_guard.tap.sample_rate()
            );
            drop(tap_guard);
            emit_error(
                &app,
                session_id,
                track_key,
                MODE_PLAYBACK_TAP,
                "silent-audio".to_owned(),
            );
            return;
        }

        raw_chunk.clear();
        if let Some((rate, epoch)) = tap_guard.tap.drain_into(&mut raw_chunk) {
            if !raw_chunk.is_empty() && rate > 0 {
                match locked_epoch {
                    None => locked_epoch = Some(epoch),
                    Some(prev) if prev != epoch => {
                        log::debug!("[style-analysis] capture epoch changed session={session_id} old={prev} new={epoch}");
                        drop(tap_guard);
                        emit_error(
                            &app,
                            session_id,
                            track_key,
                            MODE_PLAYBACK_TAP,
                            "track-changed".to_owned(),
                        );
                        return;
                    }
                    Some(_) => {}
                }

                if locked_rate != Some(rate) {
                    locked_rate = Some(rate);
                    target_raw_samples = (TARGET_SAMPLES as u64)
                        .saturating_mul(rate as u64)
                        .div_ceil(TARGET_SAMPLE_RATE as u64) as usize;
                    raw_pcm.clear();
                    raw_pcm.reserve(target_raw_samples.saturating_add(4096));
                }

                if raw_pcm.is_empty() && block_rms(&raw_chunk) < SILENCE_RMS_THRESHOLD {
                } else {
                    let remaining = target_raw_samples.saturating_sub(raw_pcm.len());
                    let take = remaining.min(raw_chunk.len());
                    raw_pcm.extend_from_slice(&raw_chunk[..take]);
                    if raw_pcm.len() >= target_raw_samples {
                        break;
                    }
                }
            }
        }

        if progress_at.elapsed() >= Duration::from_secs(5) {
            log::debug!(
                "[style-analysis] capture progress session={session_id} samples={}/{} pushed={} missed={} rate={}",
                raw_pcm.len(), target_raw_samples, tap_guard.tap.pushed(),
                tap_guard.tap.missed(), tap_guard.tap.sample_rate()
            );
            progress_at = Instant::now();
        }
        std::thread::sleep(POLL_INTERVAL);
    }

    let capture_rate = locked_rate.unwrap_or(TARGET_SAMPLE_RATE);
    log::debug!(
        "[style-analysis] capture complete session={session_id} samples={} elapsed_ms={}",
        raw_pcm.len(),
        started.elapsed().as_millis()
    );
    drop(tap_guard);

    if cancel.load(Ordering::SeqCst) {
        return;
    }

    let mut pcm_16k = resample_to_16k_sinc(&raw_pcm, capture_rate);
    pcm_16k.truncate(TARGET_SAMPLES);

    if block_rms(&pcm_16k) < SILENCE_RMS_THRESHOLD {
        log::warn!("[style-analysis] silent window session={session_id}");
        emit_error(
            &app,
            session_id,
            track_key,
            MODE_PLAYBACK_TAP,
            "silent-audio".to_owned(),
        );
        return;
    }

    if !model_files_verified(&data_root) {
        emit_error(
            &app,
            session_id,
            track_key,
            MODE_PLAYBACK_TAP,
            "model-not-installed".to_owned(),
        );
        return;
    }

    let Some(lib_path) =
        resolve_onnx_runtime_library(&data_root, live_root.as_deref(), db.as_deref())
    else {
        emit_error(
            &app,
            session_id,
            track_key,
            MODE_PLAYBACK_TAP,
            "model-runtime-unavailable".to_owned(),
        );
        return;
    };

    let engine_kind = "model".to_owned();
    let mut model_id: Option<String> = None;
    let mut model_version: Option<String> = None;
    let mut labels: Option<Vec<AudioTagLabel>> = None;
    let model_attempted_version = Some(STYLE_MODEL_REVISION.to_owned());
    let effnet_model_path = model_path(&data_root);
    let model_attempt_status =
        match infer_with_cached_discogs(&lib_path, &effnet_model_path, &pcm_16k) {
            Ok(predicted) if !predicted.is_empty() => {
                model_id = Some(STYLE_MODEL_ID.to_owned());
                model_version = Some(STYLE_MODEL_REVISION.to_owned());
                labels = Some(predicted);
                "labels-available"
            }
            Ok(_) => "empty",
            Err(error) => {
                log::warn!("[style-analysis] Discogs-EffNet 推理失败：{error}");
                "failed"
            }
        };

    if cancel.load(Ordering::SeqCst) {
        log::debug!("[style-analysis] inference cancelled session={session_id}");
        return;
    }

    log::debug!(
        "[style-analysis] analysis complete session={session_id} engine={engine_kind} model_status={model_attempt_status} model_version={} labels={}",
        model_attempted_version.as_deref().unwrap_or("none"),
        labels.as_ref().map_or(0, Vec::len)
    );

    let payload = StyleAnalysisResultPayload {
        session_id,
        track_key,
        offset_ms,
        engine: engine_kind,
        window_rms: block_rms(&pcm_16k),
        model_id,
        model_version,
        model_attempted_version,
        model_attempt_status: model_attempt_status.to_owned(),
        full_track: false,
        mode: MODE_PLAYBACK_TAP.to_owned(),
        labels,
    };

    if let Err(error) = app.emit(EVENT_RESULT, payload) {
        log::warn!("[style-analysis] result delivery failed session={session_id}: {error}");
    }
}
