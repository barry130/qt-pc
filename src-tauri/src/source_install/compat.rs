//! Third-party code is only input data for the embedded QuickJS runtime. Only
//! the signed, verified native plugin path may return executable host code.
use super::{
    HEADER, MAX_MANIFEST, MAX_SIZE, Version, check_line, digest, file_path, parse, read_text,
    stage_version, valid_id, valid_platform,
};
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use ring::aead::{AES_256_GCM, Aad, LessSafeKey, Nonce, UnboundKey};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, HashSet},
    path::Path,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

const PREFIX: &str = "QTENC1.";
const CONTEXT: &[u8] = b"QuietMusic/qtplugin/A256GCM/v1";
const BAD_KEY: &str = "解锁码不正确或插件已损坏";
const EXPIRED: &str = "预览已过期，请重新选择插件";
static SESSION: Mutex<BTreeMap<String, SessionKey>> = Mutex::new(BTreeMap::new());
static PENDING: Mutex<Vec<Candidate>> = Mutex::new(Vec::new());

#[derive(Clone)]
pub(super) struct SessionKey(Arc<LessSafeKey>);

impl std::fmt::Debug for SessionKey {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("<session key>")
    }
}

impl SessionKey {
    pub(super) fn from_code(code: &str) -> Result<Self, String> {
        let token = code
            .trim()
            .strip_prefix("qt1_")
            .filter(|s| s.len() == 43)
            .ok_or(BAD_KEY)?;
        let mut bytes = URL_SAFE_NO_PAD.decode(token).map_err(|_| BAD_KEY)?;
        let key = Self::from_bytes(&bytes);
        bytes.fill(0);
        key
    }

    pub(super) fn from_bytes(bytes: &[u8]) -> Result<Self, String> {
        let key = UnboundKey::new(&AES_256_GCM, bytes).map_err(|_| BAD_KEY)?;
        Ok(Self(Arc::new(LessSafeKey::new(key))))
    }

    pub(super) fn open(&self, file: &str) -> Result<String, String> {
        let mut envelope = file
            .strip_prefix(PREFIX)
            .filter(|_| file.len() <= MAX_SIZE)
            .and_then(|s| URL_SAFE_NO_PAD.decode(s).ok())
            .filter(|bytes| bytes.len() > 28)
            .ok_or(BAD_KEY)?;
        let (nonce, body) = envelope.split_at_mut(12);
        let nonce = Nonce::try_assume_unique_for_key(nonce).map_err(|_| BAD_KEY)?;
        let clear = self
            .0
            .open_in_place(nonce, Aad::from(CONTEXT), body)
            .map_err(|_| BAD_KEY)?;
        let text = std::str::from_utf8(clear).map(str::to_owned);
        clear.fill(0);
        let text = text.map_err(|_| BAD_KEY)?;
        if text.trim().is_empty() || text.trim_start().starts_with(PREFIX) {
            return Err(BAD_KEY.into());
        }
        Ok(text)
    }
}

// Called under the store writer lock. A failed write must not change the active session.
pub(super) fn restore(plugins: &mut [super::Slot]) {
    let keys = SESSION.lock().unwrap_or_else(|err| err.into_inner());
    for slot in plugins
        .iter_mut()
        .filter(|s| s.enabled && s.active.encrypted)
    {
        slot.active.key = keys.get(&slot.active.sha256).cloned();
    }
}

pub(super) fn commit(plugins: &[super::Slot]) {
    let mut keys = SESSION.lock().unwrap_or_else(|err| err.into_inner());
    keys.clear();
    for slot in plugins.iter().filter(|s| s.enabled && s.active.encrypted) {
        if let Some(key) = &slot.active.key {
            keys.insert(slot.active.sha256.clone(), key.clone());
        }
    }
}

pub(super) fn external(meta: &Value) -> bool {
    matches!(meta["format"].as_str(), Some("lx" | "musicfree"))
}

// Encrypted HTTP rules can contain private service paths and request bodies. The
// persisted record needs just the identity and version for unlock/rollback.
fn stored_meta(meta: &Value, encrypted: bool) -> Value {
    if !encrypted || meta["format"] != "http" {
        return meta.clone();
    }
    json!({ "format": "http", "apiVersion": meta["apiVersion"], "id": meta["id"],
        "platform": meta["platform"], "name": meta["name"], "versionCode": meta["versionCode"],
        "versionName": meta["versionName"], "systems": meta["systems"], "permissions": ["network"],
        "domains": [], "lines": [] })
}

fn validate_external(meta: &Value) -> Result<(), String> {
    const INVALID: &str = "第三方脚本身份、权限或播放线路无效";
    let lx = meta["format"] == "lx";
    let prefix = if lx { "lx" } else { "mf" };
    let id = meta["id"].as_str().ok_or(INVALID)?;
    let platform = meta["platform"].as_str().ok_or(INVALID)?;
    let hash = id.strip_prefix(&format!("{prefix}.")).ok_or(INVALID)?;
    let lines = meta["lines"].as_array().ok_or(INVALID)?;
    if !external(meta)
        || !valid_id(id)
        || !valid_platform(platform)
        || hash.len() != 20
        || !hash.bytes().all(|b| b.is_ascii_hexdigit())
        || platform != format!("{prefix}_{hash}")
        || meta["apiVersion"] != crate::app_config::HOST_API_VERSION
        || meta["permissions"] != json!(["network"])
        || !meta["auth"].is_null()
        || meta["versionCode"]
            .as_u64()
            .is_none_or(|n| n == 0 || n > 9_007_199_254_740_991)
        || !meta["systems"]
            .as_array()
            .is_some_and(|l| l.iter().any(|n| n == crate::app_config::PLATFORM_CODE))
        || ["versionName", "name"].iter().any(|k| {
            meta[k]
                .as_str()
                .is_none_or(|s| s.trim().is_empty() || s.chars().count() > 128)
        })
        || meta.to_string().len() > MAX_MANIFEST
        || lines.is_empty()
        || lines.len() > 5
        || (!lx && (!meta["methods"].is_array() || !meta["data"].is_object()))
    {
        return Err(INVALID.into());
    }
    let mut seen = HashSet::new();
    for line in lines {
        check_line(line, false, None)?;
        let mut expected = format!("{prefix}:{hash}");
        if lx {
            let target = match line["lxSource"].as_str() {
                Some("wy") => "wyy",
                Some("tx") => "qq",
                Some("mg") => "migu",
                Some("kw") => "kw",
                Some("kg") => "kg",
                _ => return Err(INVALID.into()),
            };
            if line["targetPlatform"] != target {
                return Err(INVALID.into());
            }
            expected.push(':');
            expected.push_str(target);
        }
        if line["kind"] != meta["format"]
            || line["id"] != expected
            || !seen.insert(expected)
            || line["requiresLogin"] == true
            || !line["request"].is_null()
            || !line["qualities"].as_array().is_some_and(|qs| {
                qs.iter()
                    .all(|q| matches!(q.as_str(), Some("128" | "320" | "flac" | "flac24bit")))
            })
        {
            return Err(INVALID.into());
        }
    }
    Ok(())
}

fn script_candidate(text: &str) -> bool {
    let clean = text.trim_start_matches('\u{feff}').trim_start();
    !clean.is_empty()
        && !clean.starts_with(HEADER)
        && !clean.starts_with("/*__QT_PACK__")
        && !clean.starts_with(PREFIX)
        && !(clean.starts_with('{') && serde_json::from_str::<Value>(clean).is_ok())
}

pub(super) fn check_bytes(version: &Version, bytes: &str) -> Result<(), String> {
    if digest(bytes.as_bytes()) != version.sha256 || version.encrypted != bytes.starts_with(PREFIX)
    {
        return Err("插件文件摘要与安装时不一致".into());
    }
    Ok(())
}

pub(super) fn checked(version: &Version, bytes: String) -> Result<String, String> {
    check_bytes(version, &bytes)?;
    let clear = if version.encrypted {
        version
            .key
            .as_ref()
            .ok_or("请先解锁加密插件")?
            .open(&bytes)?
    } else {
        bytes
    };
    if external(&version.manifest) {
        validate_external(&version.manifest)?;
        if !script_candidate(&clear) {
            return Err("脚本文件类型不一致".into());
        }
    } else if stored_meta(&parse(&clear)?, version.encrypted) != version.manifest {
        return Err("插件清单与安装时不一致".into());
    }
    Ok(clear)
}

pub(super) fn check_stored(dir: &Path, version: &Version) -> Result<(), String> {
    let contents = read_text(&file_path(dir, &version.sha256)?, MAX_SIZE)?;
    if version.encrypted && version.key.is_none() {
        return check_bytes(version, &contents);
    }
    checked(version, contents).map(drop)
}

struct Candidate {
    token: String,
    created: Instant,
    bytes: String,
    url: Option<String>,
    key: Option<SessionKey>,
}

impl Candidate {
    fn clear(&self) -> Result<String, String> {
        if self.bytes.starts_with(PREFIX) {
            return self.key.as_ref().ok_or("需要解锁码")?.open(&self.bytes);
        }
        Ok(self.bytes.clone())
    }

    fn finish(self, dir: &Path, meta: Value) -> Result<Value, String> {
        let encrypted = self.key.is_some();
        let version = Version {
            manifest: stored_meta(&meta, encrypted),
            sha256: digest(self.bytes.as_bytes()),
            source_url: self.url,
            encrypted,
            key: self.key,
            pending_grant: None,
            managed: false,
            paused: false,
        };
        let mut preview = stage_version(dir, self.bytes, version)?;
        preview["manifest"] = meta;
        Ok(preview)
    }
}

fn pending() -> Result<std::sync::MutexGuard<'static, Vec<Candidate>>, String> {
    let mut list = PENDING.lock().map_err(|_| "插件预览忙")?;
    list.retain(|item| item.created.elapsed() < Duration::from_secs(600));
    Ok(list)
}

pub(super) fn prepare(dir: &Path, bytes: String, url: Option<String>) -> Result<Value, String> {
    if bytes.len() > MAX_SIZE {
        return Err("插件不能超过 4 MiB".into());
    }
    let sealed = bytes.starts_with(PREFIX);
    let token = format!("{:032x}", fastrand::u128(..));
    let file = Candidate {
        token,
        created: Instant::now(),
        bytes,
        url,
        key: None,
    };
    if !sealed && !script_candidate(&file.bytes) {
        let meta = parse(&file.bytes)?;
        return file.finish(dir, meta);
    }
    let mut list = pending()?;
    if list.len() >= 8 {
        list.remove(0);
    }
    let result = json!({"token":file.token, "pending":if sealed { "unlock" } else { "inspect" }});
    list.push(file);
    Ok(result)
}

pub(super) fn unlock_candidate(dir: &Path, token: &str, code: &str) -> Result<Value, String> {
    let mut list = pending()?;
    let index = list.iter().position(|f| f.token == token).ok_or(EXPIRED)?;
    let file = &mut list[index];
    let key = SessionKey::from_code(code)?;
    let clear = key.open(&file.bytes)?;
    file.key = Some(key);
    if script_candidate(&clear) {
        return Ok(json!({"token":token, "pending":"inspect"}));
    }
    let meta = parse(&clear)?;
    let file = list.remove(index);
    drop(list);
    file.finish(dir, meta)
}

pub(super) fn inspect(token: &str) -> Result<String, String> {
    let text = pending()?
        .iter()
        .find(|file| file.token == token)
        .ok_or(EXPIRED)?
        .clear()?;
    if !script_candidate(&text) {
        return Err("请选择 LX 或 MusicFree 脚本".into());
    }
    Ok(text)
}

pub(super) fn identified(dir: &Path, token: &str, meta: Value) -> Result<Value, String> {
    validate_external(&meta)?;
    let mut list = pending()?;
    let index = list.iter().position(|f| f.token == token).ok_or(EXPIRED)?;
    let file = list.remove(index);
    drop(list);
    if !script_candidate(&file.clear()?) {
        return Err("脚本类型无效".into());
    }
    file.finish(dir, meta)
}

pub(super) fn discard(token: &str) -> Result<(), String> {
    pending()?.retain(|file| file.token != token);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::super::{Store, install, persist, state_at, take_preview, verify};
    use super::*;
    use crate::app_config::PLATFORM_CODE;

    // Same envelope produced by the author CLI. Fixed data only for this test.
    fn sample(plain: &str) -> (String, String) {
        let bytes = [7_u8; 32];
        let key = LessSafeKey::new(UnboundKey::new(&AES_256_GCM, &bytes).unwrap());
        let mut body = plain.as_bytes().to_vec();
        let nonce = [9_u8; 12];
        key.seal_in_place_append_tag(
            Nonce::assume_unique_for_key(nonce),
            Aad::from(CONTEXT),
            &mut body,
        )
        .unwrap();
        let envelope = URL_SAFE_NO_PAD.encode([nonce.as_slice(), &body].concat());
        (
            format!("{PREFIX}{envelope}"),
            format!("qt1_{}", URL_SAFE_NO_PAD.encode(bytes)),
        )
    }

    fn lx() -> Value {
        json!({"id":"lx.0123456789abcdef1234", "platform":"lx_0123456789abcdef1234", "format":"lx",
            "apiVersion":2,"name":"试用", "versionName":"1", "versionCode":1,"systems":[PLATFORM_CODE],
            "permissions":["network"], "lines":[{"kind":"lx","lxSource":"wy","targetPlatform":"wyy",
            "id":"lx:0123456789abcdef1234:wyy","name":"试用","qualities":["320"]}]})
    }

    #[test]
    fn external_scripts_never_claim_account_or_official_permissions() {
        validate_external(&lx()).unwrap();
        for (key, value) in [
            ("id", json!("quietmusic.wyy")),
            ("platform", json!("wyy")),
            ("auth", json!({})),
            ("permissions", json!(["account"])),
            ("format", json!("script")),
        ] {
            let mut meta = lx();
            meta[key] = value;
            assert!(validate_external(&meta).is_err(), "{key}");
        }
        let mut meta = lx();
        meta["lines"][0]["targetPlatform"] = json!("qq");
        assert!(validate_external(&meta).is_err());
        assert!(!script_candidate("/*__QT_PLUGIN__{}*/\nundefined"));
    }

    #[test]
    fn encrypted_script_stays_sealed_across_restart_and_cannot_be_staged_as_an_official_plugin() {
        let base = tempfile::tempdir().unwrap();
        let dir = base.path();
        let script = "globalThis.lx.send('inited', {})";
        let (file, code) = sample(script);
        let item = prepare(dir, file.clone(), None).unwrap();
        let token = item["token"].as_str().unwrap();
        assert_eq!(item["pending"], "unlock");
        assert!(inspect(token).is_err());
        assert!(unlock_candidate(dir, token, &format!("qt1_{}", "A".repeat(43))).is_err());
        assert_eq!(
            unlock_candidate(dir, token, &code).unwrap()["pending"],
            "inspect"
        );
        assert_eq!(inspect(token).unwrap(), script);
        assert!(identified(dir, token, json!({"format":"script"})).is_err());
        let staged = identified(dir, token, lx()).unwrap();
        let item = take_preview(staged["token"].as_str().unwrap()).unwrap();
        let mut store = Store::default();
        install(dir, &mut store, &item).unwrap();
        persist(dir, &mut store).unwrap();
        assert_eq!(verify(dir, &store.plugins[0].active).unwrap(), script);
        let mut loaded = state_at(dir).unwrap();
        let active = &mut loaded.plugins[0].active;
        assert!(verify(dir, active).is_err());
        let saved = std::fs::read_to_string(dir.join("state.json")).unwrap();
        assert!(!saved.contains(&code) && !saved.contains(script));
        let path = file_path(dir, &active.sha256).unwrap();
        assert_eq!(std::fs::read_to_string(&path).unwrap(), file);
        active.key = Some(SessionKey::from_code(&code).unwrap());
        assert_eq!(verify(dir, active).unwrap(), script);
        std::fs::write(path, script).unwrap();
        assert!(verify(dir, active).is_err());
    }

    #[test]
    fn encrypted_http_templates_are_not_persisted_in_the_plugin_index() {
        let dir = tempfile::tempdir().unwrap();
        let plain = json!({"id":"demo.test", "name":"匿名", "platform":"demo", "format":"http",
            "apiVersion":2,"versionCode":1,"versionName":"1","systems":[PLATFORM_CODE],"permissions":["network"],
            "domains":["demo.example.org"],"lines":[{"id":"a", "name":"A", "qualities":["320"],
            "request":{"url":"https://demo.example.org/private-path?id={id}"}}]}).to_string();
        let (file, code) = sample(&plain);
        let locked = prepare(dir.path(), file, None).unwrap();
        let unlocked =
            unlock_candidate(dir.path(), locked["token"].as_str().unwrap(), &code).unwrap();
        assert!(unlocked["manifest"].to_string().contains("private-path"));
        let staged = take_preview(unlocked["token"].as_str().unwrap()).unwrap();
        assert!(
            !serde_json::to_string(&staged.version)
                .unwrap()
                .contains("private-path")
        );
        assert_eq!(checked(&staged.version, staged.contents).unwrap(), plain);
    }
}
