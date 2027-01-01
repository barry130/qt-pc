//! Instance-owned listening lifecycle (DESIGN §5.3).
//!
//! The engine and public regressions share the original session, thresholds and concrete
//! database writes. Only clock sampling, final reporting and execution scheduling vary.

use std::sync::{mpsc, Arc, Mutex, OnceLock};
use std::time::Instant;

use crate::db::Database;
use crate::provider::types::Track;

const LISTEN_TICK_MAX_MS: i64 = 1_000;
const LISTEN_JUMP_MAX_MS: u64 = 3_000;
const LISTEN_FLUSH_MS: i64 = 30_000;
const RECOMMEND_QUALIFIED_MS: i64 = 30_000;
const ANONYMOUS_RECOMMEND_ACCOUNT_ID: &str = "anonymous";

#[derive(Clone, Debug)]
struct RecommendPlayContext {
    play_source: String,
    recommendation_id: Option<String>,
    account_id: String,
    account_epoch: u64,
}

impl Default for RecommendPlayContext {
    fn default() -> Self {
        Self {
            play_source: "other".to_owned(),
            recommendation_id: None,
            account_id: ANONYMOUS_RECOMMEND_ACCOUNT_ID.to_owned(),
            account_epoch: 0,
        }
    }
}

fn play_context_slot() -> &'static Mutex<RecommendPlayContext> {
    static SLOT: OnceLock<Mutex<RecommendPlayContext>> = OnceLock::new();
    SLOT.get_or_init(|| Mutex::new(RecommendPlayContext::default()))
}

fn normalize_play_source(raw: &str) -> String {
    match raw.trim() {
        "manual" => "manual",
        "playlist" => "playlist",
        "daily_recommend" => "daily_recommend",
        "fm" => "fm",
        _ => "other",
    }
    .to_owned()
}

fn normalize_end_reason(raw: &str) -> &'static str {
    match raw.trim() {
        "completed" => "completed",
        "user_next" => "user_next",
        "user_stop" => "user_stop",
        "playback_error" => "playback_error",
        "interrupted" => "interrupted",
        _ => "user_stop",
    }
}

/// 前端在发起播放或切换登录账号时更新推荐上报上下文（`playSource`、`recommendationId`、`accountId`）。
pub fn set_recommend_play_context(
    play_source: String,
    recommendation_id: Option<String>,
    account_id: String,
) {
    let mut guard = play_context_slot()
        .lock()
        .unwrap_or_else(|p| p.into_inner());
    guard.play_source = normalize_play_source(&play_source);
    guard.recommendation_id = recommendation_id
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty());
    let next_account_id = if account_id.trim().is_empty() {
        ANONYMOUS_RECOMMEND_ACCOUNT_ID.to_owned()
    } else {
        account_id.trim().to_owned()
    };
    if guard.account_id != next_account_id {
        guard.account_id = next_account_id;
        guard.account_epoch = guard.account_epoch.wrapping_add(1);
    }
}

fn current_recommend_play_context() -> RecommendPlayContext {
    play_context_slot()
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .clone()
}

fn current_recommend_account_epoch() -> u64 {
    play_context_slot()
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .account_epoch
}

pub(crate) fn is_server_recommend_platform(platform: &str) -> bool {
    let p = platform.trim();
    !p.is_empty()
        && p.encode_utf16().count() <= 16
        && !p.contains(':')
        && !["local", "podcast", "broadcast"].iter().any(|v| p.eq_ignore_ascii_case(v))
}

fn is_recommend_eligible_platform(track: &Track) -> bool {
    !track.platform.as_str().is_empty()
        && !track.platform.is_local()
        && !track.platform.is_podcast()
        && is_server_recommend_platform(track.platform.as_str())
}

fn format_unix_iso8601_utc(unix_secs: i64) -> String {
    let secs = unix_secs.max(0);
    let days = secs / 86_400;
    let rem = secs % 86_400;
    let hour = rem / 3_600;
    let minute = (rem % 3_600) / 60;
    let second = rem % 60;
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = mp + if mp < 10 { 3 } else { -9 };
    let year = y + if m <= 2 { 1 } else { 0 };
    format!("{year:04}-{m:02}-{d:02}T{hour:02}:{minute:02}:{second:02}Z")
}

fn generate_event_id(started_at_secs: i64) -> String {
    format!(
        "evt_{:x}_{:016x}",
        started_at_secs.max(0),
        fastrand::u64(..)
    )
}

/// Samples the two original clock inputs; it cannot modify a listening session.
pub trait ListenClock: Send + Sync {
    fn instant(&self) -> Instant;
    fn unix_seconds(&self) -> i64;
}

struct SystemListenClock;
impl ListenClock for SystemListenClock {
    fn instant(&self) -> Instant {
        Instant::now()
    }
    fn unix_seconds(&self) -> i64 {
        crate::db::store::now_unix()
    }
}

/// Only the final external reporting calls are replaceable, not database accounting.
pub trait ListenReporter: Send + Sync {
    fn now_playing(&self, track: Track);
    fn record_listen(&self, track: Track, started_at: i64, duration_ms: i64);
}

struct SystemListenReporter {
    app: tauri::AppHandle,
    db: Option<Arc<Database>>,
}
impl ListenReporter for SystemListenReporter {
    fn now_playing(&self, track: Track) {
        crate::scrobble::now_playing(self.db.clone(), track);
    }
    fn record_listen(&self, track: Track, started_at: i64, duration_ms: i64) {
        crate::scrobble::record_listen(
            self.app.clone(),
            self.db.clone(),
            track,
            started_at,
            duration_ms,
        );
    }
}

/// Both adapters execute the same concrete database closure. Production remains detached.
#[derive(Clone, Copy)]
pub enum ListenSchedule {
    Tauri,
    Joinable,
}

/// Completion comes only after the actual database closure; dropping it does not cancel writes.
pub struct ListenWriteAck {
    completion: mpsc::Receiver<Result<(), String>>,
    worker: Option<std::thread::JoinHandle<()>>,
}
impl ListenWriteAck {
    /// Blocking observation for joined regressions, never the production audio actor.
    pub fn join(self) -> Result<(), String> {
        let completion = self
            .completion
            .recv()
            .map_err(|_| "listening database completion channel closed".to_owned());
        if let Some(worker) = self.worker {
            worker
                .join()
                .map_err(|_| "listening database worker panicked".to_owned())?;
        }
        completion?
    }
}

struct ListenSession {
    track: Track,
    last_pos_ms: u64,
    last_seen: Instant,
    pending_ms: i64,
    listened_ms: i64,
    duration_ms: i64,
    finished: bool,
    counted: bool,
    finished_written: bool,
    started_at: i64,
    scrobbled: bool,
    event_id: String,
    play_source: String,
    recommendation_id: Option<String>,
    account_id: String,
    account_epoch: u64,
}

struct RecommendPlayEnqueue {
    item_id: String,
    account_id: String,
    platform: String,
    track_id: String,
    payload_json: String,
}

struct ListenSettle {
    track: Track,
    listened_ms: i64,
    plays: i64,
    finished_plays: i64,
    session_ms: i64,
    finished: bool,
    recommend_play: Option<RecommendPlayEnqueue>,
}

enum ListenWrite {
    Start(Track),
    Settle(ListenSettle),
}

fn schedule_write(
    db: Option<Arc<Database>>,
    write: ListenWrite,
    schedule: ListenSchedule,
) -> Option<ListenWriteAck> {
    let db = db?;
    let role = match &write {
        ListenWrite::Start(_) => "history",
        ListenWrite::Settle(_) => "stats",
    };
    let job = move || {
        db.with(|conn| match write {
            ListenWrite::Start(track) => crate::db::store::record_play_history(conn, &track),
            ListenWrite::Settle(s) => {
                if s.listened_ms > 0 || s.plays > 0 || s.finished_plays > 0 {
                    crate::db::store::record_listen(
                        conn,
                        &s.track,
                        s.listened_ms,
                        s.plays,
                        s.finished_plays,
                    )?;
                    crate::db::store::update_play_history_progress(
                        conn,
                        &s.track,
                        s.session_ms,
                        s.finished,
                    )?;
                }
                if let Some(rec) = s.recommend_play {
                    crate::db::store::enqueue_qualified_recommend_play(
                        conn,
                        &rec.item_id,
                        &rec.account_id,
                        &rec.platform,
                        &rec.track_id,
                        &rec.payload_json,
                    )?;
                }
                Ok(())
            }
        })
    };
    let (sent, completion) = mpsc::sync_channel(1);
    let worker = match schedule {
        ListenSchedule::Tauri => {
            tauri::async_runtime::spawn(async move {
                let result = tauri::async_runtime::spawn_blocking(job).await;
                let result = match result {
                    Ok(result) => {
                        if let Err(error) = &result {
                            log::warn!("[{role}] 写入失败: {error}");
                        }
                        result
                    }
                    Err(error) => {
                        log::warn!("[{role}] 任务异常: {error}");
                        Err(error.to_string())
                    }
                };
                let _ = sent.send(result);
            });
            None
        }
        ListenSchedule::Joinable => Some(std::thread::spawn(move || {
            let result = job();
            if let Err(error) = &result {
                log::warn!("[{role}] 写入失败: {error}");
            }
            let _ = sent.send(result);
        })),
    };
    Some(ListenWriteAck { completion, worker })
}

/// A separate history ticket preserves the owner check between begin and history publication.
/// Dropping an uncommitted ticket writes no history, including the reopen-without-next path.
pub struct ListenMount {
    db: Option<Arc<Database>>,
    track: Track,
    schedule: ListenSchedule,
}
impl ListenMount {
    pub fn record_play_start(self) -> Option<ListenWriteAck> {
        schedule_write(self.db, ListenWrite::Start(self.track), self.schedule)
    }
}

pub struct ListenLifecycle {
    session: Option<ListenSession>,
    db: Option<Arc<Database>>,
    clock: Arc<dyn ListenClock>,
    reporter: Arc<dyn ListenReporter>,
    schedule: ListenSchedule,
}
impl ListenLifecycle {
    pub fn new(
        db: Option<Arc<Database>>,
        clock: Arc<dyn ListenClock>,
        reporter: Arc<dyn ListenReporter>,
        schedule: ListenSchedule,
    ) -> Self {
        Self {
            session: None,
            db,
            clock,
            reporter,
            schedule,
        }
    }

    pub(crate) fn production(app: tauri::AppHandle, db: Option<Arc<Database>>) -> Self {
        let reporter = Arc::new(SystemListenReporter {
            app,
            db: db.clone(),
        });
        Self::new(
            db,
            Arc::new(SystemListenClock),
            reporter,
            ListenSchedule::Tauri,
        )
    }

    /// Mechanical equivalent of the original identity check followed by end settlement.
    /// Begin itself deliberately does not settle a mismatching previous session.
    pub fn before_load(&mut self, track: &Track) -> Option<ListenWriteAck> {
        if self
            .session
            .as_ref()
            .is_some_and(|s| !s.track.same_identity(track))
        {
            self.settle_with_reason(false, true, Some("user_next"))
        } else {
            None
        }
    }

    pub fn begin_mount(
        &mut self,
        track: &Track,
        duration_ms: u64,
        position_ms: u64,
    ) -> ListenMount {
        if let Some(s) = self.session.as_mut()
            && s.track.same_identity(track)
        {
            s.last_pos_ms = position_ms;
            s.last_seen = self.clock.instant();
            s.duration_ms = duration_ms as i64;
            return ListenMount {
                db: self.db.clone(),
                track: track.clone(),
                schedule: self.schedule,
            };
        }
        let started_at = self.clock.unix_seconds();
        let ctx = current_recommend_play_context();
        self.session = Some(ListenSession {
            track: track.clone(),
            last_pos_ms: position_ms,
            last_seen: self.clock.instant(),
            pending_ms: 0,
            listened_ms: 0,
            duration_ms: duration_ms as i64,
            finished: false,
            counted: false,
            finished_written: false,
            started_at,
            scrobbled: false,
            event_id: generate_event_id(started_at),
            play_source: ctx.play_source,
            recommendation_id: ctx.recommendation_id,
            account_id: ctx.account_id,
            account_epoch: ctx.account_epoch,
        });
        let mut playing = track.clone();
        playing.duration = duration_ms as f64 / 1000.0;
        self.reporter.now_playing(playing);
        ListenMount {
            db: self.db.clone(),
            track: track.clone(),
            schedule: self.schedule,
        }
    }

    /// 接收端可能在首次播放后才报告音轨长度。
    pub fn update_duration(&mut self, duration_ms: u64) {
        if let Some(session) = &mut self.session {
            session.duration_ms = duration_ms as i64;
        }
    }

    pub fn accrue(&mut self, pos_ms: u64) -> Option<ListenWriteAck> {
        let due = {
            let s = self.session.as_mut()?;
            let now = self.clock.instant();
            let dt = now.saturating_duration_since(s.last_seen).as_millis() as i64;
            let advanced = pos_ms > s.last_pos_ms && pos_ms - s.last_pos_ms <= LISTEN_JUMP_MAX_MS;
            s.last_pos_ms = pos_ms;
            s.last_seen = now;
            if advanced {
                let dt = dt.clamp(0, LISTEN_TICK_MAX_MS);
                s.pending_ms += dt;
                s.listened_ms += dt;
            }
            s.pending_ms >= LISTEN_FLUSH_MS
        };
        if due {
            self.settle(false, false)
        } else {
            None
        }
    }

    pub fn settle(&mut self, finished: bool, end: bool) -> Option<ListenWriteAck> {
        self.settle_with_reason(finished, end, None)
    }

    pub fn settle_with_reason(
        &mut self,
        finished: bool,
        end: bool,
        end_reason: Option<&str>,
    ) -> Option<ListenWriteAck> {
        let ended_at = self.clock.unix_seconds();
        let (payload, scrobble) = {
            let s = self.session.as_mut()?;
            if finished {
                s.finished = true;
            }
            let plays = if !s.counted
                && crate::db::store::counts_as_play(s.finished, s.listened_ms, s.duration_ms)
            {
                s.counted = true;
                1
            } else {
                0
            };
            let finished_plays = if s.finished && !s.finished_written {
                s.finished_written = true;
                1
            } else {
                0
            };
            // Preserve the independent existing accounting and reporting thresholds.
            let scrobble =
                if !s.scrobbled && crate::scrobble::should_scrobble(s.listened_ms, s.duration_ms) {
                    s.scrobbled = true;
                    Some((s.track.clone(), s.started_at, s.duration_ms))
                } else {
                    None
                };
            let same_account_session = current_recommend_account_epoch() == s.account_epoch;
            let recommend_play = if end
                && same_account_session
                && s.listened_ms >= RECOMMEND_QUALIFIED_MS
                && !s.account_id.is_empty()
                && is_recommend_eligible_platform(&s.track)
            {
                let reason = if s.finished {
                    "completed"
                } else {
                    normalize_end_reason(end_reason.unwrap_or("user_stop"))
                };
                let duration_ms = s.duration_ms;
                let valid_duration_ms = if duration_ms > 0 && duration_ms <= 86_400_000 {
                    Some(duration_ms)
                } else {
                    None
                };
                let safe_ended_at = ended_at.max(s.started_at);
                fn opt_text(raw: &str) -> Option<&str> {
                    let trimmed = raw.trim();
                    if trimmed.is_empty() {
                        None
                    } else {
                        Some(trimmed)
                    }
                }
                fn opt_owned(raw: &Option<String>) -> Option<&str> {
                    raw.as_deref().and_then(opt_text)
                }
                // 严禁按任意分隔符强拆歌手字符串（如 AC/DC），无结构化数组时保留单元素
                let singer_trimmed = s.track.singer.trim();
                let artists: Vec<&str> = if singer_trimmed.is_empty() {
                    Vec::new()
                } else {
                    vec![singer_trimmed]
                };
                let envelope = serde_json::json!({
                    "play": {
                        "eventId": s.event_id,
                        "platform": s.track.platform.as_str(),
                        "trackId": s.track.id,
                        "startedAt": format_unix_iso8601_utc(s.started_at),
                        "endedAt": format_unix_iso8601_utc(safe_ended_at),
                        "listenedMs": s.listened_ms,
                        "trackDurationMs": valid_duration_ms,
                        "endReason": reason,
                        "playSource": s.play_source,
                        "recommendationId": s.recommendation_id,
                    },
                    "track": {
                        "platform": s.track.platform.as_str(),
                        "trackId": s.track.id,
                        "title": opt_text(&s.track.title),
                        "artists": artists,
                        "album": opt_text(&s.track.album),
                        "picUrl": opt_text(&s.track.pic_url).filter(|url| url.starts_with("http://") || url.starts_with("https://")),
                        "durationMs": valid_duration_ms,
                        "recordingVersion": opt_owned(&s.track.recording.version),
                        "isrc": opt_owned(&s.track.recording.isrc),
                    },
                });
                Some(RecommendPlayEnqueue {
                    item_id: s.event_id.clone(),
                    account_id: s.account_id.clone(),
                    platform: s.track.platform.as_str().to_owned(),
                    track_id: s.track.id.clone(),
                    payload_json: envelope.to_string(),
                })
            } else {
                None
            };
            (
                ListenSettle {
                    track: s.track.clone(),
                    listened_ms: std::mem::take(&mut s.pending_ms),
                    plays,
                    finished_plays,
                    session_ms: s.listened_ms,
                    finished: s.finished,
                    recommend_play,
                },
                scrobble,
            )
        };
        if end {
            self.session = None;
        }
        let ack = if payload.listened_ms > 0
            || payload.plays > 0
            || payload.finished_plays > 0
            || payload.recommend_play.is_some()
        {
            schedule_write(self.db.clone(), ListenWrite::Settle(payload), self.schedule)
        } else {
            None
        };
        if let Some((track, started_at, duration_ms)) = scrobble {
            self.reporter.record_listen(track, started_at, duration_ms);
        }
        ack
    }
}

#[cfg(test)]
mod tests;
