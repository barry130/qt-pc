//! Optional sidecar for upgrades without a reachable plugin service. The eight
//! filenames are fixed. Neither an editable index nor a path supplied by the UI
//! can authorize a plugin, and an existing revocation is still binding.
use super::{MAX_SIZE, RESERVED, digest, parse, read_text};
use serde_json::{Value, json};
use std::path::Path;

pub(super) fn read(folder: &Path, platform: &str) -> Result<String, String> {
    if !RESERVED.contains(&platform) {
        return Err("离线平台标识无效".into());
    }
    let path = folder.join(format!("quietmusic.{platform}.qtplugin"));
    if !folder.symlink_metadata().is_ok_and(|m| m.is_dir())
        || !path.symlink_metadata().is_ok_and(|m| m.is_file())
    {
        return Err("找不到对应的离线插件文件".into());
    }
    read_text(&path, MAX_SIZE)
}

fn entry(folder: &Path, platform: &str) -> Result<Value, String> {
    let contents = read(folder, platform)?;
    let mut manifest = parse(&contents)?;
    if manifest["format"] != "script" || manifest["platform"] != platform {
        return Err("离线插件与平台不匹配".into());
    }
    manifest["url"] = json!("");
    manifest["size"] = contents.len().into();
    manifest["sha256"] = digest(contents.as_bytes()).into();
    Ok(manifest)
}

pub(super) fn catalog(folder: &Path) -> Result<Value, String> {
    let mut plugins = Vec::new();
    let mut invalid = Vec::new();
    for platform in RESERVED {
        if folder.join(format!("quietmusic.{platform}.qtplugin")).symlink_metadata().is_err() {
            continue;
        }
        match entry(folder, platform) {
            Ok(item) => plugins.push(item),
            Err(_) => invalid.push(platform),
        }
    }
    if !invalid.is_empty() && plugins.is_empty() {
        return Err("离线插件未通过签名、平台或版本校验，请使用与客户端配套的文件".into());
    }
    Ok(json!({
        "schema": 4, "hostApiVersion": super::HOST_API_VERSION,
        "offline": true, "plugins": plugins, "invalid": invalid,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ignore_indexes_and_reject_unsigned_or_misdirected_files() {
        let dir = tempfile::tempdir().unwrap();
        let folder = dir.path();
        std::fs::write(folder.join("plugins.json"), r#"{"plugins":[{"id":"quietmusic.qq"}]}"#).unwrap();
        assert_eq!(catalog(folder).unwrap()["plugins"], json!([]));
        assert!(read(folder, "../qq").is_err());
        std::fs::write(folder.join("quietmusic.qq.qtplugin"), "/*__QT_PLUGIN__{}*/").unwrap();
        assert!(catalog(folder).is_err());
    }
}
