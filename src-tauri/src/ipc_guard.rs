//! The hidden plugin window may request public data, open a verified script, and report
//! that the current revision failed to load. Only the main window can manage installations.
//! Tauri plugin commands are governed by their own capabilities.

use tauri::ipc::Invoke;
use tauri::Runtime;

use crate::lyric_window::LYRIC_WINDOW_LABEL;
use crate::source_window::SOURCE_ENGINE_LABEL;

/// 受限窗口只执行已验签的官方代码，第三方脚本只交给 QuickJS。
pub(crate) const RESTRICTED_WINDOW: &str = SOURCE_ENGINE_LABEL;
pub(crate) const ISLAND_WINDOW_LABEL: &str = "island";

/// 受限窗口允许调用的应用命令 —— 即引擎页 `source_engine_page.html` 实际用到的全集。
///
/// 改动引擎页时如果新增了 invoke 目标，必须同步登记到这里，否则该调用会在
/// 运行期被拒绝（日志里会打印 `[ipc] 拒绝来自窗口 …`）。
pub(crate) const ENGINE_ALLOWED_COMMANDS: &[&str] = &[
    // 音源脚本唯一的网络出口（内部已做协议/内网校验）
    "builtin_request",
    "source_state",
    "source_policy_get",
    "source_plugin_read",
    "source_plugin_external",
    "source_plugin_identified",
    "source_plugin_failed",
    "source_plugin_report",
];

/// 独立歌词窗口仅保留真实 entry / hook / 播放与歌词加载链所需命令。
/// 不复用引擎白名单：例如 builtin_request / 包安装不是歌词窗口的职责。
const LYRICS_ALLOWED_COMMANDS: &[&str] = &[
    "write_log",
    "set_webview_memory_low",
    "get_playback_state",
    "get_queue",
    "next",
    "previous",
    "pause",
    "resume",
    "broadcast_pause",
    "broadcast_resume",
    "get_desktop_lyric_state",
    "hide_desktop_lyric",
    "set_desktop_lyric_locked",
    "set_desktop_lyric_style",
    "set_desktop_lyric_bounds",
    "open_lyric_settings",
    "get_lyric_offset",
    "set_lyric_offset",
    "get_lyric",
    "read_local_lyric",
    "save_lyric",
    "resolve_local_file",
    // registry ensure → migrateStaleQualities 的既有音质运行时同步路径。
    "set_source_qualities",
    // 音源账户/品质的前端业务；敏感原生命名空间由通用设置 helper 另行拒绝。
    "get_setting",
    "set_setting",
];

/// 插件/核心命令交给 Tauri ACL；引擎与歌词窗口各自默认拒绝其他应用命令。
pub(crate) fn is_allowed(label: &str, command: &str) -> bool {
    if command.contains(':') {
        return true;
    }
    if command.starts_with("source_plugin_") {
        return if ENGINE_ALLOWED_COMMANDS.contains(&command) {
            label == RESTRICTED_WINDOW
        } else {
            label == "main"
        };
    }
    match label {
        RESTRICTED_WINDOW => ENGINE_ALLOWED_COMMANDS.contains(&command),
        LYRIC_WINDOW_LABEL => LYRICS_ALLOWED_COMMANDS.contains(&command),
        ISLAND_WINDOW_LABEL => matches!(
            command,
            "write_log" | "set_webview_memory_low" | "island_action"
                | "set_island_expanded" | "set_island_enabled" | "get_island_options"
                | "sample_island_monitor"
        ),
        _ => true,
    }
}

/// Gate both generic get_setting and set_setting before touching the database.
/// Native-owned namespaces have dedicated, redacted IPC APIs instead.
pub(crate) fn authorize_generic_setting(key: &str) -> Result<(), String> {
    let key = key.trim().to_ascii_lowercase();
    if ["ai", "astral", "scrobble", "credentials", "native"]
        .iter()
        .any(|namespace| key == *namespace || key.starts_with(&format!("{namespace}.")))
    {
        return Err("该设置属于原生敏感命名空间，请使用专用接口".into());
    }
    // sourceAuth.accounts is deliberately owned by the frontend auth business.
    Ok(())
}

/// 把 `tauri::generate_handler!` 包成带授权的 handler。
pub(crate) fn guarded<R, F>(handler: F) -> impl Fn(Invoke<R>) -> bool + Send + Sync + 'static
where
    R: Runtime,
    F: Fn(Invoke<R>) -> bool + Send + Sync + 'static,
{
    move |invoke: Invoke<R>| {
        let command = invoke.message.command().to_owned();
        let label = invoke.message.webview_ref().label().to_owned();
        if !is_allowed(&label, &command) {
            log::warn!("[ipc] 拒绝来自窗口 {label} 的命令 {command}");
            invoke
                .resolver
                .reject(format!("命令 {command} 不允许从窗口 {label} 调用"));
            return true;
        }
        handler(invoke)
    }
}

#[cfg(test)]
mod tests {
    use super::{authorize_generic_setting, is_allowed, ENGINE_ALLOWED_COMMANDS, RESTRICTED_WINDOW};

    #[test]
    fn generic_settings_reject_native_namespaces_but_keep_frontend_source_accounts() {
        for key in [
            "ai.profiles", "ai.apiKey", "ai.activeProfile", "ai.futureCredential", "ai",
            "astral.session", "astral.futureCredential", "astral",
            "scrobble.lastfm.apiSecret", "scrobble.listenbrainz.token",
            "credentials.astral", "native.credentials", " AI.PROFILES ",
        ] {
            assert!(authorize_generic_setting(key).is_err(), "generic settings exposed native namespace {key}");
        }
        for key in [
            "sourceAuth.accounts", "sourceAuth.toggles", "sourceAuth.useMeta", "sourceAuth.usePlay",
            "appearance", "lyric.window", "quality", "like.sync.seq", "dailyRecommend.mode",
            "subtitle.liveEngine",
            "aiTheme", "astralux.preference", "scrobbleNotes",
        ] {
            assert!(authorize_generic_setting(key).is_ok(), "designed frontend setting {key} must remain available");
        }
    }

    #[test]
    fn engine_window_is_denied_by_default() {
        // 引擎窗口能碰到的"本机执行/数据破坏"类命令，必须全部被拒
        for cmd in [
            "run_update_installer",
            "download_update_file",
            "run_update_browser",
            "delete_local_tracks",
            "delete_downloads",
            "choose_download_dir",
            "astral_upload_avatar",
            "set_setting",
            "save_shortcuts",
            "source_plugin_install",
            "source_plugin_migrate",
            "source_plugin_change",
            "source_plugin_stage",
            "source_plugin_file",
            "source_plugin_decrypt",
            "source_plugin_discard",
            "source_plugin_unlock",
            "source_plugin_repositories",
            "source_plugin_catalog",
            "source_plugin_routes",
            "source_plugin_sync",
        ] {
            assert!(
                !is_allowed(RESTRICTED_WINDOW, cmd),
                "{cmd} 不应允许引擎窗口调用"
            );
        }
    }

    #[test]
    fn engine_window_keeps_its_own_commands() {
        for cmd in ENGINE_ALLOWED_COMMANDS {
            assert!(is_allowed(RESTRICTED_WINDOW, cmd), "{cmd} 是引擎页要用的");
        }
    }

    #[test]
    fn plugin_commands_go_to_tauri_acl() {
        // 事件是引擎页与主窗口 RPC 的命脉，必须原样放行
        assert!(is_allowed(RESTRICTED_WINDOW, "plugin:event|listen"));
        assert!(is_allowed(RESTRICTED_WINDOW, "plugin:event|emit_to"));
        assert!(is_allowed(RESTRICTED_WINDOW, "core:window|hide"));
    }

    #[test]
    fn lyrics_window_denies_unrelated_native_capabilities() {
        for command in [
            "run_update_installer", "download_update_file", "delete_local_tracks",
            "delete_downloads", "source_install", "source_uninstall_pack", "builtin_request",
            "astral_login", "astral_upload_avatar", "ai_chat", "diagnostics_export",
            "future_native_command", "source_plugin_failed",
            "broadcast_play", "broadcast_refresh_lines", "live_subtitles_start",
        ] {
            assert!(!is_allowed("lyrics", command), "lyrics exposed {command}");
        }
    }

    #[test]
    fn lyrics_window_keeps_entry_playback_drag_style_and_lyric_loading_commands() {
        // Commands exercised by entries/lyric.tsx + boot.ts, LyricWindow,
        // useLyricOffset and localOnline/sourceRegistry. Not derived from the allowlist.
        for command in [
            "write_log", "set_webview_memory_low", "get_playback_state", "get_queue",
            "next", "previous", "pause", "resume", "broadcast_pause", "broadcast_resume", "get_desktop_lyric_state",
            "hide_desktop_lyric", "set_desktop_lyric_locked", "set_desktop_lyric_style",
            "set_desktop_lyric_bounds", "open_lyric_settings", "get_lyric_offset",
            "set_lyric_offset", "get_lyric", "read_local_lyric", "save_lyric",
            "resolve_local_file", "get_setting", "set_setting", "set_source_qualities",
            "plugin:event|listen", "plugin:event|emit_to", "core:window|start_dragging",
            "core:window|set_size", "core:window|outer_position",
        ] {
            assert!(is_allowed("lyrics", command), "lyrics lost required command {command}");
        }
    }

    #[test]
    fn island_only_controls_its_window_and_transport() {
        for cmd in ["write_log", "set_webview_memory_low", "island_action",
                    "set_island_expanded", "set_island_enabled", "get_island_options",
                    "sample_island_monitor"] {
            assert!(is_allowed("island", cmd));
        }
        assert!(!is_allowed("island", "set_island_options"));
        assert!(!is_allowed(RESTRICTED_WINDOW, "island_action"));
        assert!(!is_allowed(RESTRICTED_WINDOW, "sample_island_monitor"));
        for cmd in ["get_setting", "source_plugin_file", "builtin_request", "get_queue",
                    "run_update_installer", "delete_local_tracks"] {
            assert!(!is_allowed("island", cmd));
        }
    }

    #[test]
    fn other_windows_are_untouched() {
        // 主窗口/迷你播放器行为不变；歌词窗口已单独限定其真实命令链。
        for cmd in [
            "run_update_installer",
            "builtin_request",
            "delete_local_tracks",
            "set_setting",
        ] {
            assert!(is_allowed("main", cmd), "main 窗口的 {cmd} 不应受影响");
            assert!(is_allowed("mini", cmd), "mini 窗口的 {cmd} 不应受影响");
        }
    }
}
