//! One-way migration. Only read the old index and line identifiers. Old bundle
//! contents, URLs, paths, version counters and signing flags are never trusted.
use super::{Preview, RESERVED, Store, install, read_text, valid_id};
use serde_json::{Value, json};
use std::path::Path;

pub(super) struct Profile {
    data: bool,
    player: Option<&'static str>,
    pub custom: bool,
}

fn read_json(path: &Path) -> Option<Value> {
    let text = read_text(path, 1024 * 1024).ok()?;
    serde_json::from_str(text.trim_start_matches('\u{feff}')).ok()
}

pub(super) fn detect(folder: &Path, store: &Store) -> Option<Profile> {
    if store.migrated { return None; }
    read_profile(folder)
}

fn read_profile(folder: &Path) -> Option<Profile> {
    let old = read_json(&folder.join("state.json"))?;
    let schema = old.get("schema").map_or(Some(1), Value::as_u64)?;
    if schema == 1 {
        return old["installed"].is_object().then_some(Profile {
            data: true, player: Some("official"), custom: false,
        });
    }
    if !matches!(schema, 2 | 3) { return None; }
    let packs = old["packs"].as_array()?;
    let active = |slot: &str, kind: &str| {
        let id = old[slot].as_str().filter(|v| !v.is_empty())?;
        packs.iter().any(|p| p["id"] == id && (schema == 2 || p["kind"] == kind)).then_some(id)
    };
    let play = active("activeId", "play");
    let meta = active("activeMetaId", "meta");
    if play.is_none() && meta.is_none() { return None; }
    let player = match (schema, play) {
        (2, Some("official")) => Some("official"),
        (3, Some("play-official")) => Some("play-official"),
        _ => None,
    };
    Some(Profile {
        data: meta == Some("meta-official") || (schema == 2 && player.is_some()),
        player,
        custom: (play.is_some() && player.is_none()) || meta.is_some_and(|id| id != "meta-official"),
    })
}

impl Profile {
    pub fn pending(&self, store: &Store) -> Vec<&'static str> {
        if !self.data && self.player.is_none() { return Vec::new(); }
        RESERVED.into_iter().filter(|id| !store.legacy_handled.contains(*id) &&
            !store.plugins.iter().any(|s| s.active.platform() == *id)).collect()
    }

    fn overlay(&self, folder: &Path) -> Value {
        let Some(id) = self.player else { return Value::Null; };
        read_json(&folder.join("install").join(id).join("chain.json"))
            .or_else(|| read_json(&folder.join("chain.json")))
            .filter(|v| v["chains"].is_object()).unwrap_or_default()
    }

    fn import_routes(&self, store: &mut Store, meta: &Value, overlay: &Value) {
        let rule = self.routes(meta, overlay);
        if rule.as_object().is_some_and(|map| !map.is_empty()) {
            store.routes.entry(meta["platform"].as_str().unwrap_or_default().to_string()).or_insert(rule);
        }
        store.migrated |= !self.custom && self.pending(store).is_empty();
    }

    fn routes(&self, meta: &Value, overlay: &Value) -> Value {
        let platform = meta["platform"].as_str().unwrap_or_default();
        let mut rule = json!({});
        let lines = meta["lines"].as_array().map(Vec::as_slice).unwrap_or_default();
        if !self.data {
            rule["disabledData"] = json!(["search", "artist", "album", "charts", "hotWords", "latest",
                "playlists", "account", "lyric", "cover"]);
        }
        if self.player.is_none() {
            rule["disabled"] = lines.iter().map(|line| line["id"].clone()).collect();
            rule["fallback"] = json!([]);
            return rule;
        }
        if let Some(old) = overlay["chains"][platform].as_array() {
            let mut order: Vec<_> = lines.iter().filter(|line| line["requiresLogin"] == true)
                .filter_map(|line| line["id"].as_str()).collect();
            let mut disabled = Vec::new();
            for row in old {
                let Some(id) = row["id"].as_str() else { continue; };
                if order.contains(&id) || !lines.iter().any(|line| line["id"] == id) { continue; }
                order.push(id);
                if row["enabled"] == false { disabled.push(id); }
            }
            if !order.is_empty() { rule["order"] = json!(order); }
            if !disabled.is_empty() { rule["disabled"] = json!(disabled); }
        }
        if let Some(targets) = overlay["crossSources"][platform].as_array() {
            let mut fallback = Vec::new();
            for target in targets.iter().filter_map(Value::as_str) {
                if target == platform || !RESERVED.contains(&target) || platform == "bili" || target == "bili" { continue; }
                let Some(rows) = overlay["chains"][target].as_array() else { continue; };
                for row in rows {
                    let Some(id) = row["id"].as_str() else { continue; };
                    if row["enabled"] == false || !valid_id(id) || id.contains(':') { continue; }
                    let item = json!({"platform":target, "lineId":id});
                    if fallback.len() < 128 && !fallback.contains(&item) { fallback.push(item); }
                }
            }
            rule["fallback"] = Value::Array(fallback);
        }
        rule
    }
}

// Stopping automatic migration does not opt a newly installed platform into extra capabilities.
fn manual_profile(old: &Path, store: &Store, platform: &str) -> Option<Profile> {
    if !RESERVED.contains(&platform) || store.legacy_handled.contains(platform) { return None; }
    read_profile(old).filter(|p| p.data || p.player.is_some())
}

pub(super) fn install_selected(dir: &Path, old: &Path, store: &mut Store, preview: &Preview) -> Result<(), String> {
    let profile = if preview.expected.is_none() { manual_profile(old, store, preview.version.platform()) } else { None };
    install(dir, store, preview)?;
    if let Some(profile) = profile {
        profile.import_routes(store, &preview.version.manifest, &profile.overlay(old));
    }
    Ok(())
}

pub(super) fn apply(dir: &Path, old: &Path, store: &mut Store, batch: &[Preview]) -> Result<(), String> {
    let profile = detect(old, store).ok_or("旧版配置已变化，请刷新")?;
    let pending = profile.pending(store);
    let overlay = profile.overlay(old);
    for preview in batch {
        let version = &preview.version;
        let platform = version.platform();
        if !pending.contains(&platform) || preview.expected.is_some() || version.manifest["format"] != "script" ||
            version.id() != format!("quietmusic.{platform}") {
            return Err("只能迁移尚未安装的官方平台插件".into());
        }
        install(dir, store, preview)?;
        profile.import_routes(store, &version.manifest, &overlay);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn legacy_slots_are_opt_in_and_versions_have_separate_namespaces() {
        let dir = tempfile::tempdir().unwrap();
        let mut store = Store::default();
        let profile = |value: Value, store: &Store| {
            fs::write(dir.path().join("state.json"), value.to_string()).unwrap();
            detect(dir.path(), store)
        };
        assert!(profile(json!({"schema":3,"packs":[]}), &store).is_none());
        assert!(profile(json!({"schema":4,"installed":{}}), &store).is_none());
        assert!(profile(json!({"schema":3,"activeId":"play-official","packs":[]}), &store).is_none());
        assert!(profile(json!({"installed":{"sourceVersionCode":2026091801}}), &store).unwrap().data);
        let v2 = json!({"schema":2,"activeId":"official","packs":[{"id":"official"}]});
        assert_eq!(profile(v2, &store).unwrap().pending(&store), RESERVED);
        let custom = json!({"schema":3,"activeId":"custom","packs":[{"id":"custom","kind":"play"}]});
        let custom = profile(custom, &store).unwrap();
        assert!(custom.custom && custom.pending(&store).is_empty());
        let full = json!({"schema":3,"activeMetaId":"meta-official","activeId":"play-official",
            "packs":[{"id":"meta-official","kind":"meta","versionCode":999999999999_u64},
                     {"id":"play-official","kind":"play","dir":"invalid","updateUrl":"invalid"}]});
        let plan = profile(full.clone(), &store).unwrap();
        assert!(plan.data && plan.player.is_some());
        assert_eq!(plan.pending(&store).len(), 8);
        store.legacy_handled.insert("qq".into());
        assert_eq!(plan.pending(&store).len(), 7);
        assert!(!plan.pending(&store).contains(&"qq"));
        store.migrated = true;
        assert!(profile(full, &store).is_none());
    }

    #[test]
    fn manual_install_after_skipping_migration_inherits_the_data_only_scope() {
        let old = tempfile::tempdir().unwrap();
        let data_only = json!({"schema":3,"activeMetaId":"meta-official",
            "packs":[{"id":"meta-official","kind":"meta"}]});
        fs::write(old.path().join("state.json"), data_only.to_string()).unwrap();
        let mut store = Store { migrated: true, ..Store::default() };
        let meta = json!({"platform":"qq","lines":[{"id":"a"},{"id":"b"}]});
        let profile = manual_profile(old.path(), &store, "qq").unwrap();
        store.legacy_handled.insert("qq".into());
        profile.import_routes(&mut store, &meta, &Value::Null);
        assert_eq!(store.routes["qq"], json!({"disabled":["a","b"],"fallback":[]}));
        assert!(manual_profile(old.path(), &store, "qq").is_none());
        assert!(store.migrated);
        assert!(detect(old.path(), &store).is_none());
    }

    #[test]
    fn legacy_routes_keep_identifiers_and_permissions_without_copying_old_executors() {
        let both = Profile { data: true, player: Some("play-official"), custom: false };
        let meta = json!({"platform":"qq", "lines":[{"id":"official:qq","requiresLogin":true},
            {"id":"a"},{"id":"b"}]});
        let chain = json!({"chains":{"qq":[{"id":"b","enabled":false},{"id":"a","url":"ignored"},{"id":"old"}],
            "kw":[{"id":"kw-core"},{"id":"kw-mobile","enabled":false},{"id":"user:ignore"}]},
            "crossSources":{"qq":["kw","bili","qq"]}});
        assert_eq!(both.routes(&meta, &chain), json!({"order":["official:qq","b","a"], "disabled":["b"],
            "fallback":[{"platform":"kw","lineId":"kw-core"}]}));
        let data_only = Profile { data: true, player: None, custom: false };
        assert_eq!(data_only.routes(&meta, &chain), json!({"disabled":["official:qq","a","b"],"fallback":[]}));
        let play_only = Profile { data: false, ..both };
        assert!(play_only.routes(&meta, &Value::Null)["disabledData"].as_array().unwrap().contains(&json!("account")));
    }
}
