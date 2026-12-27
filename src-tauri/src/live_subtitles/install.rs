//! Explicit, cancellable installation of pinned SenseVoice assets.
//! Staging is isolated; only a verified release is atomically promoted.
use super::ffi;
use crate::{
    db::{store, Database},
    subtitle_models, AppState,
};
use ring::digest::{Context, SHA256};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashSet,
    fs::{self, File},
    io::{Read, Write},
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex, OnceLock,
    },
    time::{Duration, Instant},
};
use tauri::{AppHandle, Emitter, State};
use tauri_plugin_dialog::DialogExt;
use tokio::io::AsyncWriteExt;

// Deliberately native-only: generic frontend settings cannot configure a loadable library.
const ENGINE_PATH_KEY: &str = "native.subtitleSenseVoiceEnginePath";

const MODEL_REVISION: &str = "2365baeacb507f821a0c8120fcee3d484dba7a07";
const MODEL_REPO: &str = "csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17";
const MODEL_BYTES: u64 = 239_233_841;
const MODEL_HASH: &str = "c71f0ce00bec95b07744e116345e33d8cbbe08cef896382cf907bf4b51a2cd51";
const TOKENS_BYTES: u64 = 315_894;
const TOKENS_HASH: &str = "f449eb28dc567533d7fa59be34e2abca8784f771850c78a47fb731a31429a1dc";
const RECEIPT: &str = "installed.json";
const EVENT_PROGRESS: &str = "live-subtitles-model-progress";

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveModel {
    pub installed: bool,
    pub downloading: bool,
    pub progress_bytes: u64,
    pub total_bytes: Option<u64>,
    pub model_path: String,
    pub tokens_path: String,
    pub engine_path: String,
    pub engine_ready: bool,
    pub error: Option<String>,
}
#[derive(Clone, Copy)]
struct RuntimeAsset {
    rid: &'static str,
    bytes: u64,
    hash: &'static str,
    libraries: &'static [&'static str],
}
fn runtime_for(rid: &'static str) -> Result<RuntimeAsset, String> {
    let (bytes, hash, libraries): (u64, &str, &[&str]) = match rid {
        "win-x64" => (
            9_050_858,
            "0be6ec94ff038281433a58a7f88d28f44efd33f6b2e7d72d2200e02df3f7d40d",
            &["onnxruntime.dll", "sherpa-onnx-c-api.dll"],
        ),
        "win-x86" => (
            7_862_127,
            "575d97ee23b924e7224e9b4dbe3bb6df4032584f7a92a1bf2277b481d5d7563e",
            &["onnxruntime.dll", "sherpa-onnx-c-api.dll"],
        ),
        "win-arm64" => (
            8_621_019,
            "21ccfff7ef5a69c539ec89fd762b4724f9aba9e1d44bae26db2efb4959fe961e",
            &["onnxruntime.dll", "sherpa-onnx-c-api.dll"],
        ),
        "linux-x64" => (
            11_713_039,
            "9b6c1a217759911ba634c68aa7950c227ae9809c333bc4cb16c2ec487d9a28d8",
            &["libonnxruntime.so", "libsherpa-onnx-c-api.so"],
        ),
        "linux-arm64" => (
            14_517_189,
            "99585de5d9120a2f47c6585c9d55c639cb6aaf12dc86ebff3a85c04ad0958a0e",
            &["libonnxruntime.so", "libsherpa-onnx-c-api.so"],
        ),
        "osx-x64" => (
            11_891_886,
            "a05fa6501b3536d9360af9b8496019286f7f7b96e1a5a9f70fe8f17438260e70",
            &["libonnxruntime.dylib", "libsherpa-onnx-c-api.dylib"],
        ),
        "osx-arm64" => (
            10_642_702,
            "25f092730705c8d9f8edbab94d18a8984c938675f4410d97b2652929f94f7b77",
            &["libonnxruntime.dylib", "libsherpa-onnx-c-api.dylib"],
        ),
        _ => return Err("此平台暂无预编译实时识别运行库".into()),
    };
    Ok(RuntimeAsset {
        rid,
        bytes,
        hash,
        libraries,
    })
}
fn runtime_asset() -> Result<RuntimeAsset, String> {
    let rid = if cfg!(all(target_os = "windows", target_arch = "x86_64")) {
        "win-x64"
    } else if cfg!(all(target_os = "windows", target_arch = "x86")) {
        "win-x86"
    } else if cfg!(all(target_os = "windows", target_arch = "aarch64")) {
        "win-arm64"
    } else if cfg!(all(target_os = "linux", target_arch = "x86_64")) {
        "linux-x64"
    } else if cfg!(all(target_os = "linux", target_arch = "aarch64")) {
        "linux-arm64"
    } else if cfg!(all(target_os = "macos", target_arch = "x86_64")) {
        "osx-x64"
    } else if cfg!(all(target_os = "macos", target_arch = "aarch64")) {
        "osx-arm64"
    } else {
        "unsupported"
    };
    runtime_for(rid)
}
#[derive(Serialize, Deserialize)]
struct FileReceipt {
    path: String,
    bytes: u64,
    sha256: String,
}
#[derive(Serialize, Deserialize)]
struct InstallReceipt {
    schema: u32,
    runtime_version: String,
    runtime_package_sha256: String,
    platform: String,
    model_revision: String,
    files: Vec<FileReceipt>,
}
fn read_receipt(data_root: &Path) -> Option<InstallReceipt> {
    let path = data_root.join(ffi::INSTALL_ROOT).join(RECEIPT);
    let meta = fs::symlink_metadata(&path).ok()?;
    if !meta.is_file() || meta.file_type().is_symlink() || meta.len() > 16_384 {
        return None;
    }
    serde_json::from_slice(&fs::read(path).ok()?).ok()
}
/// The receipt is issued only after the pinned package/model checksums pass.
fn validated_receipt(data_root: &Path) -> Option<InstallReceipt> {
    let runtime = runtime_asset().ok()?;
    let receipt = read_receipt(data_root)?;
    if receipt.schema != 1
        || receipt.runtime_version != ffi::SHERPA_ONNX_VERSION
        || receipt.platform != runtime.rid
        || receipt.model_revision != MODEL_REVISION
        || receipt.runtime_package_sha256 != runtime.hash
        || receipt.files.len() != 4
    {
        return None;
    }
    let model = format!("{}/{}", ffi::SENSE_VOICE_DIR, ffi::MODEL_FILE);
    let tokens = format!("{}/{}", ffi::SENSE_VOICE_DIR, ffi::TOKENS_FILE);
    let mut seen = HashSet::new();
    for item in &receipt.files {
        if !seen.insert(&item.path) {
            return None;
        }
        if item.path == model {
            if item.bytes != MODEL_BYTES || item.sha256 != MODEL_HASH {
                return None;
            }
        } else if item.path == tokens {
            if item.bytes != TOKENS_BYTES || item.sha256 != TOKENS_HASH {
                return None;
            }
        } else if !runtime
            .libraries
            .iter()
            .any(|name| item.path == format!("{}/{name}", ffi::RUNTIME_DIR))
            || item.bytes < 1024
            || item.bytes > 64 * 1024 * 1024
            || item.sha256.len() != 64
            || !item.sha256.bytes().all(|b| b.is_ascii_hexdigit())
        {
            return None;
        }
    }
    Some(receipt)
}

fn plain_directory(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok_and(|m| m.is_dir() && !m.file_type().is_symlink())
}
fn matches_file(path: &Path, item: &FileReceipt, verify_hash: bool) -> bool {
    let Ok(meta) = fs::symlink_metadata(path) else {
        return false;
    };
    if !meta.is_file() || meta.file_type().is_symlink() || meta.len() != item.bytes {
        return false;
    }
    !verify_hash || hash_file(path).is_ok_and(|hash| hash == item.sha256)
}
fn hash_file(path: &Path) -> Result<String, String> {
    let mut file = File::open(path).map_err(|_| "运行库文件无法读取")?;
    let mut hash = Context::new(&SHA256);
    let mut buf = [0u8; 65536];
    loop {
        let n = file.read(&mut buf).map_err(|_| "运行库文件读取失败")?;
        if n == 0 {
            break;
        }
        hash.update(&buf[..n]);
    }
    Ok(hex(hash.finish().as_ref()))
}
fn model_ready(data_root: &Path, receipt: &InstallReceipt) -> bool {
    let root = data_root.join(ffi::INSTALL_ROOT);
    plain_directory(&root)
        && plain_directory(&root.join(ffi::SENSE_VOICE_DIR))
        && receipt
            .files
            .iter()
            .filter(|f| f.path.starts_with("sense-voice/"))
            .all(|f| matches_file(&root.join(&f.path), f, false))
}
fn runtime_ready(
    data_root: &Path,
    path: &Path,
    receipt: &InstallReceipt,
    verify_hash: bool,
) -> bool {
    if !path.is_absolute() || path.file_name() != Some(std::ffi::OsStr::new(ffi::c_api_lib_name()))
    {
        return false;
    }
    let Some(parent) = path.parent().filter(|p| plain_directory(p)) else {
        return false;
    };
    let managed = ffi::runtime_dir(data_root);
    if parent == managed && !plain_directory(&data_root.join(ffi::INSTALL_ROOT)) {
        return false;
    }
    receipt
        .files
        .iter()
        .filter_map(|f| f.path.strip_prefix("runtime/").map(|n| (n, f)))
        .all(|(name, f)| matches_file(&parent.join(name), f, verify_hash))
}
/// Fast default readiness; downloads authenticate file contents before issuing a receipt.
pub fn ready_on_disk(data_root: &Path) -> bool {
    let Some(receipt) = validated_receipt(data_root) else {
        return false;
    };
    model_ready(data_root, &receipt)
        && runtime_ready(
            data_root,
            &ffi::runtime_dir(data_root).join(ffi::c_api_lib_name()),
            &receipt,
            false,
        )
}
pub(crate) fn effective_engine_path(
    data_root: &Path,
    db: Option<&Database>,
) -> Result<PathBuf, String> {
    let saved = db
        .map(|db| db.with(|c| store::get_setting(c, ENGINE_PATH_KEY)))
        .transpose()?
        .flatten();
    Ok(saved
        .map(PathBuf::from)
        .unwrap_or_else(|| ffi::runtime_dir(data_root).join(ffi::c_api_lib_name())))
}

/// 共享给曲风识别（AudioTagging）：若实时字幕的固定版本 `sherpa-onnx-c-api` 运行库已就绪，
/// 直接复用其路径，避免重复下载运行库。
pub(crate) fn find_verified_live_runtime(
    data_root: &Path,
    db: Option<&Database>,
    verify_hash: bool,
) -> Option<PathBuf> {
    let receipt = validated_receipt(data_root)?;
    let engine = effective_engine_path(data_root, db).ok()?;
    let selected = db
        .and_then(|db| db.with(|c| store::get_setting(c, ENGINE_PATH_KEY)).ok())
        .flatten()
        .is_some();
    if runtime_ready(data_root, &engine, &receipt, verify_hash || selected) {
        Some(engine)
    } else {
        None
    }
}

/// 暴露当前平台的固定版本 `sherpa-onnx-c-api` NuGet 清单，供曲风模型独立安装运行库时复用单一真相。
pub(crate) fn sherpa_runtime_asset_info(
) -> Result<(&'static str, u64, &'static str, &'static [&'static str]), String> {
    let asset = runtime_asset()?;
    Ok((asset.rid, asset.bytes, asset.hash, asset.libraries))
}

/// 构造当前平台 `sherpa-onnx` 运行库 NuGet 双镜像地址。
pub(crate) fn sherpa_runtime_urls(rid: &str) -> Vec<String> {
    let id = format!("org.k2fsa.sherpa.onnx.runtime.{rid}");
    let package = format!(
        "{id}/{version}/{id}.{version}.nupkg",
        version = ffi::SHERPA_ONNX_VERSION
    );
    vec![
        format!("https://api.nuget.org/v3-flatcontainer/{package}"),
        format!("https://nuget.azure.cn/v3-flatcontainer/{package}"),
    ]
}
pub(crate) fn status_with_db(data_root: &Path, db: Option<&Database>) -> Result<LiveModel, String> {
    let (model, tokens) = ffi::sense_voice_paths(data_root);
    let engine = effective_engine_path(data_root, db)?;
    let receipt = validated_receipt(data_root);
    // Revalidate external bytes on every readiness check, including just before session registration.
    let selected = db
        .map(|db| db.with(|c| store::get_setting(c, ENGINE_PATH_KEY)))
        .transpose()?
        .flatten()
        .is_some();
    let engine_ready = receipt
        .as_ref()
        .is_some_and(|r| runtime_ready(data_root, &engine, r, selected));
    Ok(LiveModel {
        // Installed assets remain manageable when the selected runtime disappears.
        installed: receipt.as_ref().is_some_and(|r| model_ready(data_root, r)),
        downloading: false,
        progress_bytes: 0,
        total_bytes: None,
        model_path: model.to_string_lossy().into_owned(),
        tokens_path: tokens.to_string_lossy().into_owned(),
        engine_path: engine.to_string_lossy().into_owned(),
        engine_ready,
        error: None,
    })
}
#[cfg(test)]
fn status_at(data_root: &Path) -> LiveModel {
    status_with_db(data_root, None).unwrap()
}
#[derive(Default)]
struct Cancel {
    flag: AtomicBool,
    notify: tokio::sync::Notify,
    commit: Mutex<()>,
}
impl Cancel {
    fn cancel(&self) {
        let _guard = self.commit.lock().unwrap_or_else(|p| p.into_inner());
        self.flag.store(true, Ordering::SeqCst);
        self.notify.notify_one();
    }
    fn check(&self) -> Result<(), String> {
        if self.flag.load(Ordering::SeqCst) {
            Err("已取消模型下载".into())
        } else {
            Ok(())
        }
    }
    async fn wait(&self) {
        loop {
            let notified = self.notify.notified();
            if self.flag.load(Ordering::SeqCst) {
                return;
            }
            notified.await;
        }
    }
}
struct InstallJob {
    id: u64,
    root: PathBuf,
    cancel: Arc<Cancel>,
    status: LiveModel,
}
fn job() -> &'static Mutex<Option<InstallJob>> {
    static JOB: OnceLock<Mutex<Option<InstallJob>>> = OnceLock::new();
    JOB.get_or_init(|| Mutex::new(None))
}

// Hold the job lock while the directory is committed or a live session is registered.
pub(crate) fn with_install_state<T>(work: impl FnOnce(bool) -> T) -> T {
    let guard = job().lock().unwrap_or_else(|p| p.into_inner());
    work(guard.as_ref().is_some_and(|j| j.status.downloading))
}

fn report(app: &AppHandle, id: u64, update: impl FnOnce(&mut LiveModel)) {
    let status = {
        let mut guard = job().lock().unwrap_or_else(|p| p.into_inner());
        let Some(current) = guard.as_mut().filter(|j| j.id == id) else {
            return;
        };
        update(&mut current.status);
        current.status.clone()
    };
    let _ = app.emit(EVENT_PROGRESS, status);
}
fn ensure_idle(current: &Option<InstallJob>) -> Result<(), String> {
    if current.as_ref().is_some_and(|j| j.status.downloading) {
        return Err("模型正在下载，请等待或取消".into());
    }
    if super::status().active {
        return Err("请先停止实时字幕再管理模型或引擎".into());
    }
    Ok(())
}
fn begin_install(
    resolve: impl FnOnce() -> Result<PathBuf, String>,
    db: Option<&Database>,
    force: bool,
    id: u64,
    cancel: Arc<Cancel>,
) -> Result<(PathBuf, LiveModel, bool), String> {
    let mut guard = job().lock().unwrap_or_else(|p| p.into_inner());
    ensure_idle(&guard)?;
    let root = resolve()?;
    let mut initial = status_with_db(&root, db)?;
    if initial.installed && initial.engine_ready && !force {
        return Ok((root, initial, false));
    }
    let runtime = runtime_asset()?;
    initial.downloading = true;
    initial.total_bytes = Some(runtime.bytes + MODEL_BYTES + TOKENS_BYTES);
    *guard = Some(InstallJob {
        id,
        root: root.clone(),
        cancel,
        status: initial.clone(),
    });
    Ok((root, initial, true))
}
fn finish_install(
    id: u64,
    db: Option<&Database>,
    error: Option<String>,
    emit: impl FnOnce(&LiveModel),
) -> Result<LiveModel, String> {
    let mut guard = job().lock().unwrap_or_else(|p| p.into_inner());
    let current = guard
        .as_ref()
        .filter(|j| j.id == id)
        .ok_or("模型下载任务已结束")?;
    let fresh = status_with_db(&current.root, db);
    let mut status = match fresh {
        Ok(status) => status,
        Err(error) => {
            *guard = None;
            return Err(error);
        }
    };
    status.total_bytes = current.status.total_bytes;
    status.progress_bytes = if error.is_none() {
        status.total_bytes.unwrap_or(0)
    } else {
        current.status.progress_bytes
    };
    status.error = error;
    // Dispatch the final state before releasing the reservation, so a subsequent
    // management operation cannot be overwritten by an older completion event.
    emit(&status);
    *guard = None;
    Ok(status)
}

#[tauri::command(rename = "live_subtitles_model_status")]
pub fn cmd_live_subtitles_model_status(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<LiveModel, String> {
    let guard = job().lock().unwrap_or_else(|p| p.into_inner());
    let root = subtitle_models::root(&app, state.db.as_deref())?;
    if let Some(current) = guard
        .as_ref()
        .filter(|j| j.root == root && j.status.downloading)
    {
        return Ok(current.status.clone());
    }
    status_with_db(&root, state.db.as_deref())
}

#[tauri::command(rename = "live_subtitles_model_install")]
pub async fn cmd_live_subtitles_model_install(
    app: AppHandle,
    state: State<'_, AppState>,
    force: Option<bool>,
) -> Result<LiveModel, String> {
    let id = fastrand::u64(..);
    let cancel = Arc::new(Cancel::default());
    let (root, initial, started) = begin_install(
        || subtitle_models::root(&app, state.db.as_deref()),
        state.db.as_deref(),
        force.unwrap_or(false),
        id,
        cancel.clone(),
    )?;
    if !started {
        return Ok(initial);
    }
    let _ = app.emit(EVENT_PROGRESS, &initial);
    let result = install_to(&root, &cancel, |bytes| {
        report(&app, id, |s| s.progress_bytes = bytes)
    })
    .await;
    let final_status = finish_install(
        id,
        state.db.as_deref(),
        result.as_ref().err().cloned(),
        |status| {
            let _ = app.emit(EVENT_PROGRESS, status);
        },
    )?;
    result.map(|()| final_status)
}
#[tauri::command(rename = "live_subtitles_model_cancel")]
pub fn cmd_live_subtitles_model_cancel() {
    let cancel = job()
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .as_ref()
        .filter(|j| j.status.downloading)
        .map(|j| j.cancel.clone());
    if let Some(cancel) = cancel {
        cancel.cancel();
    }
}
fn clear_engine(db: &Database) -> Result<(), String> {
    db.with(|conn| {
        conn.execute("DELETE FROM settings WHERE key = ?1", [ENGINE_PATH_KEY])?;
        Ok(())
    })
}
fn manage_idle<T>(work: impl FnOnce() -> Result<T, String>) -> Result<T, String> {
    let mut guard = job().lock().unwrap_or_else(|p| p.into_inner());
    ensure_idle(&guard)?;
    let value = work()?;
    *guard = None;
    Ok(value)
}
fn choose_engine(
    db: &Database,
    resolve: impl Fn() -> Result<PathBuf, String>,
    pick: impl FnOnce() -> Result<Option<PathBuf>, String>,
) -> Result<LiveModel, String> {
    manage_idle(|| Ok(()))?;
    let selected = pick()?;
    if selected.is_none() {
        let guard = job().lock().unwrap_or_else(|p| p.into_inner());
        let root = resolve()?;
        if let Some(current) = guard
            .as_ref()
            .filter(|j| j.root == root && j.status.downloading)
        {
            return Ok(current.status.clone());
        }
        return status_with_db(&root, Some(db));
    }
    // The directory or session may have changed while the native dialog was open.
    manage_idle(|| {
        let root = resolve()?;
        if let Some(path) = selected {
            let receipt = validated_receipt(&root)
                .ok_or("请先安装固定版本 SenseVoice 模型，再选择同版本运行库")?;
            if !runtime_ready(&root, &path, &receipt, true) {
                return Err(format!(
                    "请选择完整的 sherpa-onnx {} 固定平台运行库（{} 及相邻依赖）；文件校验失败",
                    ffi::SHERPA_ONNX_VERSION,
                    ffi::c_api_lib_name()
                ));
            }
            let value = path.to_str().ok_or("运行库路径无法编码")?;
            db.with(|conn| store::set_setting(conn, ENGINE_PATH_KEY, value))?;
        }
        status_with_db(&root, Some(db))
    })
}
fn reset_engine(
    db: &Database,
    resolve: impl FnOnce() -> Result<PathBuf, String>,
) -> Result<LiveModel, String> {
    manage_idle(|| {
        let root = resolve()?;
        clear_engine(db)?;
        status_with_db(&root, Some(db))
    })
}
// Never enumerate a shared directory recursively. Even a corrupt receipt cannot
// authorize deletion outside this fixed set of app-managed SenseVoice assets.
fn managed_files() -> Vec<PathBuf> {
    let mut paths = vec![
        PathBuf::from(RECEIPT),
        PathBuf::from(ffi::SENSE_VOICE_DIR).join(ffi::MODEL_FILE),
        PathBuf::from(ffi::SENSE_VOICE_DIR).join(ffi::TOKENS_FILE),
    ];
    for name in [
        "onnxruntime.dll",
        "sherpa-onnx-c-api.dll",
        "libonnxruntime.so",
        "libsherpa-onnx-c-api.so",
        "libonnxruntime.dylib",
        "libonnxruntime.1.17.1.dylib",
        "libsherpa-onnx-c-api.dylib",
    ] {
        paths.push(PathBuf::from(ffi::RUNTIME_DIR).join(name));
    }
    paths
}
fn check_managed_tree(root: &Path) -> Result<(), String> {
    for path in [
        root.to_owned(),
        root.join(ffi::SENSE_VOICE_DIR),
        root.join(ffi::RUNTIME_DIR),
    ] {
        match fs::symlink_metadata(path) {
            Ok(meta) if meta.is_dir() && !meta.file_type().is_symlink() => {}
            Ok(_) => return Err("SenseVoice 管理目录不是普通目录，拒绝跟随链接".into()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(format!("SenseVoice 管理目录无法访问：{e}")),
        }
    }
    for path in managed_files().iter().map(|p| root.join(p)) {
        match fs::symlink_metadata(path) {
            Ok(meta) if meta.is_file() || meta.file_type().is_symlink() => {}
            Ok(_) => return Err("SenseVoice 资产路径被目录占用，拒绝递归删除".into()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(format!("SenseVoice 资产无法访问：{e}")),
        }
    }
    Ok(())
}
fn uninstall(
    db: &Database,
    resolve: impl FnOnce() -> Result<PathBuf, String>,
) -> Result<LiveModel, String> {
    manage_idle(|| {
        let root = resolve()?;
        let managed = root.join(ffi::INSTALL_ROOT);
        check_managed_tree(&managed)?;
        for path in managed_files().iter().map(|p| managed.join(p)) {
            match fs::remove_file(path) {
                Ok(()) => {}
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                Err(e) => return Err(format!("SenseVoice 资产删除失败：{e}")),
            }
        }
        // remove_dir removes only empty directories and never deletes unrelated content.
        for dir in [
            managed.join(ffi::SENSE_VOICE_DIR),
            managed.join(ffi::RUNTIME_DIR),
            managed,
        ] {
            let _ = fs::remove_dir(dir);
        }
        clear_engine(db)?;
        status_with_db(&root, Some(db))
    })
}
#[tauri::command(rename = "live_subtitles_model_pick_engine")]
pub async fn cmd_live_subtitles_model_pick_engine(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<LiveModel, String> {
    let db = state.db.as_ref().ok_or("数据库不可用")?.clone();
    tauri::async_runtime::spawn_blocking(move || {
        choose_engine(
            &db,
            || subtitle_models::root(&app, Some(&db)),
            || {
                let extension = if cfg!(windows) {
                    "dll"
                } else if cfg!(target_os = "macos") {
                    "dylib"
                } else {
                    "so"
                };
                app.dialog()
                    .file()
                    .set_title("选择固定版本 SenseVoice C API 运行库")
                    .add_filter("sherpa-onnx C API", &[extension])
                    .blocking_pick_file()
                    .map(|file| file.into_path().map_err(|_| "运行库文件路径无效".into()))
                    .transpose()
            },
        )
    })
    .await
    .map_err(|e| format!("运行库选择失败：{e}"))?
}
#[tauri::command(rename = "live_subtitles_model_reset_engine")]
pub fn cmd_live_subtitles_model_reset_engine(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<LiveModel, String> {
    let db = state.db.as_ref().ok_or("数据库不可用")?;
    reset_engine(db, || subtitle_models::root(&app, Some(db)))
}
#[tauri::command(rename = "live_subtitles_model_uninstall")]
pub fn cmd_live_subtitles_model_uninstall(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<LiveModel, String> {
    let db = state.db.as_ref().ok_or("数据库不可用")?;
    uninstall(db, || subtitle_models::root(&app, Some(db)))
}
struct Staging {
    path: PathBuf,
}
impl Staging {
    fn new(data_root: &Path) -> Result<Self, String> {
        fs::create_dir_all(data_root).map_err(|_| "模型目录创建失败")?;
        let parent = data_root.canonicalize().map_err(|_| "模型目录访问失败")?;
        let path = parent.join(format!(
            ".live-subtitles-install-{:016x}",
            fastrand::u64(..)
        ));
        fs::create_dir(&path).map_err(|_| "临时模型目录创建失败")?;
        Ok(Self { path })
    }
}
impl Drop for Staging {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}
fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}
async fn download_one(
    url: &str,
    part: &Path,
    expected_bytes: u64,
    expected_hash: &str,
    cancel: &Cancel,
    progress: &impl Fn(u64),
) -> Result<(), String> {
    cancel.check()?;
    crate::net_guard::ensure_public_http_url(url)?;
    let client = crate::net_config::configure(reqwest::Client::builder())
        .connect_timeout(Duration::from_secs(20))
        .timeout(Duration::from_secs(3600))
        .read_timeout(Duration::from_secs(45))
        .redirect(reqwest::redirect::Policy::custom(|a| {
            if a.previous().len() >= 8
                || a.url().scheme() != "https"
                || crate::net_guard::ensure_public_http_url(a.url().as_str()).is_err()
            {
                a.error("不支持的下载重定向")
            } else {
                a.follow()
            }
        }))
        .build()
        .map_err(|_| "模型下载客户端初始化失败")?;
    let work = async {
        let mut response = client
            .get(url)
            .send()
            .await
            .map_err(|_| "连接模型下载源失败")?;
        if !response.status().is_success() {
            return Err(format!("模型下载返回 HTTP {}", response.status().as_u16()));
        }
        if response
            .content_length()
            .is_some_and(|n| n != expected_bytes)
        {
            return Err("模型下载大小与固定版本记录不符".into());
        }
        let mut file = tokio::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(part)
            .await
            .map_err(|_| "临时下载文件创建失败")?;
        let mut hash = Context::new(&SHA256);
        let mut bytes = 0;
        let mut last = Instant::now();
        while let Some(chunk) = response.chunk().await.map_err(|_| "模型下载中断，请重试")?
        {
            cancel.check()?;
            bytes += chunk.len() as u64;
            if bytes > expected_bytes {
                return Err("模型下载超过固定版本大小".into());
            }
            file.write_all(&chunk)
                .await
                .map_err(|_| "模型写入失败，请检查磁盘空间")?;
            hash.update(&chunk);
            if last.elapsed() >= Duration::from_millis(150) {
                progress(bytes);
                last = Instant::now();
            }
        }
        if bytes != expected_bytes || hex(hash.finish().as_ref()) != expected_hash {
            return Err("模型下载 SHA-256 校验失败".into());
        }
        file.sync_all().await.map_err(|_| "模型文件保存失败")?;
        progress(bytes);
        Ok(())
    };
    let result =
        tokio::select! { value = work => value, _ = cancel.wait() => Err("已取消模型下载".into()) };
    if result.is_err() {
        let _ = tokio::fs::remove_file(part).await;
    }
    result
}
async fn download(
    urls: &[String],
    path: &Path,
    bytes: u64,
    hash: &str,
    cancel: &Cancel,
    progress: &impl Fn(u64),
) -> Result<(), String> {
    let part = path.with_extension("part");
    let mut error = "模型下载源为空".to_owned();
    for url in urls {
        cancel.check()?;
        match download_one(url, &part, bytes, hash, cancel, progress).await {
            Ok(()) => {
                cancel.check()?;
                tokio::fs::rename(&part, path)
                    .await
                    .map_err(|_| "下载文件保存失败")?;
                return Ok(());
            }
            Err(e) => {
                cancel.check()?;
                error = e;
            }
        }
    }
    Err(format!("模型下载失败（下载源均已重试）：{error}"))
}
fn extract_runtime(
    archive: &Path,
    output: &Path,
    runtime: RuntimeAsset,
    cancel: &Cancel,
) -> Result<Vec<FileReceipt>, String> {
    let mut zip = zip::ZipArchive::new(File::open(archive).map_err(|_| "运行库压缩包读取失败")?)
        .map_err(|_| "运行库压缩包无效")?;
    if zip.len() > 128 {
        return Err("运行库压缩包条目过多".into());
    }
    fs::create_dir_all(output).map_err(|_| "运行库目录创建失败")?;
    let prefix = format!("runtimes/{}/native/", runtime.rid);
    let mut found = HashSet::new();
    let mut receipts = Vec::new();
    for i in 0..zip.len() {
        cancel.check()?;
        let mut item = zip.by_index(i).map_err(|_| "运行库压缩包条目读取失败")?;
        let name = item
            .name()
            .map_err(|_| "运行库文件名读取失败")?
            .into_owned();
        if name.contains('\\')
            || name.contains(':')
            || name.split('/').any(|s| s == ".." || s == ".")
            || item.enclosed_name().is_none()
            || item.unix_mode().is_some_and(|m| m & 0o170000 == 0o120000)
        {
            return Err("运行库压缩包路径校验失败".into());
        }
        if item.is_dir() {
            continue;
        }
        let Some(base) = name.strip_prefix(&prefix) else {
            continue;
        };
        if !runtime.libraries.contains(&base)
            || !found.insert(base.to_owned())
            || item.size() < 1024
            || item.size() > 64 * 1024 * 1024
        {
            return Err("运行库文件与固定平台清单不符".into());
        }
        let mut file = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(output.join(base))
            .map_err(|_| "运行库文件创建失败")?;
        let mut digest = Context::new(&SHA256);
        let mut bytes = 0;
        let mut buf = [0u8; 65536];
        loop {
            cancel.check()?;
            let n = item.read(&mut buf).map_err(|_| "运行库解压失败")?;
            if n == 0 {
                break;
            }
            bytes += n as u64;
            if bytes > 64 * 1024 * 1024 {
                return Err("运行库解压超过大小上限".into());
            }
            file.write_all(&buf[..n]).map_err(|_| "运行库写入失败")?;
            digest.update(&buf[..n]);
        }
        if bytes != item.size() {
            return Err("运行库解压大小不符".into());
        }
        file.sync_all().map_err(|_| "运行库保存失败")?;
        receipts.push(FileReceipt {
            path: format!("{}/{base}", ffi::RUNTIME_DIR),
            bytes,
            sha256: hex(digest.finish().as_ref()),
        });
    }
    if found.len() != runtime.libraries.len() {
        return Err("运行库压缩包缺少必需依赖".into());
    }
    Ok(receipts)
}
fn promote(staged: &Path, data_root: &Path, cancel: &Cancel) -> Result<(), String> {
    promote_using(staged, data_root, cancel, |from, to| fs::rename(from, to))
}
fn promote_using(
    staged: &Path,
    data_root: &Path,
    cancel: &Cancel,
    mut rename: impl FnMut(&Path, &Path) -> std::io::Result<()>,
) -> Result<(), String> {
    let _guard = cancel.commit.lock().unwrap_or_else(|p| p.into_inner());
    cancel.check()?;
    let data_root = data_root
        .canonicalize()
        .map_err(|_| "模型发布目录访问失败")?;
    let final_path = data_root.join(ffi::INSTALL_ROOT);
    check_managed_tree(&final_path)?;
    check_managed_tree(staged)?;
    let backup = Staging::new(&data_root)?;
    let paths = managed_files();
    let incoming: Vec<_> = paths
        .iter()
        .filter(|p| staged.join(p).is_file())
        .cloned()
        .collect();
    if !incoming.iter().any(|p| p == Path::new(RECEIPT)) {
        return Err("模型发布缺少安装记录".into());
    }
    for root in [&final_path, &backup.path] {
        fs::create_dir_all(root.join(ffi::SENSE_VOICE_DIR)).map_err(|_| "模型发布目录创建失败")?;
        fs::create_dir_all(root.join(ffi::RUNTIME_DIR)).map_err(|_| "运行库发布目录创建失败")?;
    }
    let mut previous = Vec::new();
    let mut published = Vec::new();
    let result = (|| {
        for path in &paths {
            if fs::symlink_metadata(final_path.join(path)).is_ok() {
                rename(&final_path.join(path), &backup.path.join(path))?;
                previous.push(path.clone());
            }
        }
        // Receipt is published last. Readers cannot observe the transaction while
        // the install reservation is active, and unrelated paths never move.
        for path in incoming
            .iter()
            .filter(|p| *p != Path::new(RECEIPT))
            .chain(incoming.iter().filter(|p| *p == Path::new(RECEIPT)))
        {
            rename(&staged.join(path), &final_path.join(path))?;
            published.push(path.clone());
        }
        Ok::<(), std::io::Error>(())
    })();
    if let Err(error) = result {
        let mut rollback_failed = false;
        for path in published.iter().rev() {
            rollback_failed |= fs::rename(final_path.join(path), staged.join(path)).is_err();
        }
        for path in previous.iter().rev() {
            rollback_failed |= fs::rename(backup.path.join(path), final_path.join(path)).is_err();
        }
        if rollback_failed {
            // Preserve the backup when external filesystem failure prevents restoration.
            let saved = backup.path.clone();
            std::mem::forget(backup);
            return Err(format!(
                "模型发布失败（{error}）；部分旧资产保留在 {}",
                saved.display()
            ));
        }
        return Err(format!("模型发布失败（{error}），旧版本已保留"));
    }
    Ok(())
}
// 只升级运行库时复用旧模型。复制到隔离暂存区并核对固定摘要，避免信任旧安装记录。
fn stage_existing_model(
    data_root: &Path,
    destination: &Path,
    name: &str,
    bytes: u64,
    hash: &str,
    cancel: &Cancel,
) -> Result<bool, String> {
    cancel.check()?;
    let root = data_root.join(ffi::INSTALL_ROOT);
    let models = root.join(ffi::SENSE_VOICE_DIR);
    let source = models.join(name);
    if !plain_directory(&root)
        || !plain_directory(&models)
        || !fs::symlink_metadata(&source).is_ok_and(|m| m.is_file() && m.len() == bytes)
    {
        return Ok(false);
    }
    let Ok(mut input) = File::open(source) else {
        return Ok(false);
    };
    let mut output = File::create_new(destination).map_err(|_| "模型暂存文件创建失败")?;
    let mut digest = Context::new(&SHA256);
    let mut copied = 0;
    let mut buf = [0u8; 65_536];
    while copied < bytes {
        cancel.check()?;
        let Ok(n) = input.read(&mut buf) else { break };
        if n == 0 || copied + n as u64 > bytes {
            break;
        }
        output.write_all(&buf[..n]).map_err(|_| "模型暂存文件写入失败")?;
        digest.update(&buf[..n]);
        copied += n as u64;
    }
    if copied == bytes && hex(digest.finish().as_ref()) == hash {
        output.sync_all().map_err(|_| "模型暂存文件保存失败")?;
        return Ok(true);
    }
    drop(output);
    fs::remove_file(destination).map_err(|_| "模型暂存文件清理失败")?;
    Ok(false)
}

async fn install_to(
    data_root: &Path,
    cancel: &Arc<Cancel>,
    progress: impl Fn(u64) + Sync,
) -> Result<(), String> {
    let runtime = runtime_asset()?;
    let stage = Staging::new(data_root)?;
    let staged = stage.path.join(ffi::INSTALL_ROOT);
    let model_dir = staged.join(ffi::SENSE_VOICE_DIR);
    fs::create_dir_all(&model_dir).map_err(|_| "模型暂存目录创建失败")?;
    let archive = stage.path.join("runtime.nupkg");
    let urls = sherpa_runtime_urls(runtime.rid);
    download(
        &urls,
        &archive,
        runtime.bytes,
        runtime.hash,
        cancel,
        &progress,
    )
    .await?;
    let archive_copy = archive.clone();
    let runtime_dir = staged.join(ffi::RUNTIME_DIR);
    let cancel_copy = cancel.clone();
    let mut files = tokio::task::spawn_blocking(move || {
        extract_runtime(&archive_copy, &runtime_dir, runtime, &cancel_copy)
    })
    .await
    .map_err(|_| "运行库解压任务中断")??;
    for (name, bytes, hash, base) in [
        (ffi::MODEL_FILE, MODEL_BYTES, MODEL_HASH, runtime.bytes),
        (
            ffi::TOKENS_FILE,
            TOKENS_BYTES,
            TOKENS_HASH,
            runtime.bytes + MODEL_BYTES,
        ),
    ] {
        let root = data_root.to_owned();
        let destination = model_dir.join(name);
        let stop = cancel.clone();
        let reused = tokio::task::spawn_blocking(move || {
            stage_existing_model(&root, &destination, name, bytes, hash, &stop)
        })
        .await
        .map_err(|_| "模型复用任务中断")??;
        if reused {
            progress(base + bytes);
        } else {
            let urls = [
                format!("https://hf-mirror.com/{MODEL_REPO}/resolve/{MODEL_REVISION}/{name}"),
                format!("https://huggingface.co/{MODEL_REPO}/resolve/{MODEL_REVISION}/{name}"),
            ];
            download(&urls, &model_dir.join(name), bytes, hash, cancel, &|n| {
                progress(base + n)
            })
            .await?;
        }
        files.push(FileReceipt {
            path: format!("{}/{name}", ffi::SENSE_VOICE_DIR),
            bytes,
            sha256: hash.into(),
        });
    }
    cancel.check()?;
    let receipt = InstallReceipt {
        schema: 1,
        runtime_version: ffi::SHERPA_ONNX_VERSION.into(),
        runtime_package_sha256: runtime.hash.into(),
        platform: runtime.rid.into(),
        model_revision: MODEL_REVISION.into(),
        files,
    };
    let bytes = serde_json::to_vec_pretty(&receipt).map_err(|_| "模型安装记录序列化失败")?;
    let mut file = File::create(staged.join(RECEIPT)).map_err(|_| "模型安装记录创建失败")?;
    file.write_all(&bytes).map_err(|_| "模型安装记录写入失败")?;
    file.sync_all().map_err(|_| "模型安装记录保存失败")?;
    // Windows cannot rename a directory while a child receipt remains open.
    drop(file);
    if !ready_on_disk(&stage.path) {
        return Err("模型安装完整性检查失败".into());
    }
    promote(&staged, data_root, cancel)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    // The install job is process-global, so tests that reserve it must not overlap.
    fn serial() -> std::sync::MutexGuard<'static, ()> {
        static SERIAL: Mutex<()> = Mutex::new(());
        SERIAL.lock().unwrap_or_else(|p| p.into_inner())
    }
    fn fixture() -> PathBuf {
        let dir = crate::public_test_fixture::root()
            .join(format!("sensevoice-install-{:016x}", fastrand::u64(..)));
        fs::create_dir_all(&dir).unwrap();
        dir
    }
    #[test]
    fn partial_assets_are_not_an_installation() {
        let _serial = serial();
        let root = fixture();
        let (model, tokens) = ffi::sense_voice_paths(&root);
        fs::create_dir_all(model.parent().unwrap()).unwrap();
        fs::write(model, b"incomplete model").unwrap();
        fs::write(tokens, b"fake tokens").unwrap();
        let runtime = ffi::runtime_dir(&root);
        fs::create_dir_all(&runtime).unwrap();
        let name = if cfg!(windows) {
            "sherpa-onnx-c-api.dll"
        } else if cfg!(target_os = "macos") {
            "libsherpa-onnx-c-api.dylib"
        } else {
            "libsherpa-onnx-c-api.so"
        };
        fs::write(runtime.join(name), b"incomplete library").unwrap();
        assert!(!status_at(&root).installed);
    }
    #[test]
    fn model_status_serialization_matches_the_frontend_contract() {
        let _serial = serial();
        let value = serde_json::to_value(status_at(&fixture())).unwrap();
        assert_eq!(value["installed"], false);
        assert_eq!(value["downloading"], false);
        assert_eq!(value["progressBytes"], 0);
        assert!(value["modelPath"]
            .as_str()
            .unwrap()
            .ends_with("model.int8.onnx"));
        assert!(value["tokensPath"]
            .as_str()
            .unwrap()
            .ends_with("tokens.txt"));
        assert!(value["totalBytes"].is_null());
        assert_eq!(value["engineReady"], false);
        assert!(value["enginePath"]
            .as_str()
            .unwrap()
            .contains("sherpa-onnx-c-api"));
    }
    #[test]
    fn cancelling_before_publication_preserves_the_previous_installation() {
        let _serial = serial();
        let root = fixture();
        let final_path = root.join(ffi::INSTALL_ROOT);
        fs::create_dir(&final_path).unwrap();
        fs::write(final_path.join("previous"), b"keep").unwrap();
        let stage = Staging::new(&root).unwrap();
        let staged = stage.path.join(ffi::INSTALL_ROOT);
        fs::create_dir(&staged).unwrap();
        let cancel = Cancel::default();
        cancel.cancel();
        assert!(promote(&staged, &root, &cancel).is_err());
        assert_eq!(fs::read(final_path.join("previous")).unwrap(), b"keep");
        assert!(staged.is_dir());
    }
    #[test]
    fn verified_release_is_published_to_the_consumer_directory() {
        let _serial = serial();
        let root = fixture();
        let stage = Staging::new(&root).unwrap();
        let staged = stage.path.join(ffi::INSTALL_ROOT);
        fs::create_dir(&staged).unwrap();
        let mut file = File::create(staged.join(RECEIPT)).unwrap();
        file.write_all(b"verified installation").unwrap();
        file.sync_all().unwrap();
        drop(file);
        promote(&staged, &root, &Cancel::default()).unwrap();
        assert_eq!(
            fs::read(root.join(ffi::INSTALL_ROOT).join(RECEIPT)).unwrap(),
            b"verified installation"
        );
    }
    #[test]
    fn runtime_update_only_reuses_verified_model_bytes() {
        let root = fixture();
        let (model, _) = ffi::sense_voice_paths(&root);
        fs::create_dir_all(model.parent().unwrap()).unwrap();
        fs::write(&model, b"model").unwrap();
        let hash = hash_file(&model).unwrap();
        let staged = root.join("staged.onnx");
        let stop = Cancel::default();
        let reuse = || stage_existing_model(&root, &staged, ffi::MODEL_FILE, 5, &hash, &stop);
        assert!(reuse().unwrap());
        fs::write(&model, b"other").unwrap();
        assert_eq!(fs::read(&staged).unwrap(), b"model");
        fs::remove_file(&staged).unwrap();
        assert!(!reuse().unwrap());
        assert!(!staged.exists());
        stop.cancel();
        assert!(reuse().is_err());
        assert_eq!(fs::read(&model).unwrap(), b"other");
    }

    #[test]
    fn malformed_receipts_do_not_advertise_ready_models() {
        let _serial = serial();
        let root = fixture();
        let dir = root.join(ffi::INSTALL_ROOT);
        fs::create_dir(&dir).unwrap();
        fs::write(dir.join(RECEIPT), b"{}").unwrap();
        assert!(!ready_on_disk(&root));
    }
    // Synthetic receipts exercise management, never inference or production downloads.
    // Model files use sparse lengths; runtime fixtures are small, non-executable bytes.
    fn installed_fixture(root: &Path) {
        let runtime = runtime_asset().unwrap();
        let (model, tokens) = ffi::sense_voice_paths(root);
        fs::create_dir_all(model.parent().unwrap()).unwrap();
        File::create(&model).unwrap().set_len(MODEL_BYTES).unwrap();
        File::create(&tokens)
            .unwrap()
            .set_len(TOKENS_BYTES)
            .unwrap();
        let mut files = vec![
            FileReceipt {
                path: format!("sense-voice/{}", ffi::MODEL_FILE),
                bytes: MODEL_BYTES,
                sha256: MODEL_HASH.into(),
            },
            FileReceipt {
                path: format!("sense-voice/{}", ffi::TOKENS_FILE),
                bytes: TOKENS_BYTES,
                sha256: TOKENS_HASH.into(),
            },
        ];
        fs::create_dir_all(ffi::runtime_dir(root)).unwrap();
        for (index, name) in runtime.libraries.iter().enumerate() {
            let bytes = vec![17 + index as u8; 2048];
            fs::write(ffi::runtime_dir(root).join(name), &bytes).unwrap();
            files.push(FileReceipt {
                path: format!("runtime/{name}"),
                bytes: bytes.len() as u64,
                sha256: hex(ring::digest::digest(&SHA256, &bytes).as_ref()),
            });
        }
        let receipt = InstallReceipt {
            schema: 1,
            runtime_version: ffi::SHERPA_ONNX_VERSION.into(),
            runtime_package_sha256: runtime.hash.into(),
            platform: runtime.rid.into(),
            model_revision: MODEL_REVISION.into(),
            files,
        };
        fs::write(
            root.join(ffi::INSTALL_ROOT).join(RECEIPT),
            serde_json::to_vec(&receipt).unwrap(),
        )
        .unwrap();
        assert!(status_at(root).installed);
    }
    fn external_runtime(root: &Path) -> PathBuf {
        let dir = root.join("selected-runtime");
        fs::create_dir(&dir).unwrap();
        for name in runtime_asset().unwrap().libraries {
            fs::copy(ffi::runtime_dir(root).join(name), dir.join(name)).unwrap();
        }
        dir.join(ffi::c_api_lib_name())
    }
    #[test]
    fn selected_engine_persists_reopens_controls_readiness_and_resets() {
        let _serial = serial();
        let root = fixture();
        installed_fixture(&root);
        let db_path = root.join("fixture.sqlite");
        let db = Database::open(&db_path).unwrap();
        let selected = external_runtime(&root);
        let chosen =
            choose_engine(&db, || Ok(root.clone()), || Ok(Some(selected.clone()))).unwrap();
        assert!(chosen.installed && chosen.engine_ready);
        assert_eq!(PathBuf::from(chosen.engine_path), selected);
        drop(db);
        let db = Database::open(&db_path).unwrap();
        assert_eq!(effective_engine_path(&root, Some(&db)).unwrap(), selected);
        fs::remove_file(ffi::runtime_dir(&root).join(ffi::c_api_lib_name())).unwrap();
        assert!(status_with_db(&root, Some(&db)).unwrap().installed);
        // Same-sized replacement must invalidate selected runtime readiness.
        fs::write(&selected, vec![99; 2048]).unwrap();
        let unavailable = status_with_db(&root, Some(&db)).unwrap();
        assert!(unavailable.installed && !unavailable.engine_ready);
        assert_eq!(PathBuf::from(unavailable.engine_path), selected);
        fs::remove_file(&selected).unwrap();
        let missing = status_with_db(&root, Some(&db)).unwrap();
        assert!(missing.installed && !missing.engine_ready);
        assert_eq!(PathBuf::from(missing.engine_path), selected);
        // Repair restores managed assets but never silently replaces a user's choice.
        let stage = Staging::new(&root).unwrap();
        installed_fixture(&stage.path);
        begin_install(
            || Ok(root.clone()),
            Some(&db),
            true,
            714,
            Arc::new(Cancel::default()),
        )
        .unwrap();
        let published = promote(
            &stage.path.join(ffi::INSTALL_ROOT),
            &root,
            &Cancel::default(),
        );
        let repaired =
            finish_install(714, Some(&db), published.as_ref().err().cloned(), |_| {}).unwrap();
        published.unwrap();
        assert!(repaired.installed && !repaired.engine_ready);
        assert_eq!(PathBuf::from(repaired.engine_path), selected);
        let reset = reset_engine(&db, || Ok(root.clone())).unwrap();
        assert_eq!(
            PathBuf::from(reset.engine_path),
            ffi::runtime_dir(&root).join(ffi::c_api_lib_name())
        );
        assert!(reset.installed && reset.engine_ready);
        assert!(ffi::sense_voice_paths(&root).0.is_file());
    }
    #[test]
    fn missing_runtime_keeps_models_installed_and_both_install_modes_enter_repair() {
        let _serial = serial();
        let root = fixture();
        installed_fixture(&root);
        let db = Database::open_in_memory().unwrap();
        fs::remove_file(ffi::runtime_dir(&root).join(ffi::c_api_lib_name())).unwrap();
        let status = status_with_db(&root, Some(&db)).unwrap();
        assert!(
            status.installed,
            "managed model presence must survive missing runtime"
        );
        assert!(!status.engine_ready);
        for (force, id) in [(false, 710), (true, 711)] {
            let (_, initial, started) = begin_install(
                || Ok(root.clone()),
                Some(&db),
                force,
                id,
                Arc::new(Cancel::default()),
            )
            .unwrap();
            // Release before assertions so an assertion cannot strand the global reservation.
            if started {
                finish_install(id, Some(&db), Some("fixture canceled".into()), |_| {}).unwrap();
            }
            assert!(
                started && initial.downloading,
                "model-only installed must not skip repair"
            );
            assert!(initial.installed && !initial.engine_ready);
        }
        let stage = Staging::new(&root).unwrap();
        installed_fixture(&stage.path);
        let (_, _, started) = begin_install(
            || Ok(root.clone()),
            Some(&db),
            false,
            712,
            Arc::new(Cancel::default()),
        )
        .unwrap();
        assert!(started);
        let published = promote(
            &stage.path.join(ffi::INSTALL_ROOT),
            &root,
            &Cancel::default(),
        );
        let repaired =
            finish_install(712, Some(&db), published.as_ref().err().cloned(), |_| {}).unwrap();
        published.unwrap();
        assert!(repaired.installed && repaired.engine_ready && !repaired.downloading);
        let (_, healthy, started) = begin_install(
            || Ok(root.clone()),
            Some(&db),
            false,
            713,
            Arc::new(Cancel::default()),
        )
        .unwrap();
        assert!(!started && healthy.installed && healthy.engine_ready);
        let removed = uninstall(&db, || Ok(root.clone())).unwrap();
        assert!(!removed.installed && !removed.engine_ready);
    }
    #[test]
    fn cancelled_invalid_or_incomplete_engine_selection_keeps_saved_engine() {
        let _serial = serial();
        let root = fixture();
        installed_fixture(&root);
        let db = Database::open_in_memory().unwrap();
        let selected = external_runtime(&root);
        choose_engine(&db, || Ok(root.clone()), || Ok(Some(selected.clone()))).unwrap();
        let before = serde_json::to_value(status_with_db(&root, Some(&db)).unwrap()).unwrap();
        assert_eq!(
            serde_json::to_value(choose_engine(&db, || Ok(root.clone()), || Ok(None)).unwrap())
                .unwrap(),
            before
        );
        let wrong_name = selected.with_file_name("other.dll");
        fs::copy(&selected, &wrong_name).unwrap();
        for invalid in [
            PathBuf::from("relative.dll"),
            wrong_name,
            root.join("missing"),
        ] {
            assert!(choose_engine(&db, || Ok(root.clone()), || Ok(Some(invalid))).is_err());
        }
        let dependency = runtime_asset().unwrap().libraries[0];
        fs::remove_file(selected.parent().unwrap().join(dependency)).unwrap();
        assert!(choose_engine(&db, || Ok(root.clone()), || Ok(Some(selected.clone()))).is_err());
        assert_eq!(effective_engine_path(&root, Some(&db)).unwrap(), selected);
    }
    #[test]
    fn uninstall_is_bounded_clears_override_and_keeps_external_libraries() {
        let _serial = serial();
        let root = fixture();
        installed_fixture(&root);
        let db = Database::open_in_memory().unwrap();
        let selected = external_runtime(&root);
        choose_engine(&db, || Ok(root.clone()), || Ok(Some(selected.clone()))).unwrap();
        let managed = root.join(ffi::INSTALL_ROOT);
        let unrelated = [
            root.join("whisper.bin"),
            managed.join("notes.txt"),
            managed.join("sense-voice/custom.onnx"),
            managed.join("runtime/unrelated.dll"),
        ];
        for path in &unrelated {
            fs::write(path, b"keep").unwrap();
        }
        let status = uninstall(&db, || Ok(root.clone())).unwrap();
        assert!(!status.installed && !status.engine_ready && !status.downloading);
        assert_eq!(
            PathBuf::from(status.engine_path),
            ffi::runtime_dir(&root).join(ffi::c_api_lib_name())
        );
        for path in unrelated {
            assert_eq!(fs::read(path).unwrap(), b"keep");
        }
        assert!(selected.is_file());
        for path in managed_files() {
            assert!(!managed.join(path).exists());
        }
        assert!(!uninstall(&db, || Ok(root.clone())).unwrap().installed);
    }
    #[cfg(unix)]
    fn link_directory(target: &Path, link: &Path) {
        std::os::unix::fs::symlink(target, link).unwrap();
    }
    #[cfg(windows)]
    fn link_directory(target: &Path, link: &Path) {
        let output = std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(link)
            .arg(target)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
    }
    #[test]
    fn uninstall_refuses_linked_directories_and_never_follows_their_targets() {
        let _serial = serial();
        let root = fixture();
        let db = Database::open_in_memory().unwrap();
        let external = root.join("external");
        fs::create_dir(&external).unwrap();
        fs::write(external.join(ffi::MODEL_FILE), b"external model").unwrap();
        let managed = root.join(ffi::INSTALL_ROOT);
        fs::create_dir(&managed).unwrap();
        let link = managed.join(ffi::SENSE_VOICE_DIR);
        link_directory(&external, &link);
        assert!(uninstall(&db, || Ok(root.clone())).is_err());
        assert_eq!(
            fs::read(external.join(ffi::MODEL_FILE)).unwrap(),
            b"external model"
        );
        #[cfg(windows)]
        fs::remove_dir(&link).unwrap();
        #[cfg(unix)]
        fs::remove_file(&link).unwrap();
    }
    #[cfg(unix)]
    #[test]
    fn uninstall_unlinks_asset_symlinks_without_deleting_the_external_file() {
        let _serial = serial();
        let root = fixture();
        let db = Database::open_in_memory().unwrap();
        let external = root.join("external.onnx");
        fs::write(&external, b"keep").unwrap();
        let (model, _) = ffi::sense_voice_paths(&root);
        fs::create_dir_all(model.parent().unwrap()).unwrap();
        std::os::unix::fs::symlink(&external, &model).unwrap();
        uninstall(&db, || Ok(root.clone())).unwrap();
        assert_eq!(fs::read(external).unwrap(), b"keep");
        assert!(!model.exists());
    }
    #[test]
    fn force_reservation_failure_and_cancel_keep_working_install_and_clear_job() {
        let _serial = serial();
        let root = fixture();
        installed_fixture(&root);
        let db = Database::open_in_memory().unwrap();
        let cancel = Arc::new(Cancel::default());
        let (_, initial, started) =
            begin_install(|| Ok(root.clone()), Some(&db), false, 700, cancel.clone()).unwrap();
        assert!(!started && initial.installed);
        let (_, initial, started) =
            begin_install(|| Ok(root.clone()), Some(&db), true, 701, cancel.clone()).unwrap();
        assert!(started && initial.downloading);
        assert!(reset_engine(&db, || Ok(root.clone())).is_err());
        assert!(uninstall(&db, || Ok(root.clone())).is_err());
        assert!(choose_engine(
            &db,
            || Ok(root.clone()),
            || panic!("picker opened during download")
        )
        .is_err());
        cancel.cancel();
        let stage = Staging::new(&root).unwrap();
        installed_fixture(&stage.path);
        assert!(promote(&stage.path.join(ffi::INSTALL_ROOT), &root, &cancel).is_err());
        let final_status =
            finish_install(701, Some(&db), Some("已取消模型下载".into()), |s| {
                assert!(!s.downloading && s.installed)
            })
            .unwrap();
        assert!(final_status.installed);
        assert!(job().lock().unwrap().is_none());
        assert!(status_with_db(&root, Some(&db)).unwrap().error.is_none());
        let second = Arc::new(Cancel::default());
        begin_install(|| Ok(root.clone()), Some(&db), true, 702, second).unwrap();
        finish_install(
            702,
            Some(&db),
            Some("fixture download failed".into()),
            |s| assert!(s.installed),
        )
        .unwrap();
        assert!(ready_on_disk(&root));
    }
    struct ActiveFixture {
        fx: crate::audio::AudioFx,
        id: u64,
    }
    impl ActiveFixture {
        fn start() -> Self {
            struct Noop;
            impl super::super::WindowTranscriber for Noop {
                fn transcribe(
                    &self,
                    _: &[u8],
                    _: &str,
                    _: &AtomicBool,
                ) -> Result<Vec<super::super::LiveCue>, String> {
                    Ok(Vec::new())
                }
            }
            let fx = crate::audio::AudioFx::new();
            let status = with_install_state(|_| {
                super::super::start(
                    &fx,
                    super::super::SessionOptions {
                        language: String::new(),
                        window_ms: 2000,
                    },
                    |_| Arc::new(Noop),
                    |_| Arc::new(|_| {}),
                )
            })
            .unwrap();
            Self {
                fx,
                id: status.session_id.unwrap(),
            }
        }
    }
    impl Drop for ActiveFixture {
        fn drop(&mut self) {
            let _ = super::super::stop(&self.fx, Some(self.id));
        }
    }
    #[test]
    fn picker_rechecks_active_session_and_all_management_operations_refuse_busy_state() {
        let _serial = serial();
        let root = fixture();
        installed_fixture(&root);
        let db = Database::open_in_memory().unwrap();
        let selected = external_runtime(&root);
        let mut live = None;
        let error = choose_engine(
            &db,
            || Ok(root.clone()),
            || {
                live = Some(ActiveFixture::start());
                Ok(Some(selected.clone()))
            },
        )
        .unwrap_err();
        assert!(error.contains("停止实时字幕"));
        assert!(choose_engine(
            &db,
            || Ok(root.clone()),
            || panic!("picker opened while active")
        )
        .is_err());
        assert!(reset_engine(&db, || Ok(root.clone())).is_err());
        assert!(uninstall(&db, || Ok(root.clone())).is_err());
        assert!(begin_install(
            || Ok(root.clone()),
            Some(&db),
            true,
            703,
            Arc::new(Cancel::default())
        )
        .is_err());
        assert_eq!(
            effective_engine_path(&root, Some(&db)).unwrap(),
            ffi::runtime_dir(&root).join(ffi::c_api_lib_name())
        );
        drop(live);
        assert!(
            choose_engine(&db, || Ok(root.clone()), || Ok(Some(selected)))
                .unwrap()
                .installed
        );
    }
    #[test]
    fn forced_publication_rolls_back_files_on_failure_and_preserves_unrelated_content() {
        let _serial = serial();
        let root = fixture();
        installed_fixture(&root);
        let original = fs::read(root.join(ffi::INSTALL_ROOT).join(RECEIPT)).unwrap();
        let unrelated = root.join(ffi::INSTALL_ROOT).join("keep.txt");
        fs::write(&unrelated, b"keep").unwrap();
        let stage = Staging::new(&root).unwrap();
        installed_fixture(&stage.path);
        let staged = stage.path.join(ffi::INSTALL_ROOT);
        let mut moves = 0;
        let result = promote_using(&staged, &root, &Cancel::default(), |from, to| {
            moves += 1;
            if moves == 7 {
                return Err(std::io::Error::other("fixture rename failure"));
            }
            fs::rename(from, to)
        });
        assert!(result.unwrap_err().contains("旧版本已保留"));
        assert!(ready_on_disk(&root));
        assert_eq!(
            fs::read(root.join(ffi::INSTALL_ROOT).join(RECEIPT)).unwrap(),
            original
        );
        promote(&staged, &root, &Cancel::default()).unwrap();
        assert!(ready_on_disk(&root));
        assert_eq!(fs::read(unrelated).unwrap(), b"keep");
    }
    #[tokio::test]
    #[ignore = "explicit official downloads into an owned persistent test directory"]
    async fn official_sensevoice_install_and_verify() {
        let parent = PathBuf::from(
            std::env::var_os("QT_NATIVE_FIXTURE_PARENT").expect("run check-native.mjs"),
        );
        let root = PathBuf::from(
            std::env::var_os("QT_LIVE_ASR_TEST_ROOT").expect("explicit owned test root"),
        );
        assert_eq!(root.parent(), Some(parent.as_path()));
        assert!(root
            .file_name()
            .unwrap()
            .to_string_lossy()
            .starts_with("qt-native-live-sensevoice-"));
        if !ready_on_disk(&root) {
            install_to(&root, &Arc::new(Cancel::default()), |n| {
                println!("ASSET_PROGRESS_BYTES={n}")
            })
            .await
            .unwrap();
        }
        assert!(ready_on_disk(&root));
        let receipt = read_receipt(&root).unwrap();
        for entry in receipt.files {
            let mut file = File::open(root.join(ffi::INSTALL_ROOT).join(entry.path)).unwrap();
            let mut hash = Context::new(&SHA256);
            let mut buf = [0u8; 65536];
            loop {
                let n = file.read(&mut buf).unwrap();
                if n == 0 {
                    break;
                }
                hash.update(&buf[..n]);
            }
            assert_eq!(hex(hash.finish().as_ref()), entry.sha256);
        }
        println!("VERIFIED_SENSEVOICE_ROOT={}", root.display());
    }
}
