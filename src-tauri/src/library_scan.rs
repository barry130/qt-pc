//! 本地音乐库扫描服务。
//!
//! Tauri command 只负责把 IPC 参数交给本服务并转发进度事件；目录校验、文件扫描、
//! 分段写库和缺失标记全部留在这里，因此可在没有 Tauri runtime 的情况下单测。

use std::path::Path;
use std::time::{Duration, Instant};

use crate::db::Database;
use crate::local::{self, ScanFilter};
use crate::provider::types::Track;

/// 单进程 SQLite 连接的单次事务最大写入数。写完一段立即释放锁，让音频引擎的
/// `persist_state` 等读写可以插队；不能把整库扫描的数千条记录放进一个事务。
const UPSERT_CHUNK: usize = 500;
/// UI 更新节流：整盘扫描时避免每个目录项各发一次跨窗口事件。
const PROGRESS_INTERVAL: Duration = Duration::from_millis(200);

#[derive(Debug, Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScanLibraryRequest {
    pub dirs: Vec<String>,
    #[serde(default)]
    pub min_duration_secs: Option<u64>,
    #[serde(default)]
    pub min_size_bytes: Option<u64>,
}

impl ScanLibraryRequest {
    pub fn filter(&self) -> ScanFilter {
        ScanFilter {
            min_duration_secs: self.min_duration_secs.unwrap_or(0),
            min_size_bytes: self.min_size_bytes.unwrap_or(0),
        }
    }
}

/// 可直接序列化给前端的扫描进度，避免 command 自己拼 JSON。
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScanProgress {
    pub visited: usize,
    pub found: usize,
    pub current: String,
}

/// 检查用户选择的每个扫描根目录。这个校验必须在扫描前完成，避免一半目录已经
/// 写库后才向用户报告另一个目录不存在。
pub fn validate_dirs(dirs: &[String]) -> Result<(), String> {
    for dir in dirs {
        let path = Path::new(dir);
        if let Err(error) = std::fs::read_dir(path) {
            let reason = if error.kind() == std::io::ErrorKind::PermissionDenied {
                "没有读取权限"
            } else if dir.starts_with(r"\\") || dir.starts_with("//") {
                "网络目录不可达"
            } else if cfg!(windows)
                && path
                    .ancestors()
                    .find(|parent| parent.parent().is_none())
                    .is_some_and(|root| root.has_root() && !root.exists())
            {
                "磁盘离线，请重新连接"
            } else if error.kind() == std::io::ErrorKind::NotFound {
                "目录不存在"
            } else {
                "无法读取目录"
            };
            return Err(format!("{reason}: {dir} ({error})"));
        }
    }
    Ok(())
}

/// 扫描、分段写入并刷新缺失标记。
///
/// `on_progress` 在执行本函数的 blocking worker 上调用；调用方若向 Tauri 发事件，
/// 只应做非阻塞 emit。任一分段写入失败时不会执行 `mark_missing_local_tracks`，否则
/// 不完整的 present 集合会误把尚未写入的旧曲目标记成缺失。
pub fn scan_and_persist(
    db: &Database,
    request: &ScanLibraryRequest,
    mut on_progress: impl FnMut(ScanProgress),
) -> Result<Vec<Track>, String> {
    validate_dirs(&request.dirs)?;

    let mut last_emit: Option<Instant> = None;
    let (rows, skipped) = local::scan_with_coverage(
        &request.dirs,
        request.filter(),
        |visited, found, current| {
            if last_emit.is_none_or(|at| at.elapsed() >= PROGRESS_INTERVAL) {
                last_emit = Some(Instant::now());
                on_progress(ScanProgress {
                    visited,
                    found,
                    current: current.to_string_lossy().into_owned(),
                });
            }
        },
    );
    let present = rows.iter().map(|row| row.id.clone()).collect();

    let mut index = local::ScanLyrics::default();
    let mut written = 0;
    for chunk in rows.chunks(UPSERT_CHUNK) {
        let lyrics = collect_local_lyrics(chunk, &mut index);
        if let Err(err) = db.with(|conn| {
            crate::db::store::upsert_local_tracks(conn, chunk)?;
            written += persist_local_lyrics(conn, &lyrics);
            Ok::<(), rusqlite::Error>(())
        }) {
            log::error!("[local] 分段入库失败（段含 {} 条）: {err}", chunk.len());
            return Err(err);
        }
    }

    validate_dirs(&request.dirs)?;
    db.with(|conn| {
        crate::db::store::reconcile_local_cue_tracks(conn, &rows)?;
        crate::db::store::touch_scan_dirs(conn, &request.dirs)?;
        let missing =
            crate::db::store::mark_missing_local_tracks(conn, &request.dirs, &present, &skipped)?;
        if missing > 0 {
            log::info!("[local] 标记缺失曲目 {missing} 条");
        }
        if written > 0 {
            log::info!("[local] 本地歌词入库 {written} 条");
        }
        crate::db::store::query_local_tracks(conn)
    })
}

pub(crate) fn collect_local_lyrics<'rows>(
    rows: &'rows [crate::db::store::LocalTrackRow],
    index: &mut local::ScanLyrics,
) -> Vec<(&'rows str, local::LocalLyric)> {
    rows.iter()
        .filter(|row| row.start_ms.is_none() && row.cue_path.is_none())
        .filter_map(|row| {
            let lyric = index.resolve(Path::new(&row.path), row.embedded_lyric.as_deref())?;
            Some((row.id.as_str(), lyric))
        })
        .collect()
}

/// 把扫描时读到的本地歌词写进 `lyrics` 表（2026-10-18），返回写入条数。
///
/// 词源优先级：同名 `.lrc` 旁挂文件 > 音频文件的内嵌标签（`row.embedded_lyric` 是
/// 扫描读标签时顺手带出来的，这里不重开容器）。非本地来源的既有行不会被覆盖，见
/// `db::store::upsert_local_lyric`。
///
/// 单条失败只记日志、继续下一条：歌词是旁路数据，不该让整次扫描失败（与统计同取舍）。
///
/// `pub(crate)`：拖拽入窗 / 命令行打开的曲目也走这一份（见 `cmd_open_local_paths`），
/// 否则「拖进来那首」会没有歌词，而它在库里明明有词。
pub(crate) fn persist_local_lyrics(
    conn: &rusqlite::Connection,
    lyrics: &[(&str, local::LocalLyric)],
) -> usize {
    let mut written = 0usize;
    for (id, found) in lyrics {
        let track_id = format!("local:{id}");
        match crate::db::store::upsert_local_lyric(
            conn,
            &track_id,
            &found.text,
            found.source,
            found.path.as_deref(),
        ) {
            Ok(true) => written += 1,
            Ok(false) => {}
            Err(err) => log::warn!("[local] 歌词入库失败 {id}: {err}"),
        }
    }
    written
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn request_defaults_disable_filters() {
        let request = ScanLibraryRequest {
            dirs: vec!["C:\\Music".to_string()],
            min_duration_secs: None,
            min_size_bytes: None,
        };
        assert_eq!(request.filter().min_duration_secs, 0);
        assert_eq!(request.filter().min_size_bytes, 0);
    }

    #[test]
    fn validate_dirs_rejects_missing_root_before_scan() {
        let missing =
            std::env::temp_dir().join(format!("quietmusic-missing-{}", fastrand::u64(..)));
        let error = validate_dirs(&[missing.to_string_lossy().into_owned()]).unwrap_err();
        assert!(error.contains("目录不存在"));
    }
}
