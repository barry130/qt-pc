//! Shared parent directory for managed Whisper and SenseVoice assets.
use std::fs::{self, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};

use tauri::{AppHandle, State};
use tauri_plugin_dialog::DialogExt;

use crate::audio::live_subtitles;
use crate::db::{store, Database};
use crate::{app_paths, podcast_subtitles, AppState};

const DIRECTORY_KEY: &str = "native.subtitleModelDirectory";

pub(crate) fn root(app: &AppHandle, db: Option<&Database>) -> Result<PathBuf, String> {
    resolve_root(db, || app_paths::data_root(app))
}

fn resolve_root(
    db: Option<&Database>,
    default: impl FnOnce() -> PathBuf,
) -> Result<PathBuf, String> {
    let value = match db {
        Some(db) => db.with(|conn| store::get_setting(conn, DIRECTORY_KEY))?,
        None => None,
    };
    let Some(value) = value else {
        return Ok(default());
    };
    let path = PathBuf::from(value);
    if !path.is_absolute() {
        return Err("已保存的字幕模型目录无效，请恢复默认目录".into());
    }
    // Keep the selected path even when a removable drive is temporarily unavailable.
    Ok(path)
}

fn path_string(path: &Path) -> Result<String, String> {
    path.to_str()
        .map(str::to_owned)
        .ok_or_else(|| "字幕模型目录路径无法编码".into())
}

fn write_probe(probe: &Path) -> io::Result<()> {
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(probe)?;
    let written = file.write_all(&[0]).and_then(|()| file.sync_all());
    drop(file);
    let removed = fs::remove_file(probe);
    written.and(removed)
}

fn validate_directory(path: &Path) -> Result<String, String> {
    if !path.is_absolute() {
        return Err("请选择绝对路径的字幕模型目录".into());
    }
    let value = path_string(path)?;
    drop(fs::read_dir(path).map_err(|e| format!("无法访问字幕模型目录：{e}"))?);
    let probe = path.join(format!(
        ".qt-subtitle-directory-probe-{:016x}",
        fastrand::u64(..)
    ));
    write_probe(&probe).map_err(|e| format!("字幕模型目录无法完成写入检查：{e}"))?;
    Ok(value)
}

fn with_idle<T>(work: impl FnOnce() -> Result<T, String>) -> Result<T, String> {
    // Lock order: Whisper job → SenseVoice job → live session (status) / settings DB.
    // The installers resolve their paths under their own job locks. Live start holds
    // the SenseVoice job lock through registering its session, so it cannot slip
    // between this idle check and the configuration write.
    podcast_subtitles::with_idle(|| {
        live_subtitles::install::with_install_state(|downloading| {
            if downloading {
                return Err("正在下载 SenseVoice 模型，请等待完成或取消".into());
            }
            if live_subtitles::status().active {
                return Err("请先停止实时字幕再更换模型目录".into());
            }
            work()
        })
    })
}

fn choose_directory(
    db: &Database,
    reset: bool,
    default: impl FnOnce() -> PathBuf,
    pick: impl FnOnce() -> Result<Option<PathBuf>, String>,
) -> Result<Option<String>, String> {
    with_idle(|| Ok(()))?;
    let path = if reset {
        default()
    } else {
        let Some(path) = pick()? else {
            return Ok(None);
        };
        path
    };
    // The dialog and the filesystem probe can both take time. Check the jobs again
    // and hold their locks through the write, without blocking starts during either.
    let value = validate_directory(&path)?;
    with_idle(|| {
        db.with(|conn| {
            if reset {
                conn.execute("DELETE FROM settings WHERE key = ?1", [DIRECTORY_KEY])?;
                Ok(())
            } else {
                store::set_setting(conn, DIRECTORY_KEY, &value)
            }
        })?;
        Ok(Some(value))
    })
}

#[tauri::command(rename = "subtitle_model_directory")]
pub fn cmd_subtitle_model_directory(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<String, String> {
    path_string(&root(&app, state.db.as_deref())?)
}

#[tauri::command(rename = "choose_subtitle_model_directory")]
pub async fn cmd_choose_subtitle_model_directory(
    app: AppHandle,
    state: State<'_, AppState>,
    reset: bool,
) -> Result<Option<String>, String> {
    let db = state.db.as_ref().ok_or("数据库不可用")?.clone();
    tauri::async_runtime::spawn_blocking(move || {
        choose_directory(
            &db,
            reset,
            || app_paths::data_root(&app),
            || {
                let mut dialog = app.dialog().file().set_title("选择本地字幕模型下载目录");
                if let Some(current) = root(&app, Some(&db)).ok().filter(|path| path.is_dir()) {
                    dialog = dialog.set_directory(current);
                }
                dialog
                    .blocking_pick_folder()
                    .map(|picked| picked.into_path().map_err(|_| "文件夹路径无效".into()))
                    .transpose()
            },
        )
    })
    .await
    .map_err(|e| format!("字幕模型目录处理失败：{e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::audio::AudioFx;
    use live_subtitles::{LiveCue, SessionOptions, WindowTranscriber};
    use std::sync::atomic::AtomicBool;
    use std::sync::{Arc, Mutex};

    // The production live slot is process-wide. The test that activates it must
    // not race the other picker tests when the suite runs in parallel.
    static PICKER_TESTS: Mutex<()> = Mutex::new(());

    fn fixture() -> PathBuf {
        let path = crate::public_test_fixture::root()
            .join(format!("subtitle-models-{:016x}", fastrand::u64(..)));
        fs::create_dir(&path).unwrap();
        path
    }

    fn mkdir(path: PathBuf) -> PathBuf {
        fs::create_dir_all(&path).unwrap();
        path
    }

    #[test]
    fn unset_root_uses_the_existing_app_data_location() {
        let db = Database::open_in_memory().unwrap();
        let default = fixture();
        assert_eq!(
            resolve_root(Some(&db), || default.clone()).unwrap(),
            default
        );
        assert_eq!(resolve_root(None, || default.clone()).unwrap(), default);
        assert!(crate::ipc_guard::authorize_generic_setting(DIRECTORY_KEY).is_err());
    }

    #[test]
    fn custom_root_reopens_and_reset_preserves_both_directories() {
        let _guard = PICKER_TESTS.lock().unwrap();
        let work = fixture();
        let default = mkdir(work.join("app-data"));
        let custom = mkdir(work.join("自定义 模型目录"));
        let old_model = mkdir(default.join("offline-whisper")).join("old.bin");
        fs::write(&old_model, b"previous fixture").unwrap();
        let new_model = mkdir(custom.join("live-subtitles")).join("custom.fixture");
        fs::write(&new_model, b"custom fixture").unwrap();
        let db_path = work.join("settings.sqlite");

        let db = Database::open(&db_path).unwrap();
        assert_eq!(
            choose_directory(&db, false, || default.clone(), || Ok(Some(custom.clone()))).unwrap(),
            Some(path_string(&custom).unwrap())
        );
        drop(db);
        let db = Database::open(&db_path).unwrap();
        assert_eq!(resolve_root(Some(&db), || default.clone()).unwrap(), custom);
        assert_eq!(fs::read(&old_model).unwrap(), b"previous fixture");
        assert_eq!(
            choose_directory(
                &db,
                true,
                || default.clone(),
                || panic!("reset opened a picker")
            )
            .unwrap(),
            Some(path_string(&default).unwrap())
        );
        drop(db);
        let db = Database::open(&db_path).unwrap();
        assert_eq!(
            resolve_root(Some(&db), || default.clone()).unwrap(),
            default
        );
        assert_eq!(fs::read(&old_model).unwrap(), b"previous fixture");
        assert_eq!(fs::read(&new_model).unwrap(), b"custom fixture");
        assert_eq!(fs::read_dir(&custom).unwrap().count(), 1);
        assert_eq!(fs::read_dir(&default).unwrap().count(), 1);
    }

    #[test]
    fn cancelled_or_invalid_selection_preserves_saved_root() {
        let _guard = PICKER_TESTS.lock().unwrap();
        let db = Database::open_in_memory().unwrap();
        let work = fixture();
        let previous = mkdir(work.join("previous"));
        let default = mkdir(work.join("app-data"));
        choose_directory(
            &db,
            false,
            || default.clone(),
            || Ok(Some(previous.clone())),
        )
        .unwrap();
        assert_eq!(
            choose_directory(&db, false, || default.clone(), || Ok(None)).unwrap(),
            None
        );
        assert!(choose_directory(
            &db,
            false,
            || default.clone(),
            || Err("picker failed".into())
        )
        .is_err());
        let file = work.join("plain-file");
        fs::write(&file, b"existing").unwrap();
        for invalid in [PathBuf::from("relative"), work.join("absent"), file.clone()] {
            assert!(
                choose_directory(&db, false, || default.clone(), || Ok(Some(invalid))).is_err()
            );
        }
        assert_eq!(resolve_root(Some(&db), || default).unwrap(), previous);
        assert_eq!(fs::read(file).unwrap(), b"existing");
        assert_eq!(fs::read_dir(previous).unwrap().count(), 0);
        assert!(!work.join("absent").exists());
    }

    #[test]
    fn write_probe_owns_only_files_created_by_this_call() {
        let root = fixture();
        let previous = root.join("existing.probe");
        fs::write(&previous, b"unrelated bytes").unwrap();
        assert_eq!(
            write_probe(&previous).unwrap_err().kind(),
            io::ErrorKind::AlreadyExists
        );
        assert_eq!(fs::read(&previous).unwrap(), b"unrelated bytes");
        write_probe(&root.join("new.probe")).unwrap();
        assert_eq!(fs::read_dir(&root).unwrap().count(), 1);
    }

    struct NoopTranscriber;
    impl WindowTranscriber for NoopTranscriber {
        fn transcribe(&self, _: &[u8], _: &str, _: &AtomicBool) -> Result<Vec<LiveCue>, String> {
            Ok(Vec::new())
        }
    }

    struct LiveSession {
        fx: AudioFx,
        id: u64,
    }
    impl LiveSession {
        fn start() -> Self {
            let fx = AudioFx::new();
            let status = live_subtitles::install::with_install_state(|_| {
                live_subtitles::start(
                    &fx,
                    SessionOptions {
                        language: String::new(),
                        window_ms: 2000,
                    },
                    |_| Arc::new(NoopTranscriber),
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
    impl Drop for LiveSession {
        fn drop(&mut self) {
            let _ = live_subtitles::stop(&self.fx, Some(self.id));
        }
    }

    #[test]
    fn live_activity_before_open_and_during_picker_cannot_change_root() {
        let _guard = PICKER_TESTS.lock().unwrap();
        let db = Database::open_in_memory().unwrap();
        let default = fixture();
        let picked = fixture();
        let mut session = None;
        let error = choose_directory(
            &db,
            false,
            || default.clone(),
            || {
                session = Some(LiveSession::start());
                Ok(Some(picked.clone()))
            },
        )
        .unwrap_err();
        assert!(error.contains("停止实时字幕"));
        assert!(choose_directory(
            &db,
            false,
            || default.clone(),
            || panic!("picker opened while busy")
        )
        .is_err());
        assert!(choose_directory(
            &db,
            true,
            || panic!("reset resolved while busy"),
            || Ok(None)
        )
        .is_err());
        assert_eq!(
            resolve_root(Some(&db), || default.clone()).unwrap(),
            default
        );
        drop(session);
        assert!(
            choose_directory(&db, false, || default, || Ok(Some(picked)))
                .unwrap()
                .is_some()
        );
    }
}
