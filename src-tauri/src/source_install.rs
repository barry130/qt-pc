//! Platform plugin store. Only the state pointer is mutable. A complete artifact is
//! verified before staging, before commit and again before the engine evaluates it.
mod compat;
mod grant;
mod legacy;
mod offline;

use std::collections::{BTreeMap, BTreeSet, HashSet};
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_dialog::DialogExt;

use crate::app_config::{HOST_API_VERSION, PLATFORM_CODE};
use crate::commands::{read_source_body, source_builtin_manual_client, source_request_error};
use crate::credential_store::PlatformCredentialStore;
use crate::{AppState, net_guard};

const MAX_SIZE: usize = 4 * 1024 * 1024;
const MAX_MANIFEST: usize = 64 * 1024;
const LIMIT: usize = 64;
const HEADER: &str = "/*__QT_PLUGIN__";
const RESERVED: [&str; 8] = ["wyy", "qq", "kw", "kg", "bili", "migu", "bd", "qs"];
static WRITE_LOCK: Mutex<()> = Mutex::new(());
static PREVIEWS: Mutex<Vec<Preview>> = Mutex::new(Vec::new());

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Version {
    manifest: Value,
    sha256: String,
    source_url: Option<String>,
    #[serde(default)]
    encrypted: bool,
    #[serde(skip)]
    key: Option<compat::SessionKey>,
    #[serde(default)]
    managed: bool,
    #[serde(default)]
    paused: bool,
    #[serde(skip)]
    pending_grant: Option<grant::Grant>,
}

impl Version {
    fn id(&self) -> &str {
        self.manifest["id"].as_str().unwrap_or_default()
    }
    fn platform(&self) -> &str {
        self.manifest["platform"].as_str().unwrap_or_default()
    }
    fn code(&self) -> u64 {
        self.manifest["versionCode"].as_u64().unwrap_or_default()
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Slot {
    #[serde(flatten)]
    active: Version,
    previous: Option<Version>,
    enabled: bool,
    pinned: bool,
    #[serde(default)]
    error: Option<String>,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Store {
    schema: u8,
    revision: u64,
    plugins: Vec<Slot>,
    routes: BTreeMap<String, Value>,
    repositories: Vec<String>,
    #[serde(default)]
    migrated: bool,
    // Survives a partial migration and later manual removal of an imported plugin.
    #[serde(default)]
    legacy_handled: BTreeSet<String>,
    #[serde(default)]
    revoked_versions: Revocations,
}

impl Default for Store {
    fn default() -> Self {
        Self {
            schema: 4, revision: 0, plugins: Vec::new(),
            routes: BTreeMap::new(), repositories: Vec::new(), migrated: false,
            legacy_handled: BTreeSet::new(), revoked_versions: Revocations::new(),
        }
    }
}

struct Preview {
    token: String,
    created: Instant,
    revision: u64,
    version: Version,
    contents: String,
    expected: Option<String>,
    replaces_revoked: Option<u64>,
}

type Revocations = BTreeMap<String, BTreeSet<u64>>;

fn is_revoked(revoked: &Revocations, version: &Version) -> bool {
    version.manifest["format"] == "script"
        && revoked.get(version.id()).is_some_and(|codes| codes.contains(&version.code()))
}

fn catalog_revocations(catalog: &Value) -> Result<Revocations, String> {
    if catalog["revokedVersions"].is_null() { return Ok(Revocations::new()); }
    let revoked: Revocations = serde_json::from_value(catalog["revokedVersions"].clone())
        .map_err(|_| "官方插件撤销记录无效")?;
    if revoked.len() > 128 || revoked.iter().any(|(id, codes)| {
        !id.strip_prefix("quietmusic.").is_some_and(valid_platform)
            || codes.len() > 4096 || codes.iter().any(|n| *n == 0 || *n > 9_007_199_254_740_991)
    }) {
        return Err("官方插件撤销记录无效".into());
    }
    Ok(revoked)
}

async fn record_revocations(app: &AppHandle, revoked: Revocations) -> Result<bool, String> {
    if revoked.is_empty() { return Ok(false); }
    let handle = app.clone();
    tauri::async_runtime::spawn_blocking(move || revoke(&handle, revoked))
        .await.map_err(|_| "更新插件撤销状态失败")?
}

fn revoke(app: &AppHandle, revoked: Revocations) -> Result<bool, String> {
    let dir = root(app);
    let revision = {
        let _lock = WRITE_LOCK.lock().map_err(|_| "插件存储忙")?;
        let mut store = state_at(&dir)?;
        let kept = grant::retained(&store);
        let mut changed = false;
        for (id, codes) in revoked {
            let local = store.revoked_versions.entry(id).or_default();
            let len = local.len();
            local.extend(codes);
            changed |= len != local.len();
        }
        if !changed { return Ok(false); }
        persist(&dir, &mut store)?;
        grant::commit(kept, &mut store, &PlatformCredentialStore);
        compat::commit(&store.plugins);
        store.revision
    };
    publish(app, revision);
    Ok(true)
}

// A signed but obsolete artifact is insufficient. Check the replacement against a
// fresh first-party response for this system, app version and account.
fn verify_recovery(catalog: &Value, preview: &Preview) -> Result<(), String> {
    let version = &preview.version;
    let Some(old) = preview.replaces_revoked else { return Ok(()); };
    let revoked = catalog_revocations(catalog)?;
    let approved = catalog["plugins"].as_array().is_some_and(|rows| rows.iter().any(|row| {
        row["id"] == version.id() && row["platform"] == version.platform()
            && row["format"] == "script" && row["versionCode"] == version.code()
            && row["sha256"] == version.sha256 && row["size"] == preview.contents.len()
            && row["url"].as_str().is_some_and(|url| Some(url) == version.source_url.as_deref())
    }));
    if !approved || is_revoked(&revoked, version)
        || !revoked.get(version.id()).is_some_and(|versions| versions.contains(&old)) {
        return Err("官方恢复版本已变化，请重新检查更新".into());
    }
    Ok(())
}

fn root(app: &AppHandle) -> PathBuf {
    crate::app_paths::data_root(app).join("source-plugins")
}

fn valid_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 80 && id.as_bytes()[0].is_ascii_alphanumeric()
        && !matches!(id, "constructor" | "prototype" | "__proto__")
        && id.bytes().all(|c| c.is_ascii_alphanumeric() || b"_.:-".contains(&c))
}

fn valid_platform(id: &str) -> bool {
    valid_id(id) && !matches!(id, "local" | "podcast" | "broadcast" | "all" | "aggregate" | "download" | "file")
        && id.len() <= 32 && id.as_bytes()[0].is_ascii_lowercase()
        && id.bytes().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, b'_' | b'-'))
}

fn digest(bytes: &[u8]) -> String {
    use std::fmt::Write as _;
    let mut out = String::with_capacity(64);
    for byte in ring::digest::digest(&ring::digest::SHA256, bytes).as_ref() {
        write!(out, "{byte:02x}").expect("infallible string formatting");
    }
    out
}

fn file_path(dir: &Path, hash: &str) -> Result<PathBuf, String> {
    if hash.len() != 64 || !hash.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err("插件摘要无效".into());
    }
    Ok(dir.join(format!("{hash}.qtplugin")))
}

fn read_text(path: &Path, max: usize) -> Result<String, String> {
    let file = fs::File::open(path).map_err(|e| format!("无法打开插件文件：{e}"))?;
    if !file.metadata().map_err(|e| e.to_string())?.is_file() {
        return Err("请选择常规文件".into());
    }
    let mut bytes = Vec::new();
    file.take(max as u64 + 1).read_to_end(&mut bytes).map_err(|e| e.to_string())?;
    if bytes.len() > max { return Err("插件文件过大".into()); }
    String::from_utf8(bytes).map_err(|_| "插件必须使用 UTF-8 编码".into())
}

fn save_atomic(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let dir = path.parent().ok_or("无效的插件路径")?;
    fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let mut file = tempfile::NamedTempFile::new_in(dir).map_err(|e| e.to_string())?;
    file.write_all(bytes).map_err(|e| e.to_string())?;
    file.as_file().sync_all().map_err(|e| e.to_string())?;
    file.persist(path).map_err(|e| e.to_string())?;
    Ok(())
}

fn checked_url(value: &str) -> Result<tauri::Url, String> {
    let url = net_guard::ensure_public_http_url(value)?;
    if url.scheme() != "https" || !url.username().is_empty() || url.password().is_some()
        || url.fragment().is_some() || value.len() > 4096 {
        return Err("请填写不含用户信息和片段的公网 HTTPS 地址".into());
    }
    Ok(url)
}

fn validate_endpoint(rule: &Value, domains: Option<&[Value]>) -> Result<(), String> {
    let raw = rule["url"].as_str().ok_or("缺少接口地址")?;
    let url = checked_url(raw)?;
    let host = url.host_str().ok_or("缺少接口域名")?;
    let allowed = ["url", "method", "body", "qualityMap", "path", "fields"];
    if host.contains(['{', '}']) || !host.contains('.') || url.port().is_some()
        || host.parse::<std::net::IpAddr>().is_ok()
        || domains.is_some_and(|items| !items.iter().any(|v| v == host))
        || !matches!(rule["method"].as_str(), None | Some("GET" | "POST"))
        || rule.as_object().is_none_or(|obj| obj.keys().any(|key| !allowed.contains(&key.as_str())))
        || (!rule["body"].is_null() && (rule["method"] != "POST" || !rule["body"].is_object())) {
        return Err("HTTP 声明仅允许授权域名上的匿名 GET 或 POST 请求".into());
    }
    Ok(())
}

fn check_line(line: &Value, http: bool, domains: Option<&[Value]>) -> Result<(), String> {
    let id = line["id"].as_str().unwrap_or_default();
    if !valid_id(id) || line["name"].as_str().is_none_or(|s| s.trim().is_empty() || s.chars().count() > 128)
        || line["qualities"].as_array().is_none_or(|list| list.is_empty() || list.len() > 32
            || list.iter().any(|item| !valid_id(item.as_str().unwrap_or_default()))) {
        return Err("线路标识、名称或音质无效".into());
    }
    if http {
        if id.starts_with("official:") || line["requiresLogin"] == true
            || line["kind"].as_str().is_some_and(|kind| kind != "http") {
            return Err("自定义线路只能匿名访问".into());
        }
        validate_endpoint(&line["request"], domains)?;
    }
    Ok(())
}

fn parse(contents: &str) -> Result<Value, String> {
    if contents.len() > MAX_SIZE { return Err("插件不能超过 4 MiB".into()); }
    let script = contents.starts_with(HEADER);
    let header = if script {
        crate::pack_signature::verify_official_signature(contents)?;
        contents.lines().next().and_then(|s| s.strip_prefix(HEADER))
            .and_then(|s| s.strip_suffix("*/")).ok_or("插件首行清单损坏")?
    } else { contents.trim_start_matches('\u{feff}') };
    if header.len() > MAX_MANIFEST { return Err("插件清单不能超过 64 KiB".into()); }
    let meta: Value = serde_json::from_str(header).map_err(|_| "请选择 API 2 平台插件文件")?;
    let id = meta["id"].as_str().unwrap_or_default();
    let platform = meta["platform"].as_str().unwrap_or_default();
    if !valid_id(id) || !valid_platform(platform)
        || meta["apiVersion"] != HOST_API_VERSION
        || meta["versionCode"].as_u64().is_none_or(|n| n == 0 || n > 9_007_199_254_740_991)
        || ["versionName", "name"].iter().any(|key| meta[key].as_str()
            .is_none_or(|v| v.trim().is_empty() || v.chars().count() > 128)) {
        return Err("平台插件清单、版本或宿主接口不兼容".into());
    }
    if !meta["systems"].as_array().is_some_and(|items| items.iter().any(|v| v == PLATFORM_CODE)) {
        return Err("此插件不支持当前操作系统".into());
    }
    let mut domains = None;
    if script {
        if meta["format"] != "script" || id != format!("quietmusic.{platform}") {
            return Err("官方插件身份与签名不匹配".into());
        }
    } else {
        if meta["format"] != "http" || id.to_ascii_lowercase().starts_with("quietmusic.")
            || RESERVED.contains(&platform) || !meta["auth"].is_null()
            || meta["permissions"] != json!(["network"]) {
            return Err("第三方插件只能使用独立平台和匿名 HTTP 接口".into());
        }
        let hosts = meta["domains"].as_array().ok_or("未声明域名")?;
        if hosts.is_empty() || hosts.len() > 20 { return Err("授权域名列表无效".into()); }
        domains = Some(hosts.as_slice());
        if let Some(entries) = meta["data"].as_object() {
            for (entry, rule) in entries {
                if !matches!(entry.as_str(), "search" | "lyric" | "cover") {
                    return Err("不支持的 HTTP 数据接口".into());
                }
                validate_endpoint(rule, domains)?;
            }
        }
    }
    let lines = meta["lines"].as_array().ok_or("缺少线路清单")?;
    if lines.len() > LIMIT || (lines.is_empty() && meta["data"].as_object().is_none_or(|data| data.is_empty())) {
        return Err("请声明数据能力或播放线路".into());
    }
    let mut seen = HashSet::new();
    for line in lines {
        check_line(line, !script, domains)?;
        if !seen.insert(line["id"].as_str()) { return Err("插件线路标识重复".into()); }
    }
    Ok(meta)
}

fn verify(dir: &Path, version: &Version) -> Result<String, String> {
    let contents = read_text(&file_path(dir, &version.sha256)?, MAX_SIZE)?;
    compat::checked(version, contents)
}

fn state_at(dir: &Path) -> Result<Store, String> {
    let path = dir.join("state.json");
    if !path.exists() { return Ok(Store::default()); }
    let text = read_text(&path, 16 * MAX_SIZE)?;
    let mut store: Store = serde_json::from_str(&text).map_err(|_| "插件设置无法解析，请检查本地文件")?;
    if store.schema != 4 || store.plugins.len() > LIMIT {
        return Err("插件设置版本不兼容".into());
    }
    compat::restore(&mut store.plugins);
    Ok(store)
}

fn persist(dir: &Path, store: &mut Store) -> Result<(), String> {
    store.revision = store.revision.checked_add(1).ok_or("插件版本计数超限")?;
    let bytes = serde_json::to_vec(store).map_err(|e| e.to_string())?;
    if bytes.len() > 16 * MAX_SIZE { return Err("插件设置过大".into()); }
    save_atomic(&dir.join("state.json"), &bytes)
}

fn publish(app: &AppHandle, revision: u64) {
    let state = app.state::<AppState>();
    state.url_cache.clear();
    state.engine.send(crate::audio::engine::AudioCmd::SourcePolicyChanged);
    let _ = app.emit("source-plugins-changed", revision);
}

async fn update(
    app: AppHandle,
    change: impl FnOnce(&mut Store, &Path) -> Result<(), String> + Send + 'static,
) -> Result<u64, String> {
    tauri::async_runtime::spawn_blocking(move || write_change(&app, change))
        .await.map_err(|_| "更新插件存储失败")?
}

fn write_change(app: &AppHandle, change: impl FnOnce(&mut Store, &Path) -> Result<(), String>) -> Result<u64, String> {
    let dir = root(app);
    let revision = {
        let _lock = WRITE_LOCK.lock().map_err(|_| "插件存储忙")?;
        let mut store = state_at(&dir)?;
        let old_files: HashSet<_> = store.plugins.iter().flat_map(|s| std::iter::once(&s.active)
            .chain(&s.previous)).map(|v| v.sha256.clone()).collect();
        let kept = grant::retained(&store);
        change(&mut store, &dir)?;
        persist(&dir, &mut store)?;
        grant::commit(kept, &mut store, &PlatformCredentialStore);
        compat::commit(&store.plugins);
        for hash in old_files {
            if !store.plugins.iter().any(|s| s.active.sha256 == hash ||
                s.previous.as_ref().is_some_and(|v| v.sha256 == hash))
                && let Ok(path) = file_path(&dir, &hash)
            {
                let _ = fs::remove_file(path);
            }
        }
        store.revision
    };
    publish(app, revision);
    Ok(revision)
}

fn install(dir: &Path, store: &mut Store, preview: &Preview) -> Result<(), String> {
    // A pin or a settings change advances the revision without changing the file.
    if store.revision != preview.revision {
        return Err("插件配置已变动，请重新预览".into());
    }
    let version = &preview.version;
    compat::checked(version, preview.contents.clone())?;
    if store.plugins.iter().any(|s| s.active.platform() == version.platform() && s.active.id() != version.id()) {
        return Err("已有其他插件负责这个平台".into());
    }
    if is_revoked(&store.revoked_versions, version) {
        return Err("该插件版本已撤销".into());
    }
    let existing = store.plugins.iter_mut().find(|s| s.active.id() == version.id());
    if existing.as_ref().map(|s| &s.active.sha256) != preview.expected.as_ref() {
        return Err("插件已变动，请重新预览".into());
    }
    if let Some(slot) = existing {
        if slot.active.platform() != version.platform() || slot.active.manifest["format"] != version.manifest["format"] {
            return Err("更新不能更改平台或插件类型".into());
        }
        let revoked = is_revoked(&store.revoked_versions, &slot.active);
        let recovery = revoked && preview.replaces_revoked == Some(slot.active.code());
        if (version.code() < slot.active.code() && !recovery) ||
            (version.code() == slot.active.code() && version.sha256 != slot.active.sha256
                && !compat::external(&version.manifest)) {
            return Err("更新必须递增插件版本号，请使用回退功能切换上一版".into());
        }
        if version.sha256 != slot.active.sha256 {
            let old = std::mem::replace(&mut slot.active, version.clone());
            if !revoked {
                slot.previous = Some(old);
            } else if slot.previous.as_ref().is_some_and(|v| v.sha256 == version.sha256 || is_revoked(&store.revoked_versions, v)) {
                slot.previous = None;
            }
        } else {
            slot.active.source_url.clone_from(&version.source_url);
            slot.active.key.clone_from(&version.key);
            slot.active.pending_grant.clone_from(&version.pending_grant);
            slot.active.managed = version.managed;
            slot.active.paused = version.paused;
        }
        slot.error = None;
    } else {
        if store.plugins.len() >= LIMIT { return Err("最多安装 64 个平台插件".into()); }
        store.plugins.push(Slot { active: version.clone(), previous: None, enabled: true, pinned: false, error: None });
    }
    save_atomic(&file_path(dir, &version.sha256)?, preview.contents.as_bytes())?;
    if version.manifest["format"] == "script" && RESERVED.contains(&version.platform()) {
        store.legacy_handled.insert(version.platform().to_string());
    }
    Ok(())
}

fn rollback(dir: &Path, slot: &mut Slot, revoked: &Revocations) -> Result<(), String> {
    let previous = slot.previous.as_ref().ok_or("没有可用的上一版")?;
    if is_revoked(revoked, previous) || is_revoked(revoked, &slot.active) {
        return Err("涉及已撤销的版本，请使用官方目录恢复".into());
    }
    compat::check_stored(dir, previous)?;
    if previous.id() != slot.active.id() || previous.platform() != slot.active.platform() {
        return Err("回退版本标识不匹配".into());
    }
    std::mem::swap(&mut slot.active, slot.previous.as_mut().expect("validated previous"));
    slot.pinned = true;
    slot.error = None;
    Ok(())
}

fn stage_version(dir: &Path, contents: String, version: Version) -> Result<Value, String> {
    let store = state_at(dir)?;
    if is_revoked(&store.revoked_versions, &version) { return Err("该插件版本已撤销".into()); }
    let current = store.plugins.iter().find(|s| s.active.id() == version.id());
    let expected = current.map(|s| s.active.sha256.clone());
    let replaces_revoked = current.filter(|s| is_revoked(&store.revoked_versions, &s.active))
        .map(|s| s.active.code());
    let mut previews = PREVIEWS.lock().map_err(|_| "插件预览忙")?;
    previews.retain(|preview| preview.created.elapsed() < Duration::from_secs(600));
    if previews.len() >= 12 { previews.remove(0); }
    let token = format!("{:032x}", fastrand::u128(..));
    let result = json!({ "token": token, "manifest": version.manifest, "sha256": version.sha256, "encrypted": version.encrypted,
        "size": contents.len(), "sourceUrl": version.source_url, "installed": expected.is_some(), "recovery": replaces_revoked.is_some() });
    previews.push(Preview {
        token, created: Instant::now(), revision: store.revision, version, contents, expected, replaces_revoked,
    });
    Ok(result)
}

async fn download(raw: &str, limit: usize) -> Result<String, String> {
    let mut url = checked_url(raw)?;
    for _ in 0..=5 {
        let response = source_builtin_manual_client().get(url.clone())
            .timeout(Duration::from_secs(25)).send().await.map_err(source_request_error)?;
        if response.status().is_redirection() {
            let location = response.headers().get("location").and_then(|h| h.to_str().ok()).ok_or("重定向缺少地址")?;
            let next = url.join(location).map_err(|_| "重定向地址无效")?;
            url = checked_url(next.as_str())?;
            continue;
        }
        if !response.status().is_success() { return Err(format!("下载失败 HTTP {}", response.status())); }
        return String::from_utf8(read_source_body(response, limit).await?).map_err(|_| "文件编码无效".into());
    }
    Err("插件下载跳转过多".into())
}

#[tauri::command(rename = "source_state")]
pub async fn cmd_source_state(app: AppHandle) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || read_state(app))
        .await.map_err(|_| "读取插件状态失败")?
}

fn read_state(app: AppHandle) -> Result<Value, String> {
    let dir = root(&app);
    let _lock = WRITE_LOCK.lock().map_err(|_| "插件存储忙")?;
    let mut store = state_at(&dir)?;
    grant::restore(&dir, &mut store, &PlatformCredentialStore);
    compat::commit(&store.plugins);
    let legacy = legacy::detect(&crate::app_paths::data_root(&app).join("source-bundle"), &store);
    let pending = legacy.as_ref().map(|old| old.pending(&store)).unwrap_or_default();
    let custom = legacy.is_some_and(|old| old.custom);
    for slot in &mut store.plugins {
        if is_revoked(&store.revoked_versions, &slot.active) {
            slot.enabled = false;
            slot.previous = None;
            slot.error = Some("该版本已撤销，插件已暂停。请从官方目录恢复或等待新版本。".into());
            continue;
        }
        if slot.previous.as_ref().is_some_and(|v| is_revoked(&store.revoked_versions, v)) {
            slot.previous = None;
        }
        // Isolate disk corruption to the affected plugin. Never trust an editable JSON record
        // to decide whether a descriptor can be executed or can receive account data.
        let result = if slot.active.encrypted && slot.active.key.is_none() {
            compat::check_stored(&dir, &slot.active)
        } else {
            verify(&dir, &slot.active).and_then(|text| {
                if slot.active.encrypted && slot.active.manifest["format"] == "http" {
                    slot.active.manifest = parse(&text)?;
                }
                Ok(())
            })
        };
        if let Err(error) = result {
            slot.enabled = false;
            slot.error = Some(error);
        }
    }
    let mut value = serde_json::to_value(&store).map_err(|e| e.to_string())?;
    for (index, slot) in store.plugins.iter().enumerate() {
        if slot.active.encrypted {
            value["plugins"][index]["locked"] = slot.active.key.is_none().into();
        }
    }
    value["legacyDetected"] = Value::Bool(!pending.is_empty() || custom);
    value["legacyPending"] = json!(pending);
    value["legacyCustom"] = custom.into();
    value["platform"] = PLATFORM_CODE.into();
    Ok(value)
}

#[tauri::command(rename = "source_plugin_read")]
pub async fn cmd_source_plugin_read(app: AppHandle, id: String, revision: u64) -> Result<String, String> {
    let _lock = WRITE_LOCK.lock().map_err(|_| "插件存储忙")?;
    let dir = root(&app);
    let store = state_at(&dir)?;
    if store.revision != revision { return Err("插件状态已变化".into()); }
    let slot = store.plugins.iter().find(|s| s.active.id() == id && s.enabled).ok_or("插件未启用")?;
    if is_revoked(&store.revoked_versions, &slot.active) { return Err("该插件版本已撤销".into()); }
    if slot.active.manifest["format"] != "script" { return Err("HTTP 插件不能执行".into()); }
    verify(&dir, &slot.active)
}

#[tauri::command(rename = "source_plugin_external")]
pub async fn cmd_source_plugin_external(
    app: AppHandle, token: Option<String>, id: Option<String>, revision: Option<u64>,
) -> Result<String, String> {
    if let Some(token) = token { return compat::inspect(&token); }
    let _lock = WRITE_LOCK.lock().map_err(|_| "插件存储忙")?;
    let dir = root(&app);
    let store = state_at(&dir)?;
    if Some(store.revision) != revision { return Err("插件状态已变化".into()); }
    let slot = store.plugins.iter().find(|s| Some(s.active.id()) == id.as_deref() && s.enabled
        && compat::external(&s.active.manifest)).ok_or("该脚本未启用")?;
    verify(&dir, &slot.active)
}

#[tauri::command(rename = "source_plugin_identified")]
pub async fn cmd_source_plugin_identified(app: AppHandle, token: String, manifest: Value) -> Result<Value, String> {
    compat::identified(&root(&app), &token, manifest)
}

#[tauri::command(rename = "source_plugin_decrypt")]
pub async fn cmd_source_plugin_decrypt(app: AppHandle, token: String, code: String) -> Result<Value, String> {
    compat::unlock_candidate(&root(&app), &token, &code)
}

#[tauri::command(rename = "source_plugin_discard")]
pub async fn cmd_source_plugin_discard(token: String) -> Result<(), String> {
    compat::discard(&token)?;
    PREVIEWS.lock().map_err(|_| "插件预览忙")?.retain(|file| file.token != token);
    Ok(())
}

#[tauri::command(rename = "source_plugin_unlock")]
pub async fn cmd_source_plugin_unlock(app: AppHandle, id: String, revision: u64, code: String) -> Result<u64, String> {
    let (key, renewed) = if code.is_empty() {
        let current = {
            let _lock = WRITE_LOCK.lock().map_err(|_| "插件存储忙")?;
            let store = state_at(&root(&app))?;
            if store.revision != revision { return Err("插件状态已变化，请刷新".into()); }
            store.plugins.into_iter().map(|s| s.active)
                .find(|v| v.id() == id && v.official() && !is_revoked(&store.revoked_versions, v))
                .ok_or("此版本不可授权")?
        };
        let dir = root(&app);
        let (current, cached) = tauri::async_runtime::spawn_blocking(move || {
            let cached = grant::cached(&dir, &current, &PlatformCredentialStore);
            (current, cached)
        }).await.map_err(|_| "读取本机授权失败")?;
        if let Some(key) = cached {
            (Some(key), None)
        } else {
            let client = app.state::<AppState>().astral.clone();
            (None, Some(current.renew(&client).await?))
        }
    } else {
        (Some(compat::SessionKey::from_code(&code)?), None)
    };
    update(app, move |store, dir| {
        if store.revision != revision { return Err("插件状态已变化，请刷新".into()); }
        let slot = store.plugins.iter_mut().find(|s| s.active.id() == id && s.active.encrypted)
            .ok_or("找不到此加密插件")?;
        if is_revoked(&store.revoked_versions, &slot.active) { return Err("该版本已撤销".into()); }
        if let Some(grant) = renewed {
            slot.active.accept(dir, grant)?;
        } else {
            slot.active.key = key;
            verify(dir, &slot.active)?;
        }
        slot.enabled = true;
        slot.error = None;
        Ok(())
    }).await
}

// A missing OS credential can be repaired by a fresh first-party catalog. Never
// undo an explicit lock, re-enable a disabled slot, or restore a superseded file.
async fn recover_grants(
    app: &AppHandle,
    client: &crate::astral::AstralClient,
    catalog: &Value,
) -> Result<bool, String> {
    let Some(offers) = catalog["plugins"].as_array() else { return Ok(false); };
    let (revision, pending) = {
        let _lock = WRITE_LOCK.lock().map_err(|_| "插件存储忙")?;
        let store = state_at(&root(app))?;
        let pending = store.plugins.into_iter().filter(|slot| {
            let v = &slot.active;
            slot.enabled && v.official() && !v.paused && v.key.is_none()
                && !is_revoked(&store.revoked_versions, v)
                && offers.iter().any(|row| row["id"] == v.id() && row["versionCode"] == v.code()
                    && row["sha256"] == v.sha256 && row["seal"] == "QTENC1" && row["grantVersion"] == 1)
        }).map(|s| s.active).collect::<Vec<_>>();
        (store.revision, pending)
    };
    let mut recovered = BTreeMap::new();
    for version in pending {
        if let Ok(grant) = version.renew(client).await {
            recovered.insert(version.sha256, grant);
        }
    }
    if recovered.is_empty() { return Ok(false); }
    let changed = update(app.clone(), move |store, dir| {
        if store.revision != revision { return Err("自动授权结果已失效".into()); }
        let mut changed = false;
        for slot in &mut store.plugins {
            if let Some(grant) = recovered.remove(&slot.active.sha256) {
                if slot.active.accept(dir, grant).is_ok() {
                    changed = true;
                } else {
                    slot.active.key = None;
                }
            }
        }
        if !changed { return Err("插件完整性校验失败".into()); }
        Ok(())
    }).await;
    Ok(changed.is_ok())
}

async fn official_catalog(client: &crate::astral::AstralClient) -> Result<Value, String> {
    if !crate::runtime_config::backend_configured() || client.base_url().is_empty() {
        return Err("此版本未配置官方插件服务。请使用配套的离线插件，或安装已配置服务的发行版。".into());
    }
    check_catalog(client.plugin_catalog().await?)
}

// MusicFree 目录只提供下载提示。插件身份及权限必须由隔离引擎从所选脚本读取。
fn musicfree_subscription(data: &Value) -> Result<Option<Value>, String> {
    if data.get("schema").is_some() || data.get("hostApiVersion").is_some()
        || data.get("apiVersion").is_some() || data.get("format").is_some()
    {
        return Ok(None);
    }
    let Some(items) = data["plugins"].as_array() else { return Ok(None); };
    if items.is_empty() || items.len() > 128 {
        return Err("MusicFree 订阅需包含 1 至 128 个插件".into());
    }
    let mut seen = HashSet::new();
    let mut plugins = Vec::new();
    for item in items {
        let name = item["name"].as_str().unwrap_or_default().trim();
        let url = item["url"].as_str().unwrap_or_default().trim();
        let version = item["version"].as_str().unwrap_or_default().trim();
        if name.is_empty() || name.chars().count() > 120 || version.chars().count() > 64
            || checked_url(url).is_err() || item.get("version").is_some_and(|v| !v.is_string())
        {
            return Err("MusicFree 订阅中的名称、版本或 HTTPS 地址无效".into());
        }
        let hash = item["sha256"].as_str().unwrap_or_default();
        if item.get("sha256").is_some() && (hash.len() != 64 || !hash.bytes().all(|b| b.is_ascii_hexdigit())) {
            return Err("MusicFree 订阅中的 SHA-256 无效".into());
        }
        if seen.insert(url) {
            plugins.push(json!({ "name":name, "url":url, "versionName":version, "sha256":hash.to_ascii_lowercase() }));
        }
    }
    Ok(Some(json!({ "pending":"subscription", "plugins":plugins })))
}

fn prepare_import(dir: &Path, contents: String, source: Option<String>) -> Result<Value, String> {
    let text = contents.trim_start_matches('\u{feff}').trim_start();
    if text.starts_with('{')
        && let Ok(data) = serde_json::from_str::<Value>(text)
        && let Some(subscription) = musicfree_subscription(&data)?
    {
        return Ok(subscription);
    }
    compat::prepare(dir, contents, source)
}

fn check_catalog(catalog: Value) -> Result<Value, String> {
    if catalog["schema"] != 4 || catalog["hostApiVersion"] != HOST_API_VERSION ||
        catalog["plugins"].as_array().is_none_or(|items| items.len() > 128) {
        return Err("不支持的插件目录版本".into());
    }
    Ok(catalog)
}

#[tauri::command(rename = "source_plugin_catalog")]
pub async fn cmd_source_plugin_catalog(
    app: AppHandle, state: State<'_, AppState>, url: Option<String>,
) -> Result<Value, String> {
    if let Some(address) = url {
        let text = download(&address, MAX_SIZE).await?;
        let data = serde_json::from_str(text.trim_start_matches('\u{feff}')).map_err(|_| "插件目录不是有效的 JSON")?;
        if let Some(subscription) = musicfree_subscription(&data)? {
            return Ok(subscription);
        }
        let catalog = check_catalog(data)?;
        return Ok(json!({ "schema": 4, "hostApiVersion": HOST_API_VERSION, "plugins": catalog["plugins"] }));
    }
    match official_catalog(&state.astral).await {
        Ok(catalog) => {
            let mut changed = record_revocations(&app, catalog_revocations(&catalog)?).await?;
            changed |= recover_grants(&app, &state.astral, &catalog).await?;
            // The local-file capability is granted only by the native sidecar reader.
            Ok(json!({ "schema": 4, "hostApiVersion": HOST_API_VERSION,
                "plugins": catalog["plugins"], "stateChanged": changed }))
        }
        Err(reason) => {
            let Some(folder) = offline_folder(&app) else { return Err(reason); };
            let catalog = tauri::async_runtime::spawn_blocking(move || offline::catalog(&folder))
                .await.map_err(|_| "读取离线插件目录失败")??;
            if catalog["plugins"].as_array().is_none_or(Vec::is_empty) { return Err(reason); }
            Ok(catalog)
        }
    }
}

fn offline_folder(app: &AppHandle) -> Option<PathBuf> {
    let folder = app.path().resource_dir().ok()?.join("offline-plugins");
    folder.symlink_metadata().ok()?.is_dir().then_some(folder)
}

#[tauri::command(rename = "source_plugin_stage")]
pub async fn cmd_source_plugin_stage(
    app: AppHandle, url: String, sha256: Option<String>, size: Option<u64>, offline_platform: Option<String>,
    official: Option<grant::Offer>,
) -> Result<Value, String> {
    if official.is_some() && (offline_platform.is_some() || sha256.is_none() || size.is_none()) {
        return Err("官方插件授权参数无效".into());
    }
    let (contents, source) = if let Some(platform) = offline_platform {
        if !url.is_empty() || sha256.is_none() || size.is_none() { return Err("离线插件预览参数无效".into()); }
        let folder = offline_folder(&app).ok_or("找不到离线插件目录，请重新解压配套文件")?;
        let text = tauri::async_runtime::spawn_blocking(move || offline::read(&folder, &platform))
            .await.map_err(|_| "读取离线插件失败")??;
        (text, None)
    } else {
        (download(&url, MAX_SIZE).await?, Some(url))
    };
    if size.is_some_and(|n| n != contents.len() as u64)
        || sha256.is_some_and(|hash| !hash.eq_ignore_ascii_case(&digest(contents.as_bytes()))) {
        return Err("文件与插件目录的大小或摘要不符".into());
    }
    if let Some(offer) = official {
        let client = app.state::<AppState>().astral.clone();
        let version = grant::stage(&client, offer, source.ok_or("缺少官方插件地址")?, &contents).await?;
        return stage_version(&root(&app), contents, version);
    }
    prepare_import(&root(&app), contents, source)
}

#[tauri::command(rename = "source_plugin_file")]
pub async fn cmd_source_plugin_file(app: AppHandle) -> Result<Option<Value>, String> {
    let dir = root(&app);
    tauri::async_runtime::spawn_blocking(move || {
        let path = app.dialog().file().set_title("选择平台插件")
            .add_filter("轻听插件、LX 和 MusicFree 脚本", &["qtplugin", "json", "js"]).blocking_pick_file();
        let Some(file) = path else { return Ok(None); };
        let contents = read_text(&file.into_path().map_err(|_| "文件路径无效")?, MAX_SIZE)?;
        prepare_import(&dir, contents, None).map(Some)
    }).await.map_err(|e| e.to_string())?
}

fn take_preview(token: &str) -> Result<Preview, String> {
    let mut previews = PREVIEWS.lock().map_err(|_| "插件预览忙")?;
    let index = previews.iter().position(|p| p.token == token && p.created.elapsed() < Duration::from_secs(600))
        .ok_or("请重新预览插件")?;
    Ok(previews.remove(index))
}

#[tauri::command(rename = "source_plugin_migrate")]
pub async fn cmd_source_plugin_migrate(
    app: AppHandle, revision: u64, tokens: Vec<String>, skip: bool,
) -> Result<u64, String> {
    if tokens.len() > RESERVED.len() || skip != tokens.is_empty() {
        return Err("迁移参数无效".into());
    }
    let batch = tokens.iter().map(|token| take_preview(token)).collect::<Result<Vec<_>, _>>()?;
    let old = crate::app_paths::data_root(&app).join("source-bundle");
    update(app, move |store, dir| {
        if store.revision != revision { return Err("插件配置已变化，请刷新".into()); }
        if skip {
            store.migrated = true;
            return Ok(());
        }
        legacy::apply(dir, &old, store, &batch)
    }).await
}

#[tauri::command(rename = "source_plugin_install")]
pub async fn cmd_source_plugin_install(app: AppHandle, token: String) -> Result<u64, String> {
    let preview = take_preview(&token)?;
    if preview.replaces_revoked.is_some() {
        let client = app.state::<AppState>().astral.clone();
        let catalog = official_catalog(&client).await?;
        record_revocations(&app, catalog_revocations(&catalog)?).await?;
        verify_recovery(&catalog, &preview)?;
    }
    let old = crate::app_paths::data_root(&app).join("source-bundle");
    update(app, move |store, dir| legacy::install_selected(dir, &old, store, &preview)).await
}

#[tauri::command(rename = "source_plugin_change")]
pub async fn cmd_source_plugin_change(
    app: AppHandle, id: String, action: String, revision: u64,
) -> Result<u64, String> {
    update(app, move |store, dir| {
        if store.revision != revision { return Err("插件状态已变化，请刷新".into()); }
        let index = store.plugins.iter().position(|s| s.active.id() == id).ok_or("插件不存在")?;
        let slot = &mut store.plugins[index];
        match action.as_str() {
            "enable" => {
                if is_revoked(&store.revoked_versions, &slot.active) { return Err("该插件版本已撤销".into()); }
                compat::check_stored(dir, &slot.active)?;
                slot.enabled = true;
                slot.error = None;
            }
            "disable" => slot.enabled = false,
            "lock" if slot.active.encrypted => {
                slot.active.key = None;
                slot.active.paused = slot.active.managed;
            }
            "pin" => slot.pinned = true,
            "unpin" => slot.pinned = false,
            "rollback" => rollback(dir, slot, &store.revoked_versions)?,
            "uninstall" => {
                if RESERVED.contains(&slot.active.platform()) {
                    store.legacy_handled.insert(slot.active.platform().to_string());
                }
                store.plugins.remove(index);
            }
            _ => return Err("未知的插件操作".into()),
        }
        Ok(())
    }).await
}

#[tauri::command(rename = "source_plugin_routes")]
pub async fn cmd_source_plugin_routes(
    app: AppHandle, routes: BTreeMap<String, Value>, revision: u64,
) -> Result<u64, String> {
    if routes.len() > 128 || serde_json::to_vec(&routes).map_err(|e| e.to_string())?.len() > MAX_SIZE {
        return Err("插件配置过大".into());
    }
    for (platform, value) in &routes {
        if !valid_platform(platform) || !value.is_object() { return Err("插件配置无效".into()); }
        if let Some(custom) = value["customLines"].as_array() {
            if custom.len() > 24 { return Err("最多添加 24 条自定义线路".into()); }
            let mut seen = HashSet::new();
            for line in custom {
                check_line(line, true, None)?;
                let id = line["id"].as_str().unwrap_or_default();
                if !id.starts_with("user:") || !seen.insert(id) { return Err("自定义线路标识无效".into()); }
            }
        }
    }
    update(app, move |store, _| {
        if store.revision != revision { return Err("插件配置已变化，请刷新".into()); }
        store.routes = routes;
        Ok(())
    }).await
}

// The shared host exports only built-in IDs. Reject local-only values again before
// crossing the network boundary, even if an outdated client sends a whole draft.
fn public_setting(value: &Value) -> bool {
    let public_id = |s: &str| {
        !s.is_empty() && s.len() <= 96 && s.bytes().all(|b| b.is_ascii_alphanumeric() || b"-_:".contains(&b))
            && !s.starts_with("user:")
            && !matches!(s, "account" | "request" | "customLines" | "token" | "url" | "body" | "headers")
    };
    match value {
        Value::Object(fields) => fields.iter().all(|(key, item)| public_id(key) && public_setting(item)),
        Value::Array(items) => items.iter().all(public_setting),
        Value::String(s) => public_id(s),
        Value::Bool(_) => true,
        _ => false,
    }
}

#[tauri::command(rename = "source_plugin_sync")]
pub async fn cmd_source_plugin_sync(
    app: AppHandle,
    state: State<'_, AppState>,
    session_epoch: u64,
    uid: String,
    revision: u64,
    platform: String,
    upload: Option<Value>,
) -> Result<Value, String> {
    {
        let _lock = WRITE_LOCK.lock().map_err(|_| "插件存储忙")?;
        let store = state_at(&root(&app))?;
        if revision != store.revision || !RESERVED.contains(&platform.as_str())
            || !store.plugins.iter().any(|slot| slot.active.manifest["format"] == "script"
                && slot.active.manifest["platform"] == platform)
        {
            return Err("插件配置已变化，请重新打开设置".into());
        }
    }
    let body = if let Some(payload) = upload {
        let version = payload["revision"].as_u64().ok_or("云端设置版本无效")?;
        let route = &payload["route"];
        if !route.is_object() || !public_setting(route) {
            return Err("仅支持同步官方插件的公开设置".into());
        }
        let data = json!({ "schema": 1, "revision": version, "routes": { (platform): route } });
        if serde_json::to_vec(&data).map_err(|e| e.to_string())?.len() > 64 * 1024 {
            return Err("同步设置过大".into());
        }
        Some(data)
    } else {
        None
    };
    state.astral.plugin_routes(session_epoch, &uid, body).await
}

#[tauri::command(rename = "source_plugin_repositories")]
pub async fn cmd_source_plugin_repositories(
    app: AppHandle, repositories: Vec<String>, revision: u64,
) -> Result<u64, String> {
    if repositories.len() > 16 { return Err("最多添加 16 个插件目录".into()); }
    for url in &repositories { checked_url(url)?; }
    update(app, move |store, _| {
        if store.revision != revision { return Err("插件配置已变化，请刷新".into()); }
        store.repositories = repositories;
        Ok(())
    }).await
}

#[tauri::command(rename = "source_plugin_failed")]
pub async fn cmd_source_plugin_failed(app: AppHandle, id: String, revision: u64) -> Result<u64, String> {
    update(app, move |store, dir| {
        if store.revision != revision { return Err("旧版插件结果已失效".into()); }
        let slot = store.plugins.iter_mut().find(|s| s.active.id() == id && s.enabled).ok_or("插件已停用")?;
        if slot.previous.as_ref().is_some_and(|old| old.code() < slot.active.code()) && rollback(dir, slot, &store.revoked_versions).is_ok() {
            slot.error = Some("新版载入失败，已恢复上一版并锁定版本".into());
        } else {
            slot.enabled = false;
            slot.error = Some("插件载入失败，已停用".into());
        }
        Ok(())
    }).await
}

#[tauri::command(rename = "source_plugin_report")]
pub async fn cmd_source_plugin_report(
    app: AppHandle, id: String, revision: u64, success: bool,
) -> Result<(), String> {
    let store = state_at(&root(&app))?;
    if store.revision != revision { return Ok(()); }
    let Some(slot) = store.plugins.iter().find(|s| s.active.id() == id && s.active.manifest["format"] == "script") else {
        return Ok(());
    };
    let client = app.state::<AppState>().astral.clone();
    if crate::runtime_config::backend_configured() && !client.base_url().is_empty() {
        let body = json!({
            "platform": PLATFORM_CODE, "appVersionCode": crate::astral::version_code(),
            "pluginId": id, "sourceVersionCode": slot.active.code(), "result": if success { "success" } else { "failed" },
            "detail": if success { "loaded" } else { "load_error" },
        });
        let _ = client.post_json_public("app/source/report", body).await;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cloud_settings_exclude_private_fields_and_custom_line_references() {
        assert!(public_setting(&json!({
            "noBorrow": ["official:wyy"], "byPurpose": { "play:320": [] },
            "fallback": [{ "platform": "kw", "lineId": "kw-core" }], "allowMatch": true
        })));
        for private in [
            json!({"customLines": []}),
            json!({"disabledData": ["account"]}),
            json!({"order": ["user:home"]}),
            json!({"fallback": [{"lineId": "https://example.org"}]}),
            json!({"request": {"token": "private"}}),
        ] {
            assert!(!public_setting(&private));
        }
    }

    fn descriptor(code: u64) -> Value {
        json!({
            "apiVersion": 2, "format": "http", "id": "demo.radio", "platform": "radio", "name": "电台",
            "versionCode": code, "versionName": code.to_string(), "systems": [PLATFORM_CODE],
            "domains": ["music.example.org"], "permissions": ["network"],
            "lines": [{ "id": "demo", "name": "主线路", "qualities": ["128"],
                "request": { "url": "https://music.example.org/play?id={id}" } }]
        })
    }

    fn preview(code: u64, store: &Store) -> Preview {
        let manifest = descriptor(code);
        let contents = manifest.to_string();
        let version = Version { manifest, sha256: digest(contents.as_bytes()), source_url: None,
            encrypted: false, key: None, managed: false, paused: false, pending_grant: None };
        let expected = store.plugins.iter().find(|s| s.active.id() == version.id()).map(|s| s.active.sha256.clone());
        Preview { token: "sample".into(), created: Instant::now(), revision: store.revision, version, contents,
            expected, replaces_revoked: None }
    }

    #[test]
    fn musicfree_subscriptions_are_not_official_catalogs_or_installable_scripts() {
        let url = "https://plugins.example.org/a.js";
        let row = json!({"name":"示例","version":"1.2.3","url":url,"sha256":"AB".repeat(32)});
        let sub = json!({"desc":"MusicFree","plugins":[row, row]});
        assert!(check_catalog(sub.clone()).is_err());
        let preview = prepare_import(Path::new("."), format!("\u{feff}{sub}"), None).unwrap();
        assert_eq!(preview["pending"], "subscription");
        assert_eq!(preview["plugins"].as_array().unwrap().len(), 1);
        assert_eq!(preview["plugins"][0]["sha256"], "ab".repeat(32));
        assert!(preview.get("token").is_none());
        for field in ["schema", "hostApiVersion", "apiVersion", "format"] {
            let mut native = sub.clone();
            native[field] = json!(0);
            assert!(musicfree_subscription(&native).unwrap().is_none());
        }
        for (field, value) in [("url", "http://plugins.example.org/a.js"), ("url", "https://127.0.0.1/a.js"),
            ("url","https://a@plugins.example.org/a.js"), ("sha256", "invalid")] {
            let mut invalid = sub.clone();
            invalid["plugins"][0][field] = json!(value);
            assert!(musicfree_subscription(&invalid).is_err());
        }
        assert!(musicfree_subscription(&json!({"plugins":vec![row;129]})).is_err());
    }

    #[test]
    fn recovery_requires_the_exact_artifact_and_both_versions_to_match_the_official_catalog() {
        let mut item = preview(4, &Store::default());
        item.version.manifest["id"] = json!("quietmusic.wyy");
        item.version.manifest["platform"] = json!("wyy");
        item.version.manifest["format"] = json!("script");
        item.version.source_url = Some("https://example.org/wyy.qtplugin".into());
        item.replaces_revoked = Some(7);
        let mut catalog = json!({
            "revokedVersions": { "quietmusic.wyy": [7] },
            "plugins": [{ "id": "quietmusic.wyy", "platform": "wyy", "format": "script",
                "versionCode": 4, "url": item.version.source_url, "size": item.contents.len(),
                "sha256": item.version.sha256 }]
        });
        assert!(verify_recovery(&catalog, &item).is_ok());
        for versions in [json!([]), json!([6]), json!([4, 7])] {
            catalog["revokedVersions"]["quietmusic.wyy"] = versions;
            assert!(verify_recovery(&catalog, &item).is_err());
        }
        catalog["revokedVersions"]["quietmusic.wyy"] = json!([7]);
        catalog["plugins"][0]["sha256"] = json!("wrong");
        assert!(verify_recovery(&catalog, &item).is_err());
        assert!(catalog_revocations(&json!({ "revokedVersions": { "third.party": [1] } })).is_err());
    }

    #[test]
    fn descriptors_reject_unsafe_identity_and_invalid_network_capabilities() {
        assert!(parse("/*__QT_PACK__{}*/").is_err());
        assert!(parse("/*__QT_PLUGIN__{}*/\nvar QuietMusicPlugin = {};").is_err());
        for (key, value) in [
            ("id", json!("quietmusic.radio")), ("platform", json!("qq")), ("format", json!("script")),
            ("platform", json!("../a")), ("permissions", json!(["network", "account"])),
            ("systems", json!([])), ("apiVersion", json!(1)),
        ] {
            let mut data = descriptor(1);
            data[key] = value;
            assert!(parse(&data.to_string()).is_err(), "{key}");
        }
        for url in ["http://music.example.org", "https://localhost/x", "https://other.example.org"] {
            let mut data = descriptor(1);
            data["lines"][0]["request"]["url"] = json!(url);
            assert!(parse(&data.to_string()).is_err());
        }
        assert!(file_path(Path::new("."), "../state.json").is_err());
    }

    #[test]
    fn pinning_after_preview_rejects_the_stale_install_even_with_the_same_file() {
        let dir = tempfile::tempdir().unwrap();
        let dir = dir.path();
        let mut store = Store::default();
        let first = preview(1, &store);
        install(dir, &mut store, &first).unwrap();
        persist(dir, &mut store).unwrap();

        let next = preview(2, &store);
        let staged = stage_version(dir, next.contents, next.version).unwrap();
        store.plugins[0].pinned = true;
        persist(dir, &mut store).unwrap();
        let staged = take_preview(staged["token"].as_str().unwrap()).unwrap();
        let mut current = state_at(dir).unwrap();
        let err = legacy::install_selected(dir, &dir.join("old"), &mut current, &staged).unwrap_err();
        assert!(err.contains("重新预览"));
        assert!(current.plugins[0].pinned);
        assert_eq!(current.plugins[0].active.code(), 1);
        assert!(!file_path(dir, &staged.version.sha256).unwrap().exists());
    }

    #[test]
    fn atomic_update_survives_reload_rejects_stale_confirmation_and_supports_rollback() {
        let dir = tempfile::tempdir().unwrap();
        let dir = dir.path();
        let mut store = state_at(dir).unwrap();
        let first = preview(1, &store);
        install(dir, &mut store, &first).unwrap();
        persist(dir, &mut store).unwrap();
        let mut store = state_at(dir).unwrap();
        let second = preview(2, &store);
        install(dir, &mut store, &second).unwrap();
        assert!(install(dir, &mut store, &second).is_err());
        let slot = &mut store.plugins[0];
        assert_eq!(slot.active.code(), 2);
        rollback(dir, slot, &store.revoked_versions).unwrap();
        assert_eq!(slot.active.code(), 1);
        assert!(slot.pinned);
        verify(dir, &slot.active).unwrap();
        fs::write(file_path(dir, &slot.active.sha256).unwrap(), "modified").unwrap();
        assert!(verify(dir, &slot.active).is_err());
    }
}
