//! First-party, per-artifact grants. Neither the issuer key nor an unlock code
//! enters the WebView, plugin index, download URL or a third-party script.
use super::compat::SessionKey;
use super::{Store, Version, digest, is_revoked, parse, valid_platform, verify};
use crate::astral::AstralClient;
use crate::credential_store::CredentialStore;
use base64::{Engine as _, engine::general_purpose::STANDARD};
use ring::{aead, agreement, hkdf, rand};
use serde::Deserialize;
use serde_json::Value;
use std::collections::BTreeSet;
use std::path::Path;

const INVALID: &str = "官方插件授权无效，请重新获取";
const UNAVAILABLE: &str = "系统安全存储不可用，重启后需联网恢复授权";

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Offer {
    id: String,
    version_code: u64,
}

#[derive(Clone)]
pub(super) struct Grant([u8; 32]);

impl std::fmt::Debug for Grant {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("<plugin grant>")
    }
}

impl Drop for Grant {
    fn drop(&mut self) {
        self.0.fill(0);
    }
}

fn decode<const N: usize>(value: &Value) -> Result<[u8; N], String> {
    let raw = value.as_str().ok_or(INVALID)?;
    let mut bytes = [0u8; N];
    if STANDARD.decode_slice(raw, &mut bytes).map_err(|_| INVALID)? != N {
        return Err(INVALID.into());
    }
    Ok(bytes)
}

fn unwrap(
    private: agreement::EphemeralPrivateKey,
    response: &Value,
    hash: &[u8; 32],
    context: &[u8],
) -> Result<Grant, String> {
    let point = decode::<65>(&response["publicKey"])?;
    let mut sealed = decode::<60>(&response["wrapped"])?;
    let peer = agreement::UnparsedPublicKey::new(&agreement::ECDH_P256, point);
    let salt = hkdf::Salt::new(hkdf::HKDF_SHA256, hash);
    let prk = agreement::agree_ephemeral(private, &peer, |secret| salt.extract(secret)).map_err(|_| INVALID)?;
    let info = [context];
    let okm = prk.expand(&info, &aead::AES_256_GCM).map_err(|_| INVALID)?;
    let key = aead::LessSafeKey::new(okm.into());
    let (nonce, body) = sealed.split_at_mut(12);
    let nonce = aead::Nonce::try_assume_unique_for_key(nonce).map_err(|_| INVALID)?;
    let bytes = key.open_in_place(nonce, aead::Aad::from(context), body).map_err(|_| INVALID)?;
    let grant = Grant((*bytes).try_into().map_err(|_| INVALID)?);
    bytes.fill(0);
    Ok(grant)
}

async fn acquire(client: &AstralClient, id: &str, code: u64, hash: &str) -> Result<Grant, String> {
    if !id.strip_prefix("quietmusic.").is_some_and(valid_platform) || code == 0
        || hash.len() != 64 || !hash.bytes().all(|byte| byte.is_ascii_hexdigit())
    {
        return Err(INVALID.into());
    }
    let mut salt = [0; 32];
    for (index, byte) in salt.iter_mut().enumerate() {
        *byte = u8::from_str_radix(&hash[2 * index..2 * index + 2], 16).map_err(|_| INVALID)?;
    }
    let private = agreement::EphemeralPrivateKey::generate(&agreement::ECDH_P256, &rand::SystemRandom::new())
        .map_err(|_| INVALID)?;
    let point = private.compute_public_key().map_err(|_| INVALID)?;
    let response = client.plugin_grant(id, code, hash, &STANDARD.encode(point.as_ref())).await?;
    let context = format!("QuietMusic/official/device/v1\n{id}\n{code}\n{hash}");
    unwrap(private, &response, &salt, context.as_bytes())
}

pub(super) async fn stage(
    client: &AstralClient,
    offer: Offer,
    source: String,
    contents: &str,
) -> Result<Version, String> {
    if !contents.starts_with("QTENC1.") {
        return Err("官方插件缺少加密标识".into());
    }
    let sha256 = digest(contents.as_bytes());
    let grant = acquire(client, &offer.id, offer.version_code, &sha256).await?;
    let key = SessionKey::from_bytes(&grant.0)?;
    let manifest = parse(&key.open(contents)?)?;
    if manifest["format"] != "script" || manifest["id"] != offer.id || manifest["versionCode"] != offer.version_code {
        return Err("授权与官方插件签名不匹配".into());
    }
    Ok(Version {
        manifest,
        sha256,
        source_url: Some(source),
        encrypted: true,
        managed: true,
        paused: false,
        key: Some(key),
        pending_grant: Some(grant),
    })
}

impl Version {
    pub(super) fn official(&self) -> bool {
        self.managed && self.encrypted && self.manifest["format"] == "script"
            && self.id() == format!("quietmusic.{}", self.platform())
            && valid_platform(self.platform())
    }

    pub(super) async fn renew(&self, client: &AstralClient) -> Result<Grant, String> {
        if !self.official() {
            return Err(INVALID.into());
        }
        acquire(client, self.id(), self.code(), &self.sha256).await
    }

    pub(super) fn accept(&mut self, dir: &Path, grant: Grant) -> Result<(), String> {
        self.key = Some(SessionKey::from_bytes(&grant.0)?);
        verify(dir, self)?;
        self.paused = false;
        self.pending_grant = Some(grant);
        Ok(())
    }
}

fn target(hash: &str) -> String {
    format!("qt-music:plugin:{hash}")
}

// Validate against the installed signed file before accepting a stored key.
// A stale OS credential should never prevent an online repair.
pub(super) fn cached(dir: &Path, version: &Version, vault: &dyn CredentialStore) -> Option<SessionKey> {
    if !version.official() || version.paused {
        return None;
    }
    let mut encoded = vault.read(&target(&version.sha256)).ok()??.into_bytes();
    let mut raw = Grant([0; 32]);
    let decoded = STANDARD.decode_slice(&encoded, &mut raw.0);
    encoded.fill(0);
    if decoded != Ok(32) {
        return None;
    }
    let mut candidate = version.clone();
    candidate.key = Some(SessionKey::from_bytes(&raw.0).ok()?);
    verify(dir, &candidate).ok()?;
    candidate.key
}

// Only called on a blocking worker while the plugin store is serialized.
pub(super) fn restore(dir: &Path, store: &mut Store, vault: &dyn CredentialStore) {
    for slot in &mut store.plugins {
        let current = &mut slot.active;
        if !slot.enabled || current.key.is_some()
            || is_revoked(&store.revoked_versions, current)
        {
            continue;
        }
        current.key = cached(dir, current, vault);
    }
}

pub(super) fn retained(store: &Store) -> BTreeSet<String> {
    store.plugins.iter()
        .flat_map(|slot| std::iter::once(&slot.active).chain(&slot.previous))
        .filter(|v| v.official() && !v.paused && !is_revoked(&store.revoked_versions, v))
        .map(|v| v.sha256.clone())
        .collect()
}

// Persist credentials only after the file and index commit. Keep the previous
// version available for offline rollback. Third-party codes are session-only.
pub(super) fn commit(old: BTreeSet<String>, store: &mut Store, vault: &dyn CredentialStore) {
    let keep = retained(store);
    for hash in old.difference(&keep) {
        if vault.delete(&target(hash)).is_err() {
            log::warn!("系统未能移除旧插件授权");
        }
    }
    for slot in &mut store.plugins {
        if is_revoked(&store.revoked_versions, &slot.active) {
            slot.active.key = None;
        }
        if let Some(grant) = slot.active.pending_grant.take()
            && keep.contains(&slot.active.sha256)
            && vault.write(&target(&slot.active.sha256), &STANDARD.encode(grant.0)).is_err()
        {
            log::warn!("{UNAVAILABLE}");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::credential_store::{CredentialError, CredentialStore};
    use serde_json::json;
    use std::sync::Mutex;

    #[test]
    fn grant_is_bound_to_the_client_and_file_context() {
        let random = rand::SystemRandom::new();
        let client = agreement::EphemeralPrivateKey::generate(&agreement::ECDH_P256, &random).unwrap();
        let server = agreement::EphemeralPrivateKey::generate(&agreement::ECDH_P256, &random).unwrap();
        let peer = client.compute_public_key().unwrap();
        let server_point = server.compute_public_key().unwrap();
        let salt = [4u8; 32];
        let context = b"QuietMusic/official/device/v1\nquietmusic.qq\n42\nhash";
        let shared = agreement::agree_ephemeral(
            server,
            &agreement::UnparsedPublicKey::new(&agreement::ECDH_P256, peer.as_ref()),
            |s| hkdf::Salt::new(hkdf::HKDF_SHA256, &salt).extract(s),
        ).unwrap();
        let info = [context.as_slice()];
        let okm = shared.expand(&info, &aead::AES_256_GCM).unwrap();
        let key = aead::LessSafeKey::new(okm.into());
        let mut payload = vec![5u8; 32];
        let nonce = [6u8; 12];
        key.seal_in_place_append_tag(
            aead::Nonce::assume_unique_for_key(nonce), aead::Aad::from(context.as_slice()), &mut payload,
        ).unwrap();
        let response = json!({
            "publicKey": STANDARD.encode(server_point.as_ref()),
            "wrapped": STANDARD.encode([nonce.as_slice(), &payload].concat()),
        });
        let unrelated = agreement::EphemeralPrivateKey::generate(&agreement::ECDH_P256, &random).unwrap();
        assert!(unwrap(unrelated, &response, &salt, context).is_err());
        assert_eq!(unwrap(client, &response, &salt, context).unwrap().0, [5u8; 32]);
    }

    #[derive(Default)]
    struct Vault(Mutex<Option<String>>);

    impl CredentialStore for Vault {
        fn read(&self, target: &str) -> Result<Option<String>, CredentialError> {
            assert!(target.starts_with("qt-music:plugin:"));
            Ok(self.0.lock().unwrap().clone())
        }
        fn write(&self, _: &str, value: &str) -> Result<(), CredentialError> {
            *self.0.lock().unwrap() = Some(value.to_owned());
            Ok(())
        }
        fn delete(&self, _: &str) -> Result<(), CredentialError> {
            *self.0.lock().unwrap() = None;
            Ok(())
        }
    }

    #[test]
    fn grants_are_excluded_from_state_and_removed_on_lock_revocation_and_uninstall() {
        let vault = Vault::default();
        for action in ["lock", "revoke", "uninstall"] {
            let mut store = Store::default();
            let hash = "a".repeat(64);
            let mut slot: super::super::Slot = serde_json::from_value(json!({
                "manifest":{"id":"quietmusic.qq","format":"script","platform":"qq","versionCode":42},
                "sha256":hash, "enabled":true, "pinned":false, "encrypted":true, "managed":true,
            })).unwrap();
            slot.active.pending_grant = Some(Grant([7; 32]));
            store.plugins.push(slot);
            assert!(!serde_json::to_string(&store).unwrap().contains(&STANDARD.encode([7u8; 32])));
            commit(BTreeSet::new(), &mut store, &vault);
            let before = retained(&store);
            assert!(vault.read(&target(&hash)).unwrap().is_some());
            match action {
                "lock" => store.plugins[0].active.paused = true,
                "revoke" => { store.revoked_versions.insert("quietmusic.qq".into(), BTreeSet::from([42])); }
                _ => store.plugins.clear(),
            }
            commit(before, &mut store, &vault);
            assert!(vault.read(&target(&hash)).unwrap().is_none());
        }
    }
}
