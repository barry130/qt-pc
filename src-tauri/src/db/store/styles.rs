//! 曲风分析缓存（`track_styles`）与推荐上报持久化队列（`recommend_upload_queue`）。

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};

use crate::provider::types::Track;

use super::now_ms;
use super::tracks::track_from_row;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrackStyleRow {
    pub track_key: String,
    pub platform: String,
    pub track_id: String,
    pub style: String,
    pub style_label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub candidates_json: Option<String>,
    #[serde(default)]
    pub bpm: u16,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bpm_source: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bpm_score: Option<f64>,
    #[serde(default)]
    pub confidence: f64,
    pub source: String,
    #[serde(default)]
    pub vocal: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub vocal_source: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub vocal_score: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub language: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub language_source: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub feature_version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_attempted_version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_attempt_status: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sample_json: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub acoustic_json: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub raw_tags_json: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub report_id: Option<String>,
    #[serde(default)]
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecommendQueueItem {
    pub item_id: String,
    pub kind: String,
    pub account_id: String,
    pub platform: String,
    pub track_id: String,
    pub payload_json: String,
    pub created_at: i64,
}

const MAX_RECOMMEND_QUEUE_ITEMS: i64 = 2_000;

fn row_to_track_style(row: &rusqlite::Row<'_>) -> Result<TrackStyleRow, rusqlite::Error> {
    let bpm_raw: i64 = row.get(6)?;
    Ok(TrackStyleRow {
        track_key: row.get(0)?,
        platform: row.get(1)?,
        track_id: row.get(2)?,
        style: row.get(3)?,
        style_label: row.get(4)?,
        candidates_json: row.get(5)?,
        bpm: bpm_raw.clamp(0, u16::MAX as i64) as u16,
        bpm_source: row.get(7)?,
        bpm_score: row.get(8)?,
        confidence: row.get(9)?,
        source: row.get(10)?,
        vocal: row.get(11)?,
        vocal_source: row.get(12)?,
        vocal_score: row.get(13)?,
        language: row.get(14)?,
        language_source: row.get(15)?,
        feature_version: row.get(16)?,
        model_id: row.get(17)?,
        model_version: row.get(18)?,
        model_attempted_version: row.get(19)?,
        model_attempt_status: row.get(20)?,
        sample_json: row.get(21)?,
        acoustic_json: row.get(22)?,
        raw_tags_json: row.get(23)?,
        report_id: row.get(24)?,
        updated_at: row.get(25)?,
    })
}

const SELECT_STYLE_COLS: &str =
    "track_key, platform, track_id, style, style_label, candidates_json,
  bpm, bpm_source, bpm_score, confidence, source, vocal, vocal_source, vocal_score,
  language, language_source, feature_version, model_id, model_version,
  model_attempted_version, model_attempt_status,
  sample_json, acoustic_json, raw_tags_json, report_id, updated_at";

pub(crate) fn upsert_track_style(
    conn: &Connection,
    rec: &TrackStyleRow,
) -> Result<(), rusqlite::Error> {
    let ts = if rec.updated_at > 0 {
        rec.updated_at
    } else {
        now_ms()
    };
    let vocal = if rec.vocal.trim().is_empty() {
        "unknown"
    } else {
        rec.vocal.as_str()
    };
    conn.execute(
        "INSERT INTO track_styles (
           track_key, platform, track_id, style, style_label, candidates_json,
           bpm, bpm_source, bpm_score, confidence, source, vocal, vocal_source, vocal_score,
           language, language_source, feature_version, model_id, model_version,
           model_attempted_version, model_attempt_status,
           sample_json, acoustic_json, raw_tags_json, report_id, updated_at
         ) VALUES (
           ?1, ?2, ?3, ?4, ?5, ?6,
           ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14,
           ?15, ?16, ?17, ?18, ?19,
           ?20, ?21, ?22, ?23, ?24, ?25, ?26
         )
         ON CONFLICT(track_key) DO UPDATE SET
           platform = excluded.platform,
           track_id = excluded.track_id,
           style = excluded.style,
           style_label = excluded.style_label,
           candidates_json = excluded.candidates_json,
           bpm = excluded.bpm,
           bpm_source = excluded.bpm_source,
           bpm_score = excluded.bpm_score,
           confidence = excluded.confidence,
           source = excluded.source,
           vocal = excluded.vocal,
           vocal_source = excluded.vocal_source,
           vocal_score = excluded.vocal_score,
           language = excluded.language,
           language_source = excluded.language_source,
           feature_version = excluded.feature_version,
           model_id = excluded.model_id,
           model_version = excluded.model_version,
           model_attempted_version = excluded.model_attempted_version,
           model_attempt_status = excluded.model_attempt_status,
           sample_json = excluded.sample_json,
           acoustic_json = excluded.acoustic_json,
           raw_tags_json = excluded.raw_tags_json,
           report_id = excluded.report_id,
           updated_at = excluded.updated_at",
        params![
            rec.track_key,
            rec.platform,
            rec.track_id,
            rec.style,
            rec.style_label,
            rec.candidates_json,
            rec.bpm as i64,
            rec.bpm_source,
            rec.bpm_score,
            rec.confidence,
            rec.source,
            vocal,
            rec.vocal_source,
            rec.vocal_score,
            rec.language,
            rec.language_source,
            rec.feature_version,
            rec.model_id,
            rec.model_version,
            rec.model_attempted_version,
            rec.model_attempt_status,
            rec.sample_json,
            rec.acoustic_json,
            rec.raw_tags_json,
            rec.report_id,
            ts,
        ],
    )?;
    Ok(())
}

pub(crate) fn get_track_style(
    conn: &Connection,
    track_key: &str,
) -> Result<Option<TrackStyleRow>, rusqlite::Error> {
    let sql = format!("SELECT {SELECT_STYLE_COLS} FROM track_styles WHERE track_key = ?1");
    conn.query_row(&sql, params![track_key], row_to_track_style)
        .optional()
}

pub(crate) fn list_all_track_styles(
    conn: &Connection,
) -> Result<Vec<TrackStyleRow>, rusqlite::Error> {
    // Upgrade legacy caches atomically without overwriting a concurrently produced analysis.
    conn.execute("UPDATE track_styles SET report_id='rep_cache_' || lower(hex(randomblob(16))) WHERE report_id IS NULL OR report_id=''", [])?;
    let sql = format!("SELECT {SELECT_STYLE_COLS} FROM track_styles ORDER BY updated_at DESC");
    let mut stmt = conn.prepare(&sql)?;
    let mut rows = stmt.query([])?;
    let mut out = Vec::new();
    while let Some(row) = rows.next()? {
        out.push(row_to_track_style(row)?);
    }
    Ok(out)
}

pub(crate) fn clear_all_track_styles(conn: &Connection) -> Result<usize, rusqlite::Error> {
    let removed = conn.execute("DELETE FROM track_styles", [])?;
    conn.execute("DELETE FROM recommend_track_feature_cache", [])?;
    Ok(removed)
}

pub(crate) fn list_style_root_mix_tracks(
    conn: &Connection,
    style: &str,
    limit: u32,
) -> Result<Vec<Track>, rusqlite::Error> {
    let mut stmt = conn.prepare(
        "SELECT substr(t.id, instr(t.id, ':') + 1), t.platform, t.title, t.singer,
                t.album, t.pic_url, t.duration_ms, t.music_id, t.start_ms, t.end_ms, t.recording_version, t.isrc, t.duration_reliable
           FROM track_styles ts
           JOIN tracks t ON t.id = ts.track_key
           LEFT JOIN play_stats ps ON ps.track_id = t.id
          WHERE ts.style = ?1
            AND t.missing = 0
           AND (ts.source IN ('manual', 'server') OR
                 CASE WHEN json_valid(ts.candidates_json) THEN
                   json_type(ts.candidates_json) <> 'array' OR json_array_length(ts.candidates_json) > 0
                 ELSE 1 END)
          ORDER BY COALESCE(ps.play_count, 0) DESC, ts.updated_at DESC
          LIMIT ?2",
    )?;
    let mut rows = stmt.query(params![style, limit])?;
    let mut out = Vec::new();
    while let Some(row) = rows.next()? {
        if let Some(track) = track_from_row(row)? {
            out.push(track);
        }
    }
    Ok(out)
}

pub(crate) fn count_style_root_mix_tracks(
    conn: &Connection,
    style: &str,
) -> Result<i64, rusqlite::Error> {
    conn.query_row(
        "SELECT COUNT(*)
           FROM track_styles ts
           JOIN tracks t ON t.id = ts.track_key
          WHERE ts.style = ?1
            AND t.missing = 0
           AND (ts.source IN ('manual', 'server') OR
                 CASE WHEN json_valid(ts.candidates_json) THEN
                   json_type(ts.candidates_json) <> 'array' OR json_array_length(ts.candidates_json) > 0
                 ELSE 1 END)",
        params![style],
        |r| r.get(0),
    )
}

/// 入队一条推荐上报记录（`item_id` 幂等去重：同 `eventId` / `reportId` 不重复插入）。
/// 超出队列上限时淘汰最旧记录，防止离线长期积压。
pub(crate) fn enqueue_recommend_item(
    conn: &Connection,
    item_id: &str,
    kind: &str,
    account_id: &str,
    platform: &str,
    track_id: &str,
    payload_json: &str,
) -> Result<(), rusqlite::Error> {
    if account_id.trim().is_empty() { return Ok(()); }
    // Queue identity is local and account-scoped; the original wire ID stays in payload_json.
    let item_id = format!("{}:{}:{}:{}", account_id.len(), account_id, kind, item_id);
    let now = now_ms();
    conn.execute(
        "INSERT OR IGNORE INTO recommend_upload_queue (
           item_id, kind, account_id, platform, track_id, payload_json, created_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
        params![
            item_id,
            kind,
            account_id,
            platform,
            track_id,
            payload_json,
            now
        ],
    )?;
    conn.execute(
        "DELETE FROM recommend_upload_queue
          WHERE item_id IN (
            SELECT item_id FROM recommend_upload_queue
             WHERE account_id = ?2
             ORDER BY created_at DESC
             LIMIT -1 OFFSET ?1
          )",
        params![MAX_RECOMMEND_QUEUE_ITEMS, account_id],
    )?;
    Ok(())
}

pub(crate) fn enqueue_qualified_recommend_play(
    conn: &Connection,
    item_id: &str,
    account_id: &str,
    platform: &str,
    track_id: &str,
    payload_json: &str,
) -> Result<(), rusqlite::Error> {
    let account_id = account_id.trim();
    if account_id.is_empty() {
        return Ok(());
    }
    enqueue_recommend_item(conn, item_id, "play", account_id, platform, track_id, payload_json)?;
    conn.execute(
        "INSERT INTO recommend_qualified_track_account(platform,track_id,account_id,qualified_at)
         VALUES(?1,?2,?3,?4)
         ON CONFLICT(platform,track_id,account_id) DO UPDATE SET qualified_at=MAX(qualified_at,excluded.qualified_at)",
        params![platform, track_id, account_id, now_ms()],
    )?;
    enqueue_cached_recommend_feature(conn, account_id, platform, track_id)
}

pub(crate) fn cache_recommend_track_feature(
    conn: &Connection,
    report_id: &str,
    platform: &str,
    track_id: &str,
    payload_json: &str,
) -> Result<(), rusqlite::Error> {
    conn.execute(
        "INSERT INTO recommend_track_feature_cache(platform,track_id,report_id,payload_json,updated_at)
         VALUES(?1,?2,?3,?4,?5)
         ON CONFLICT(platform,track_id) DO UPDATE SET report_id=excluded.report_id,
           payload_json=excluded.payload_json,updated_at=excluded.updated_at",
        params![platform, track_id, report_id, payload_json, now_ms()],
    )?;
    let mut stmt = conn.prepare(
        "SELECT account_id FROM recommend_qualified_track_account WHERE platform=?1 AND track_id=?2",
    )?;
    let accounts = stmt
        .query_map(params![platform, track_id], |row| row.get::<_, String>(0))?
        .collect::<Result<Vec<_>, _>>()?;
    for account_id in accounts {
        enqueue_cached_recommend_feature(conn, &account_id, platform, track_id)?;
    }
    Ok(())
}

fn enqueue_cached_recommend_feature(
    conn: &Connection,
    account_id: &str,
    platform: &str,
    track_id: &str,
) -> Result<(), rusqlite::Error> {
    let cached = conn
        .query_row(
            "SELECT report_id,payload_json FROM recommend_track_feature_cache WHERE platform=?1 AND track_id=?2",
            params![platform, track_id],
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
        )
        .optional()?;
    if let Some((report_id, payload_json)) = cached {
        let already_uploaded: bool = conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM recommend_feature_upload_receipt WHERE account_id=?1 AND report_id=?2)",
            params![account_id, report_id],
            |row| row.get(0),
        )?;
        if !already_uploaded {
            enqueue_recommend_item(
                conn,
                &report_id,
                "feature",
                account_id,
                platform,
                track_id,
                &payload_json,
            )?;
        }
    }
    Ok(())
}

/// 按登录账号拉取待发送的推荐队列记录（严格按 `account_id` 隔离，不跨账号串传）。
pub(crate) fn list_recommend_queue(
    conn: &Connection,
    account_id: &str,
    limit: u32,
) -> Result<Vec<RecommendQueueItem>, rusqlite::Error> {
    let capped = limit.clamp(1, 200);
    let mut stmt = conn.prepare(
        "SELECT item_id, kind, account_id, platform, track_id, payload_json, created_at
           FROM recommend_upload_queue
          WHERE account_id = ?1
          ORDER BY CASE kind WHEN 'play' THEN 0 ELSE 1 END, created_at ASC
          LIMIT ?2",
    )?;
    let mut rows = stmt.query(params![account_id, capped])?;
    let mut out = Vec::new();
    while let Some(row) = rows.next()? {
        out.push(RecommendQueueItem {
            item_id: row.get(0)?,
            kind: row.get(1)?,
            account_id: row.get(2)?,
            platform: row.get(3)?,
            track_id: row.get(4)?,
            payload_json: row.get(5)?,
            created_at: row.get(6)?,
        });
    }
    Ok(out)
}

/// 服务端确认接收或去重后，按 `item_id` 列表清理待发记录。
pub(crate) fn ack_recommend_queue(
    conn: &Connection,
    item_ids: &[String],
) -> Result<usize, rusqlite::Error> {
    if item_ids.is_empty() {
        return Ok(0);
    }
    let mut removed = 0usize;
    let mut stmt = conn.prepare("DELETE FROM recommend_upload_queue WHERE item_id = ?1")?;
    for id in item_ids {
        if let Some((account_id, report_id)) = conn
            .query_row(
                "SELECT account_id,json_extract(payload_json,'$.reportId') FROM recommend_upload_queue WHERE item_id=?1 AND kind='feature'",
                params![id],
                |row| Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?)),
            )
            .optional()?
            .and_then(|(account_id, report_id)| report_id.map(|report_id| (account_id, report_id)))
        {
            conn.execute(
                "INSERT OR IGNORE INTO recommend_feature_upload_receipt(account_id,report_id) VALUES(?1,?2)",
                params![account_id, report_id],
            )?;
        }
        removed += stmt.execute(params![id])?;
    }
    Ok(removed)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::migrations;

    fn mem_db() -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        migrations::run(&conn).unwrap();
        conn
    }

    #[test]
    fn v31_adds_model_attempt_diagnostics_without_losing_cached_styles() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE schema_migrations (
               version INTEGER PRIMARY KEY,
               applied_at INTEGER NOT NULL
             );",
        )
        .unwrap();
        for &(version, sql) in migrations::MIGRATIONS.iter().filter(|(version, _)| *version <= 30) {
            conn.execute_batch(sql).unwrap();
            conn.execute(
                "INSERT INTO schema_migrations (version, applied_at) VALUES (?1, 0)",
                params![version],
            )
            .unwrap();
        }
        conn.execute(
            "INSERT INTO track_styles
               (track_key, platform, track_id, style, style_label, source, updated_at)
             VALUES ('qq:kept', 'qq', 'kept', 'rock', '摇滚', 'dsp', 123)",
            [],
        )
        .unwrap();

        migrations::run(&conn).unwrap();
        let row = get_track_style(&conn, "qq:kept").unwrap().unwrap();
        assert_eq!(row.style, "rock");
        assert_eq!(row.model_attempted_version, None);
        assert_eq!(row.model_attempt_status, None);
    }

    #[test]
    fn unclassified_cache_stays_recoverable_but_out_of_style_mixes() {
        let conn = mem_db();
        let cases = [
            ("empty", "dsp", Some("[]"), false),
            ("whitespace", "model", Some("[ ]"), false),
            ("legacy", "dsp", None, true),
            ("recognized", "model", Some(r#"[{"value":"pop","score":0.8}]"#), true),
            ("manual", "manual", Some("[]"), true),
            ("server", "server", Some("[]"), true),
        ];
        for (id, source, candidates, _) in cases {
            let mut track = super::super::tests::sample_track_with(id, "测试歌手");
            track.id = id.into();
            super::super::tracks::upsert_tracks(&conn, &[&track]).unwrap();
            conn.execute(
                "INSERT INTO track_styles
                   (track_key, platform, track_id, style, style_label, source, candidates_json,
                    confidence, feature_version, sample_json, acoustic_json, updated_at)
                 VALUES (?1, 'wyy', ?2, 'pop', '流行', ?3, ?4, 0, 'acoustic-v1',
                         '{\"offsetMs\":8000,\"durationMs\":6400,\"sampleRateHz\":16000}',
                         '{\"rms\":0.12}', 1700000000000)",
                params![format!("wyy:{id}"), id, source, candidates],
            ).unwrap();
        }

        let all = list_all_track_styles(&conn).unwrap();
        assert_eq!(all.len(), cases.len());
        assert!(all.iter().all(|row| row.report_id.is_some() && row.acoustic_json.is_some()));
        let empty = get_track_style(&conn, "wyy:empty").unwrap().unwrap();
        assert_eq!(empty.candidates_json.as_deref(), Some("[]"));
        assert_eq!(empty.confidence, 0.0);
        let mix = list_style_root_mix_tracks(&conn, "pop", 20).unwrap();
        assert_eq!(count_style_root_mix_tracks(&conn, "pop").unwrap(), 4);
        assert_eq!(mix.len(), 4);
        for (id, _, _, recognized) in cases {
            assert_eq!(mix.iter().any(|track| track.id == id), recognized, "{id}");
        }
    }

    #[test]
    fn track_style_upsert_and_queue_account_isolation() {
        let conn = mem_db();
        let rec = TrackStyleRow {
            track_key: "qq:song1".into(),
            platform: "qq".into(),
            track_id: "song1".into(),
            style: "rock".into(),
            style_label: "摇滚".into(),
            candidates_json: Some(r#"[{"value":"rock","score":0.82}]"#.into()),
            bpm: 124,
            bpm_source: Some("dsp".into()),
            bpm_score: Some(0.55),
            confidence: 0.82,
            source: "model".into(),
            vocal: "vocal".into(),
            vocal_source: Some("model".into()),
            vocal_score: Some(0.68),
            language: Some("zh".into()),
            language_source: Some("text_hint".into()),
            feature_version: Some("acoustic-v1".into()),
            model_id: Some("ced-tiny".into()),
            model_version: Some("efe3a5cfad74e56598d855d055006903adc00e38".into()),
            model_attempted_version: Some("efe3a5cfad74e56598d855d055006903adc00e38".into()),
            model_attempt_status: Some("labels-available".into()),
            sample_json: Some(r#"{"offsetMs":8000,"durationMs":6400,"sampleRateHz":16000}"#.into()),
            acoustic_json: None,
            raw_tags_json: None,
            report_id: Some("rep_1".into()),
            updated_at: 1_700_000_000_000,
        };
        upsert_track_style(&conn, &rec).unwrap();
        let got = get_track_style(&conn, "qq:song1").unwrap().unwrap();
        assert_eq!(got.style, "rock");
        assert_eq!(got.bpm, 124);
        assert_eq!(
            got.model_attempted_version.as_deref(),
            Some("efe3a5cfad74e56598d855d055006903adc00e38")
        );
        assert_eq!(
            got.model_attempt_status.as_deref(),
            Some("labels-available")
        );

        enqueue_recommend_item(&conn, "evt_1", "play", "u1", "qq", "song1", "{}").unwrap();
        enqueue_recommend_item(&conn, "evt_1", "play", "u1", "qq", "song1", "{}").unwrap();
        enqueue_recommend_item(&conn, "evt_2", "play", "u2", "qq", "song2", "{}").unwrap();

        let u1 = list_recommend_queue(&conn, "u1", 50).unwrap();
        assert_eq!(u1.len(), 1);
        assert_eq!(u1[0].item_id, "2:u1:play:evt_1");
        let u2 = list_recommend_queue(&conn, "u2", 50).unwrap();
        assert_eq!(u2.len(), 1);
        assert_eq!(u2[0].item_id, "2:u2:play:evt_2");

        assert_eq!(ack_recommend_queue(&conn, &[u1[0].item_id.clone()]).unwrap(), 1);
        assert!(list_recommend_queue(&conn, "u1", 50).unwrap().is_empty());
        enqueue_recommend_item(&conn, "rep_shared", "feature", "u1", "qq", "song1", "{}").unwrap();
        enqueue_recommend_item(&conn, "rep_shared", "feature", "u2", "qq", "song1", "{}").unwrap();
        assert_eq!(list_recommend_queue(&conn, "u1", 50).unwrap().len(), 1);
        assert_eq!(list_recommend_queue(&conn, "u2", 50).unwrap().len(), 2);
        let first = list_recommend_queue(&conn, "u1", 50).unwrap();
        ack_recommend_queue(&conn, &[first[0].item_id.clone()]).unwrap();
        assert_eq!(list_recommend_queue(&conn, "u2", 50).unwrap().len(), 2);
        // Legacy IDs are assigned once and survive subsequent cache scans.
        conn.execute("UPDATE track_styles SET report_id=NULL", []).unwrap();
        let legacy = list_all_track_styles(&conn).unwrap();
        assert!(legacy[0].report_id.is_some());
        assert_eq!(legacy[0].report_id, list_all_track_styles(&conn).unwrap()[0].report_id);
    }
}
