//! 本地曲风识别模型（Discogs-EffNet 400 类，约 18 MB）与共享 `sherpa-onnx` 运行库管理。
//!
//! - 若实时字幕（SenseVoice）的固定版本 `sherpa-onnx-c-api` 运行库已安装，直接复用，避免重复下载。
//! - 若尚未安装实时字幕，本模块单独拉取平台 `sherpa-onnx` 运行库到模型目录的 `runtime/`，
//!   不强制下载 239 MB 字幕模型。
//! - 全部资产遵循固定版本、SHA-256 校验、`.part` 原子改名落盘与有界安全删除。

use base64::Engine as _;
use ring::digest::{Context, SHA256};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::fs::{self, File};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};
use tokio::io::AsyncWriteExt;

use crate::audio::live_subtitles::ffi as live_ffi;
use crate::audio::live_subtitles::install as live_install;
use crate::db::Database;

pub const STYLE_MODEL_DIR: &str = "style-discogs-effnet";
pub const STYLE_MODEL_ID: &str = "discogs-effnet";
pub const STYLE_MODEL_REVISION: &str = "99d4b0ef1fd5d798f2afe049285c7d551e768e07-slaney-v2";
pub const STYLE_MODEL_DOWNLOAD_URL: &str =
    "https://cnb.cool/canace/qt-uniappx/-/releases/download/Discogs-EffNet/discogs-effnet-bsdynamic-1.onnx";
pub const MODEL_FILE: &str = "discogs-effnet-bsdynamic-1.onnx";
const LEGACY_CED_MODEL_DIR: &str = "style-ced-tiny";
const LEGACY_CED_MODEL_FILE: &str = "model.int8.onnx";
const LEGACY_CED_LABELS_FILE: &str = "class_labels_indices.csv";
pub const LEGACY_CED_MODEL_ID: &str = "ced-tiny";
pub const LEGACY_CED_MODEL_REVISION: &str = "efe3a5cfad74e56598d855d055006903adc00e38";
const RUNTIME_SUBDIR: &str = "runtime";
const RUNTIME_RECEIPT: &str = "runtime-receipt.json";
pub const EVENT_PROGRESS: &str = "style-model-progress";

const MODEL_BYTES: u64 = 18_027_718;
const MODEL_SHA256_HEX: &str = "a280825b334797cf677939db8cd5762c0392aedd0ca6415dbc1cd083f045e43c";

fn model_download_urls() -> Vec<String> {
    vec![STYLE_MODEL_DOWNLOAD_URL.to_owned()]
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StyleModelStatus {
    pub installed: bool,
    pub runtime_ready: bool,
    pub model_loaded: bool,
    pub downloading: bool,
    pub progress_bytes: u64,
    pub total_bytes: u64,
    pub model_dir: String,
    pub model_id: String,
    pub model_version: String,
    pub error: Option<String>,
}

#[derive(Serialize, Deserialize)]
struct RuntimeFileReceipt {
    name: String,
    bytes: u64,
    sha256: String,
}

#[derive(Serialize, Deserialize)]
struct RuntimeReceipt {
    schema: u32,
    runtime_version: String,
    platform: String,
    package_sha256: String,
    files: Vec<RuntimeFileReceipt>,
}

pub fn style_model_dir(data_root: &Path) -> PathBuf {
    data_root.join(STYLE_MODEL_DIR)
}

pub fn model_path(data_root: &Path) -> PathBuf {
    style_model_dir(data_root).join(MODEL_FILE)
}

pub fn legacy_ced_model_paths(data_root: &Path) -> (PathBuf, PathBuf) {
    let dir = data_root.join(LEGACY_CED_MODEL_DIR);
    (
        dir.join(LEGACY_CED_MODEL_FILE),
        dir.join(LEGACY_CED_LABELS_FILE),
    )
}

fn standalone_runtime_dir(data_root: &Path) -> PathBuf {
    style_model_dir(data_root).join(RUNTIME_SUBDIR)
}

fn file_matches_size(path: &Path, expected: u64) -> bool {
    fs::symlink_metadata(path)
        .is_ok_and(|m| m.is_file() && !m.file_type().is_symlink() && m.len() == expected)
}

fn hash_file_sha256_hex(path: &Path) -> Result<String, String> {
    let mut file = File::open(path).map_err(|_| "模型或运行库文件无法读取")?;
    let mut ctx = Context::new(&SHA256);
    let mut buf = [0u8; 65536];
    loop {
        let read = file.read(&mut buf).map_err(|_| "模型或运行库文件读取失败")?;
        if read == 0 {
            break;
        }
        ctx.update(&buf[..read]);
    }
    Ok(hex(ctx.finish().as_ref()))
}

fn is_valid_sha256_hex(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|byte| byte.is_ascii_hexdigit())
}

fn file_matches_receipt(
    path: &Path,
    expected_bytes: u64,
    expected_sha256_hex: &str,
    verify_hash: bool,
) -> bool {
    if !file_matches_size(path, expected_bytes) {
        return false;
    }
    if !verify_hash {
        return true;
    }
    if !is_valid_sha256_hex(expected_sha256_hex) {
        return false;
    }
    hash_file_sha256_hex(path)
        .is_ok_and(|actual| actual.eq_ignore_ascii_case(expected_sha256_hex))
}

pub fn model_files_ready(data_root: &Path) -> bool {
    file_matches_size(&model_path(data_root), MODEL_BYTES)
}

pub fn model_files_verified(data_root: &Path) -> bool {
    file_matches_receipt(&model_path(data_root), MODEL_BYTES, MODEL_SHA256_HEX, true)
}

pub fn needs_install(
    data_root: &Path,
    live_root: Option<&Path>,
    db: Option<&Database>,
) -> bool {
    !model_files_verified(data_root)
        || resolve_runtime_library_inner(data_root, live_root, db, true).is_none()
}

pub fn legacy_ced_model_files_ready(data_root: &Path) -> bool {
    let (model, labels) = legacy_ced_model_paths(data_root);
    file_matches_size(&model, 6_133_417) && file_matches_size(&labels, 14_675)
}

fn standalone_runtime_ready(data_root: &Path, verify_hash: bool) -> Option<PathBuf> {
    let (rid, _bytes, pkg_hash, libs) = live_install::sherpa_runtime_asset_info().ok()?;
    let rt_dir = standalone_runtime_dir(data_root);
    let receipt_path = rt_dir.join(RUNTIME_RECEIPT);
    let raw = fs::read(&receipt_path).ok()?;
    let receipt: RuntimeReceipt = serde_json::from_slice(&raw).ok()?;
    if receipt.schema != 1
        || receipt.runtime_version != live_ffi::SHERPA_ONNX_VERSION
        || receipt.platform != rid
        || receipt.package_sha256 != pkg_hash
        || receipt.files.len() != libs.len()
    {
        return None;
    }
    let mut seen = HashSet::new();
    for item in &receipt.files {
        if !libs.contains(&item.name.as_str()) || !seen.insert(&item.name) {
            return None;
        }
        if !is_valid_sha256_hex(&item.sha256) {
            return None;
        }
        if !file_matches_receipt(&rt_dir.join(&item.name), item.bytes, &item.sha256, verify_hash) {
            return None;
        }
    }
    let c_api = rt_dir.join(c_api_lib_name());
    c_api.is_file().then_some(c_api)
}

pub fn c_api_lib_name() -> &'static str {
    if cfg!(target_os = "windows") {
        "sherpa-onnx-c-api.dll"
    } else if cfg!(target_os = "macos") {
        "libsherpa-onnx-c-api.dylib"
    } else {
        "libsherpa-onnx-c-api.so"
    }
}

pub fn onnxruntime_lib_name() -> &'static str {
    if cfg!(target_os = "windows") {
        "onnxruntime.dll"
    } else if cfg!(target_os = "macos") {
        "libonnxruntime.dylib"
    } else {
        "libonnxruntime.so"
    }
}

fn resolve_runtime_library_inner(
    data_root: &Path,
    live_root: Option<&Path>,
    db: Option<&Database>,
    verify_hash: bool,
) -> Option<PathBuf> {
    if let Some(live_lib) =
        live_install::find_verified_live_runtime(live_root.unwrap_or(data_root), db, verify_hash)
    {
        return Some(live_lib);
    }
    standalone_runtime_ready(data_root, verify_hash)
}

/// 查找当前可用的 `sherpa-onnx-c-api` 运行库：优先复用实时字幕已安装的运行库，其次查独立运行库。
pub fn resolve_runtime_library(
    data_root: &Path,
    live_root: Option<&Path>,
    db: Option<&Database>,
) -> Option<PathBuf> {
    resolve_runtime_library_inner(data_root, live_root, db, false)
}

/// Discogs-EffNet 使用同目录中的 ONNX Runtime C API 库（加载前强制校验 SHA-256）。
pub fn resolve_onnx_runtime_library(
    data_root: &Path,
    live_root: Option<&Path>,
    db: Option<&Database>,
) -> Option<PathBuf> {
    let sherpa_library = resolve_runtime_library_inner(data_root, live_root, db, true)?;
    let ort_library = sherpa_library.with_file_name(onnxruntime_lib_name());
    ort_library.is_file().then_some(ort_library)
}

pub fn status_on_disk(
    data_root: &Path,
    live_root: Option<&Path>,
    db: Option<&Database>,
) -> StyleModelStatus {
    let installed = model_files_ready(data_root);
    let runtime_ready = resolve_runtime_library(data_root, live_root, db).is_some();
    let model_loaded =
        installed && runtime_ready && super::session::is_model_loaded(&model_path(data_root));
    StyleModelStatus {
        installed,
        runtime_ready,
        model_loaded,
        downloading: false,
        progress_bytes: if installed && runtime_ready {
            MODEL_BYTES
        } else {
            0
        },
        total_bytes: MODEL_BYTES,
        model_dir: style_model_dir(data_root).to_string_lossy().into_owned(),
        model_id: STYLE_MODEL_ID.to_owned(),
        model_version: STYLE_MODEL_REVISION.to_owned(),
        error: None,
    }
}

#[derive(Default)]
struct Cancel {
    flag: AtomicBool,
    notify: tokio::sync::Notify,
}

impl Cancel {
    fn cancel(&self) {
        self.flag.store(true, Ordering::SeqCst);
        self.notify.notify_one();
    }
    fn check(&self) -> Result<(), String> {
        if self.flag.load(Ordering::SeqCst) {
            Err("已取消曲风模型下载".into())
        } else {
            Ok(())
        }
    }
    async fn wait(&self) {
        loop {
            let n = self.notify.notified();
            if self.flag.load(Ordering::SeqCst) {
                return;
            }
            n.await;
        }
    }
}

struct DownloadJob {
    id: u64,
    cancel: Arc<Cancel>,
    status: StyleModelStatus,
}

fn job_slot() -> &'static Mutex<Option<DownloadJob>> {
    static SLOT: OnceLock<Mutex<Option<DownloadJob>>> = OnceLock::new();
    SLOT.get_or_init(|| Mutex::new(None))
}

pub fn current_status(
    data_root: &Path,
    live_root: Option<&Path>,
    db: Option<&Database>,
) -> StyleModelStatus {
    let guard = job_slot().lock().unwrap_or_else(|p| p.into_inner());
    if let Some(j) = guard.as_ref().filter(|j| j.status.downloading) {
        return j.status.clone();
    }
    status_on_disk(data_root, live_root, db)
}

pub fn is_downloading() -> bool {
    job_slot()
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .as_ref()
        .is_some_and(|j| j.status.downloading)
}

pub fn cancel_download() {
    let cancel = job_slot()
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .as_ref()
        .filter(|j| j.status.downloading)
        .map(|j| j.cancel.clone());
    if let Some(c) = cancel {
        c.cancel();
    }
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

async fn download_verified_file(
    urls: &[String],
    dest: &Path,
    expected_bytes: u64,
    expected_sha256_hex: Option<&str>,
    expected_sha256_b64: Option<&str>,
    cancel: &Cancel,
    progress: &impl Fn(u64),
) -> Result<(), String> {
    let part = dest.with_extension("part");
    let mut last_err = "下载地址为空".to_owned();
    for url in urls {
        cancel.check()?;
        crate::net_guard::ensure_public_http_url(url)?;
        let client = crate::net_config::configure(reqwest::Client::builder())
            .connect_timeout(Duration::from_secs(20))
            .timeout(Duration::from_secs(900))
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
            .map_err(|_| "下载客户端初始化失败")?;

        let attempt = async {
            let mut resp = client
                .get(url)
                .send()
                .await
                .map_err(|_| "连接曲风模型下载源失败")?;
            if !resp.status().is_success() {
                return Err(format!("下载返回 HTTP {}", resp.status().as_u16()));
            }
            if resp.content_length().is_some_and(|n| n != expected_bytes) {
                return Err("下载文件大小与固定版本清单不符".into());
            }
            if part.exists() {
                let _ = tokio::fs::remove_file(&part).await;
            }
            let mut file = tokio::fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&part)
                .await
                .map_err(|_| "临时下载文件创建失败")?;
            let mut ctx = Context::new(&SHA256);
            let mut received = 0u64;
            let mut last_tick = Instant::now();
            while let Some(chunk) = resp.chunk().await.map_err(|_| "下载中断，请重试")? {
                cancel.check()?;
                received += chunk.len() as u64;
                if received > expected_bytes {
                    return Err("下载超过固定版本大小上限".into());
                }
                file.write_all(&chunk)
                    .await
                    .map_err(|_| "文件写入失败，请检查磁盘空间")?;
                ctx.update(&chunk);
                if last_tick.elapsed() >= Duration::from_millis(120) {
                    progress(received);
                    last_tick = Instant::now();
                }
            }
            if received != expected_bytes {
                return Err("下载字节数不完整".into());
            }
            let digest = ctx.finish();
            if let Some(want_hex) = expected_sha256_hex
                && hex(digest.as_ref()) != want_hex
            {
                return Err("SHA-256 校验失败".into());
            }
            if let Some(want_b64) = expected_sha256_b64 {
                let got_b64 = base64::engine::general_purpose::STANDARD.encode(digest.as_ref());
                if got_b64 != want_b64 {
                    return Err("SHA-256 校验失败".into());
                }
            }
            file.sync_all().await.map_err(|_| "文件落盘失败")?;
            progress(received);
            Ok(())
        };

        let res = tokio::select! {
            v = attempt => v,
            _ = cancel.wait() => Err("已取消曲风模型下载".into()),
        };
        match res {
            Ok(()) => {
                cancel.check()?;
                if dest.exists() {
                    let _ = tokio::fs::remove_file(dest).await;
                }
                tokio::fs::rename(&part, dest)
                    .await
                    .map_err(|_| "下载文件原子落盘失败")?;
                return Ok(());
            }
            Err(e) => {
                let _ = tokio::fs::remove_file(&part).await;
                cancel.check()?;
                log::warn!("[style_analysis] 下载源尝试失败（{url}）：{e}");
                last_err = e;
            }
        }
    }
    if urls.len() > 1 {
        Err(format!("曲风模型下载失败（已重试所有镜像）：{last_err}"))
    } else {
        Err(format!("曲风模型下载失败：{last_err}"))
    }
}

fn extract_standalone_runtime(
    archive: &Path,
    dest_dir: &Path,
    rid: &str,
    pkg_hash: &str,
    libs: &[&str],
    cancel: &Cancel,
) -> Result<(), String> {
    let mut zip = zip::ZipArchive::new(File::open(archive).map_err(|_| "运行库包无法读取")?)
        .map_err(|_| "运行库包格式无效")?;
    if zip.len() > 128 {
        return Err("运行库压缩包条目过多".into());
    }
    fs::create_dir_all(dest_dir).map_err(|_| "运行库目录创建失败")?;
    let prefix = format!("runtimes/{rid}/native/");
    let mut found = HashSet::new();
    let mut receipts = Vec::new();
    for i in 0..zip.len() {
        cancel.check()?;
        let mut item = zip.by_index(i).map_err(|_| "运行库条目读取失败")?;
        let name = item
            .name()
            .map_err(|_| "运行库条目名解码失败")?
            .into_owned();
        if name.contains('\\')
            || name.contains(':')
            || name.split('/').any(|s| s == ".." || s == ".")
            || item.enclosed_name().is_none()
        {
            return Err("运行库路径校验失败".into());
        }
        if item.is_dir() {
            continue;
        }
        let Some(base) = name.strip_prefix(&prefix) else {
            continue;
        };
        if !libs.contains(&base) || !found.insert(base.to_owned()) {
            continue;
        }
        let out_path = dest_dir.join(base);
        if out_path.exists() {
            let _ = fs::remove_file(&out_path);
        }
        let mut out_file = File::create(&out_path).map_err(|_| "运行库文件创建失败")?;
        let mut ctx = Context::new(&SHA256);
        let mut total = 0u64;
        let mut buf = [0u8; 65_536];
        loop {
            cancel.check()?;
            let n = item.read(&mut buf).map_err(|_| "运行库解压失败")?;
            if n == 0 {
                break;
            }
            total += n as u64;
            if total > 64 * 1024 * 1024 {
                return Err("运行库文件过大".into());
            }
            out_file
                .write_all(&buf[..n])
                .map_err(|_| "运行库写入失败")?;
            ctx.update(&buf[..n]);
        }
        out_file.sync_all().map_err(|_| "运行库保存失败")?;
        receipts.push(RuntimeFileReceipt {
            name: base.to_owned(),
            bytes: total,
            sha256: hex(ctx.finish().as_ref()),
        });
    }
    if receipts.len() != libs.len() {
        return Err("运行库解压不完整".into());
    }
    let receipt = RuntimeReceipt {
        schema: 1,
        runtime_version: live_ffi::SHERPA_ONNX_VERSION.to_owned(),
        platform: rid.to_owned(),
        package_sha256: pkg_hash.to_owned(),
        files: receipts,
    };
    let data = serde_json::to_vec(&receipt).map_err(|_| "运行库凭据序列化失败")?;
    fs::write(dest_dir.join(RUNTIME_RECEIPT), data).map_err(|_| "运行库凭据写入失败")?;
    Ok(())
}

/// 下载并安装 Discogs-EffNet 曲风模型（如无可用 sherpa-onnx 运行库，一并自动拉取平台运行库）。
pub async fn install_model(
    app: &AppHandle,
    data_root: PathBuf,
    live_root: Option<PathBuf>,
    db: Option<Arc<Database>>,
) -> Result<StyleModelStatus, String> {
    let need_runtime =
        resolve_runtime_library_inner(&data_root, live_root.as_deref(), db.as_deref(), true)
            .is_none();
    let need_model = !model_files_verified(&data_root);
    let runtime_info = if need_runtime {
        Some(live_install::sherpa_runtime_asset_info()?)
    } else {
        None
    };
    let total_bytes = MODEL_BYTES + runtime_info.map(|r| r.1).unwrap_or(0);

    let id = fastrand::u64(..);
    let cancel = Arc::new(Cancel::default());
    let initial = {
        let mut guard = job_slot().lock().unwrap_or_else(|p| p.into_inner());
        if let Some(cur) = guard.as_ref().filter(|j| j.status.downloading) {
            return Ok(cur.status.clone());
        }
        let mut st = status_on_disk(&data_root, live_root.as_deref(), db.as_deref());
        if !need_model && !need_runtime && st.installed && st.runtime_ready {
            return Ok(st);
        }
        st.model_loaded = false;
        st.downloading = true;
        st.progress_bytes = 0;
        st.total_bytes = total_bytes;
        st.error = None;
        *guard = Some(DownloadJob {
            id,
            cancel: cancel.clone(),
            status: st.clone(),
        });
        st
    };
    let _ = app.emit(EVENT_PROGRESS, &initial);

    let report = |done_bytes: u64| {
        let snapshot = {
            let mut guard = job_slot().lock().unwrap_or_else(|p| p.into_inner());
            let Some(cur) = guard.as_mut().filter(|j| j.id == id) else {
                return;
            };
            cur.status.progress_bytes = done_bytes.min(cur.status.total_bytes);
            cur.status.clone()
        };
        let _ = app.emit(EVENT_PROGRESS, snapshot);
    };

    let work: Result<(), String> = async {
        let dir = style_model_dir(&data_root);
        tokio::fs::create_dir_all(&dir)
            .await
            .map_err(|_| "曲风模型目录创建失败")?;

        let mut base_done = 0u64;
        let model_path = model_path(&data_root);

        if !model_files_verified(&data_root) {
            let urls = model_download_urls();
            download_verified_file(
                &urls,
                &model_path,
                MODEL_BYTES,
                Some(MODEL_SHA256_HEX),
                None,
                &cancel,
                &|b| report(base_done + b),
            )
            .await?;
        }
        base_done += MODEL_BYTES;
        report(base_done);

        if let Some((rid, rt_bytes, rt_hash, rt_libs)) = runtime_info {
            let urls = live_install::sherpa_runtime_urls(rid);
            let archive = dir.join("runtime.nupkg");
            download_verified_file(
                &urls,
                &archive,
                rt_bytes,
                Some(rt_hash),
                None,
                &cancel,
                &|b| report(base_done + b),
            )
            .await?;
            let rt_dir = standalone_runtime_dir(&data_root);
            let archive_clone = archive.clone();
            let cancel_clone = cancel.clone();
            let extract_res = tokio::task::spawn_blocking(move || {
                extract_standalone_runtime(
                    &archive_clone,
                    &rt_dir,
                    rid,
                    rt_hash,
                    rt_libs,
                    &cancel_clone,
                )
            })
            .await
            .map_err(|_| "运行库解压任务异常")?;
            let _ = tokio::fs::remove_file(&archive).await;
            extract_res?;
            base_done += rt_bytes;
            report(base_done);
        }
        Ok(())
    }
    .await;

    let final_status = {
        let mut guard = job_slot().lock().unwrap_or_else(|p| p.into_inner());
        let mut st = status_on_disk(&data_root, live_root.as_deref(), db.as_deref());
        st.total_bytes = total_bytes;
        if work.is_ok() {
            st.progress_bytes = total_bytes;
        } else {
            st.error = work.as_ref().err().cloned();
        }
        *guard = None;
        st
    };
    let _ = app.emit(EVENT_PROGRESS, &final_status);
    work.map(|()| final_status)
}

/// 有界安全删除曲风模型与独立运行库文件（绝不触碰实时字幕的资产目录）。
pub fn delete_model(
    data_root: &Path,
    live_root: Option<&Path>,
    db: Option<&Database>,
    analysis_active: bool,
) -> Result<StyleModelStatus, String> {
    if is_downloading() {
        return Err("曲风模型正在下载中，请先取消后再删除".into());
    }
    if analysis_active {
        return Err("正在进行曲风识别，请稍后再删除模型".into());
    }
    let dir = style_model_dir(data_root);
    for name in [
        MODEL_FILE,
        "runtime.nupkg",
        "discogs-effnet-bsdynamic-1.part",
    ] {
        let p = dir.join(name);
        if p.exists() {
            let _ = fs::remove_file(p);
        }
    }
    let rt_dir = standalone_runtime_dir(data_root);
    for name in [
        RUNTIME_RECEIPT,
        "onnxruntime.dll",
        "sherpa-onnx-c-api.dll",
        "libonnxruntime.so",
        "libsherpa-onnx-c-api.so",
        "libonnxruntime.dylib",
        "libonnxruntime.1.17.1.dylib",
        "libsherpa-onnx-c-api.dylib",
    ] {
        let p = rt_dir.join(name);
        if p.exists() {
            let _ = fs::remove_file(p);
        }
    }
    let _ = fs::remove_dir(&rt_dir);
    let _ = fs::remove_dir(&dir);
    Ok(status_on_disk(data_root, live_root, db))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_root(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "qt-style-model-{tag}-{:016x}",
            fastrand::u64(..)
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    #[ignore = "explicit Discogs-EffNet model and verified live subtitle runtime required"]
    fn discogs_inference_with_shared_runtime() {
        let root = PathBuf::from(std::env::var_os("QT_LIVE_ASR_TEST_ROOT").unwrap());
        assert!(model_files_verified(&root));
        let library = resolve_onnx_runtime_library(&root, None, None).unwrap();
        let model = super::super::discogs::DiscogsModel::load(&library, &model_path(&root)).unwrap();
        let signal: Vec<f32> = (0..48_000)
            .map(|i| (i as f32 * std::f32::consts::TAU * 440.0 / 16_000.0).sin() * 0.25)
            .collect();
        let labels = model.infer(&signal).unwrap();
        assert!(!labels.is_empty());
        assert!(labels.iter().all(|label| label.prob.is_finite() && !label.name.is_empty()));
        assert!(labels.windows(2).all(|pair| pair[0].prob >= pair[1].prob));
    }

    #[test]
    fn standalone_runtime_verification_rejects_same_size_tampered_library() {
        let Ok((rid, _bytes, pkg_hash, libs)) = live_install::sherpa_runtime_asset_info() else {
            return;
        };
        let root = temp_root("tamper");
        let rt_dir = standalone_runtime_dir(&root);
        fs::create_dir_all(&rt_dir).unwrap();
        let mut receipts = Vec::new();
        for &name in libs {
            let content = format!("original-runtime-{name}");
            let file_path = rt_dir.join(name);
            fs::write(&file_path, content.as_bytes()).unwrap();
            receipts.push(RuntimeFileReceipt {
                name: name.to_owned(),
                bytes: content.len() as u64,
                sha256: hash_file_sha256_hex(&file_path).unwrap(),
            });
        }
        let receipt = RuntimeReceipt {
            schema: 1,
            runtime_version: live_ffi::SHERPA_ONNX_VERSION.to_owned(),
            platform: rid.to_owned(),
            package_sha256: pkg_hash.to_owned(),
            files: receipts,
        };
        fs::write(
            rt_dir.join(RUNTIME_RECEIPT),
            serde_json::to_vec(&receipt).unwrap(),
        )
        .unwrap();

        assert!(standalone_runtime_ready(&root, true).is_some());
        assert!(resolve_onnx_runtime_library(&root, None, None).is_some());

        let ort_path = rt_dir.join(onnxruntime_lib_name());
        let original = fs::read(&ort_path).unwrap();
        let mut tampered = original.clone();
        tampered[0] ^= 0xff;
        assert_eq!(tampered.len(), original.len());
        fs::write(&ort_path, &tampered).unwrap();

        assert!(standalone_runtime_ready(&root, false).is_some());
        assert!(standalone_runtime_ready(&root, true).is_none());
        assert!(resolve_onnx_runtime_library(&root, None, None).is_none());

        let mut duplicate = receipt;
        duplicate.files[1].name = duplicate.files[0].name.clone();
        fs::write(rt_dir.join(RUNTIME_RECEIPT), serde_json::to_vec(&duplicate).unwrap()).unwrap();
        assert!(standalone_runtime_ready(&root, false).is_none());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn model_download_urls_use_cnb_release_url() {
        let urls = model_download_urls();
        assert_eq!(urls, vec![STYLE_MODEL_DOWNLOAD_URL.to_owned()]);
        for url in &urls {
            assert!(crate::net_guard::ensure_public_http_url(url).is_ok());
        }
    }

    #[test]
    fn needs_install_detects_missing_or_invalid_model() {
        let root = temp_root("needs-install");
        assert!(needs_install(&root, None, None));

        let model_dir = style_model_dir(&root);
        fs::create_dir_all(&model_dir).unwrap();
        fs::write(model_path(&root), b"corrupted-model").unwrap();
        assert!(needs_install(&root, None, None));

        let _ = fs::remove_dir_all(&root);
    }
}
