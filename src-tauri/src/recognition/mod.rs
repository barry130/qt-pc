//! On-device Shazam signatures. Raw PCM remains in memory and is never sent to the matcher.
mod capture;
mod fingerprint;
mod signature_format;

use serde::Serialize;
use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::Emitter;
use tokio::sync::{mpsc, Notify};

const INSUFFICIENT_AUDIO: &str = "音乐特征不足，请检查音频来源，或在旋律清晰时重试";

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct RecognitionProgress<'a> {
    request_id: &'a str,
    phase: &'static str,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RecognizedSong {
    pub title: String,
    pub artist: String,
    pub album: String,
    pub cover_url: String,
    pub url: String,
    pub isrc: String,
    pub offset_seconds: Option<f64>,
}

fn text(value: &serde_json::Value, key: &str) -> String {
    value.get(key).and_then(|v| v.as_str()).unwrap_or_default().trim().chars().take(2048).collect()
}
fn https(value: String) -> String {
    if tauri::Url::parse(&value).is_ok_and(|url| url.scheme() == "https" && url.host_str().is_some()) { value }
    else { String::new() }
}
pub fn parse_match(value: &serde_json::Value) -> Result<Option<RecognizedSong>, String> {
    let Some(track) = value.get("track") else {
        return match value.get("matches").and_then(|matches| matches.as_array()) {
            Some(matches) if matches.is_empty() => Ok(None),
            Some(_) => Err("识曲服务未返回匹配歌曲详情，请重试".into()),
            None => Err("识曲服务返回了未知格式".into()),
        };
    };
    let title = text(track, "title");
    if title.is_empty() { return Err("识曲结果缺少歌曲名称".into()); }
    let album = track.get("sections").and_then(|s| s.as_array()).into_iter().flatten()
        .flat_map(|s| s.get("metadata").and_then(|m| m.as_array()).into_iter().flatten())
        .find(|m| matches!(text(m, "title").to_lowercase().as_str(), "album" | "专辑" | "專輯"))
        .map(|m| text(m, "text")).unwrap_or_default();
    let images = &track["images"];
    let mut cover_url = https(text(images, "coverarthq"));
    if cover_url.is_empty() { cover_url = https(text(images, "coverart")); }
    let offset_seconds = value["matches"].as_array().and_then(|a| a.first())
        .and_then(|m| m["offset"].as_f64()).filter(|n| n.is_finite() && *n >= 0.0);
    Ok(Some(RecognizedSong { title, artist: text(track, "subtitle"), album,
        cover_url, url: https(text(track, "url")),
        isrc: text(track, "isrc"), offset_seconds }))
}

#[derive(Default)]
struct Job { cancelled: AtomicBool, notify: Notify }
impl Job {
    fn cancel(&self) { self.cancelled.store(true, Ordering::Release); self.notify.notify_waiters(); }
    async fn wait(&self) {
        // Register before reading the flag so cancellation between the two is observed.
        let notified = self.notify.notified();
        tokio::pin!(notified);
        notified.as_mut().enable();
        if !self.cancelled.load(Ordering::Acquire) { notified.await; }
    }
}
fn jobs() -> &'static Mutex<HashMap<String, Arc<Job>>> {
    static JOBS: OnceLock<Mutex<HashMap<String, Arc<Job>>>> = OnceLock::new();
    JOBS.get_or_init(Default::default)
}
struct JobGuard { id: String, job: Arc<Job> }
impl Drop for JobGuard {
    fn drop(&mut self) {
        self.job.cancel();
        if let Ok(mut jobs) = jobs().lock()
            && jobs.get(&self.id).is_some_and(|j| Arc::ptr_eq(j, &self.job))
        {
            jobs.remove(&self.id);
        }
    }
}
#[tauri::command]
pub fn recognition_cancel(request_id: String) {
    if request_id.is_empty() || request_id.len() > 80 { return; }
    if let Ok(mut jobs) = jobs().lock() {
        if let Some(job) = jobs.get(&request_id) { job.cancel(); }
        else {
            // A close can arrive before the recording command enters its first poll.
            if jobs.len() >= 16 { jobs.retain(|_, j| !j.cancelled.load(Ordering::Acquire)); }
            let job = Arc::new(Job::default());
            job.cancel();
            jobs.insert(request_id, job);
        }
    }
}

async fn match_samples<Lookup, Response>(
    samples: Vec<i16>, job: Arc<Job>, mut lookup: Lookup,
) -> Result<Option<RecognizedSong>, String>
where
    Lookup: FnMut(String, u32) -> Response,
    Response: std::future::Future<Output = Result<Option<RecognizedSong>, String>>,
{
    let mut segments = Vec::from_iter(std::iter::once(0..samples.len()));
    if samples.len() >= 16000 * 10 {
        segments.push(samples.len() - 16000 * 8..samples.len());
        segments.push(0..16000 * 8);
    }
    let samples = Arc::new(samples);
    let mut queried = false;
    for segment in segments {
        if job.cancelled.load(Ordering::Acquire) { return Err("识曲已取消".into()); }
        let input = Arc::clone(&samples);
        let offset = segment.start as f64 / 16000.0;
        let (uri, duration_ms, peaks) = tokio::task::spawn_blocking(move || {
            let signature = fingerprint::fingerprint_samples(&input[segment]);
            let peaks = signature.peaks_by_band.values().map(Vec::len).sum::<usize>();
            (signature.to_data_uri(), signature.duration_ms(), peaks)
        }).await.map_err(|_| "生成音频指纹失败".to_string())?;
        if job.cancelled.load(Ordering::Acquire) { return Err("识曲已取消".into()); }
        if peaks < 5 { continue; }
        queried = true;
        let matched = lookup(uri, duration_ms).await?;
        if job.cancelled.load(Ordering::Acquire) { return Err("识曲已取消".into()); }
        if let Some(mut song) = matched {
            song.offset_seconds = song.offset_seconds.map(|seconds| (seconds - offset).max(0.0));
            return Ok(Some(song));
        }
    }
    if queried { Ok(None) }
    else { Err(INSUFFICIENT_AUDIO.into()) }
}

async fn match_windows<Lookup, Response, Progress>(
    windows: &mut mpsc::Receiver<Result<capture::CaptureWindow, String>>,
    job: Arc<Job>, mut lookup: Lookup, mut progress: Progress,
) -> Result<Option<RecognizedSong>, String>
where
    Lookup: FnMut(String, u32) -> Response,
    Response: std::future::Future<Output = Result<Option<RecognizedSong>, String>>,
    Progress: FnMut(&'static str),
{
    let mut queried = false;
    loop {
        let window = tokio::select! {
            window = windows.recv() => window,
            _ = job.wait() => return Err("识曲已取消".into()),
        };
        let Some(window) = window else { break };
        if job.cancelled.load(Ordering::Acquire) { return Err("识曲已取消".into()); }
        let window = window?;
        progress("matching");
        match match_samples(window.samples, Arc::clone(&job), &mut lookup).await {
            Ok(Some(mut song)) => {
                song.offset_seconds = song.offset_seconds.map(|seconds| (seconds - window.offset_seconds).max(0.0));
                return Ok(Some(song));
            }
            Ok(None) => queried = true,
            Err(error) if error == INSUFFICIENT_AUDIO => {}
            Err(error) => return Err(error),
        }
        progress("retrying");
    }
    if job.cancelled.load(Ordering::Acquire) { return Err("识曲已取消".into()); }
    if queried { Ok(None) } else { Err(INSUFFICIENT_AUDIO.into()) }
}

async fn query_signature(client: &reqwest::Client, uri: String, duration_ms: u32) -> Result<Option<RecognizedSong>, String> {
    let tag = || {
        let bits = (fastrand::u128(..) & !(0xf_u128 << 76 | 0x3_u128 << 62)) | (0x4_u128 << 76) | (0x2_u128 << 62);
        let raw = format!("{bits:032X}");
        format!("{}-{}-{}-{}-{}", &raw[..8], &raw[8..12], &raw[12..16], &raw[16..20], &raw[20..])
    };
    let url = format!("https://amp.shazam.com/discovery/v5/zh-CN/CN/android/-/tag/{}/{}?sync=true&webv3=true&sampling=true", tag(), tag());
    let timestamp = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis() as u64;
    let body = serde_json::json!({"timezone": "Asia/Shanghai", "signature": {"uri": uri, "samplems": duration_ms},
        "timestamp": timestamp, "context": {}, "geolocation": {}});
    let mut response = client.post(url).header("User-Agent", "Shazam/14.1.0 (Android)")
        .header("Accept", "application/json").json(&body).send().await
        .map_err(|_| "识曲连接失败，请检查网络设置后重试".to_string())?;
    if !response.status().is_success() { return Err(format!("识曲服务暂时不可用（HTTP {}）", response.status().as_u16())); }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| "读取识曲结果失败".to_string())? {
        if bytes.len() + chunk.len() > 2 * 1024 * 1024 { return Err("识曲结果超过大小限制".into()); }
        bytes.extend_from_slice(&chunk);
    }
    let value = serde_json::from_slice(&bytes).map_err(|_| "识曲服务返回了无效数据".to_string())?;
    parse_match(&value)
}

/// Explicit user-triggered sample, 4–18 seconds at 16 kHz, mono signed PCM16.
#[tauri::command]
pub async fn recognize_song(app: tauri::AppHandle, state: tauri::State<'_, crate::AppState>, request_id: String, samples: Option<Vec<i16>>, source: Option<String>) -> Result<Option<RecognizedSong>, String> {
    if request_id.is_empty() || request_id.len() > 80 || !request_id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-') {
        return Err("识曲会话标识无效".into());
    }
    if samples.as_ref().is_some_and(|s| !(64_000..=288_000).contains(&s.len())) { return Err("请选择 4–18 秒的单声道音频".into()); }
    let source = source.unwrap_or_else(|| "mic".into());
    if source != "mic" && source != "playback" { return Err("识曲音频来源无效".into()); }
    let playback_fx = if source == "playback" && samples.is_none() {
        if crate::broadcast::current_status().state != "playing"
            && state.engine.snapshot().status != crate::audio::PlaybackStatus::Playing
        {
            return Err(capture::playback_unavailable("当前没有正在播放的歌曲或广播"));
        }
        Some(Arc::clone(state.engine.fx()))
    } else { None };
    let job = Arc::new(Job::default());
    {
        let mut active = jobs().lock().map_err(|_| "识曲会话锁异常")?;
        if let Some(previous) = active.remove(&request_id) {
            let cancelled = previous.cancelled.load(Ordering::Acquire);
            previous.cancel();
            if cancelled { return Err("识曲已取消".into()); }
        }
        for old in active.values() { old.cancel(); }
        // Keep early-cancel markers: another queued command may not have started yet.
        active.insert(request_id.clone(), Arc::clone(&job));
    }
    let _guard = JobGuard { id: request_id.clone(), job: Arc::clone(&job) };
    let work = async {
        let client = crate::net_config::configure(reqwest::Client::builder())
            .connect_timeout(Duration::from_secs(8)).timeout(Duration::from_secs(15))
            .redirect(reqwest::redirect::Policy::none()).build().map_err(|_| "创建识曲连接失败".to_string())?;
        let report = |phase| {
            let _ = app.emit("recognition-progress", RecognitionProgress { request_id: &request_id, phase });
        };
        if let Some(samples) = samples {
            report("matching");
            return match_samples(samples, Arc::clone(&job), |uri, duration_ms| query_signature(&client, uri, duration_ms)).await;
        }
        let (sender, mut windows) = mpsc::channel(2);
        let recording_job = Arc::clone(&job);
        let recording = tokio::task::spawn_blocking(move || {
            let result = match playback_fx {
                Some(fx) => capture::record_playback(recording_job, fx, &sender),
                None => capture::record(recording_job, &sender),
            };
            if let Err(error) = result { let _ = sender.blocking_send(Err(error)); }
        });
        let matched = match_windows(&mut windows, Arc::clone(&job),
            |uri, duration_ms| query_signature(&client, uri, duration_ms), report).await;
        if windows.is_closed() && !matches!(matched, Ok(Some(_))) {
            recording.await.map_err(|_| "音频采样任务异常".to_string())?;
        }
        matched
    };
    tokio::select! {
        result = tokio::time::timeout(Duration::from_secs(50), work) =>
            result.unwrap_or_else(|_| Err("识曲超时，请检查音频输入与网络后重试".into())),
        _ = job.wait() => Err("识曲已取消".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn parses_song_metadata_and_audio_offset() {
        let value = serde_json::json!({
            "matches": [{"offset": 42.75}],
            "track": {"title": "测试歌曲", "subtitle": "测试歌手", "isrc": "CNTEST1234567",
                "url": "https://www.shazam.com/track/123", "images": {"coverart": "https://img.test/cover.jpg"},
                "sections": [{"type": "SONG", "metadata": [{"title": "Album", "text": "测试专辑"}]}]}
        });
        let song = parse_match(&value).unwrap().expect("recognized track");
        assert_eq!(song.title, "测试歌曲");
        assert_eq!(song.artist, "测试歌手");
        assert_eq!(song.album, "测试专辑");
        assert_eq!(song.cover_url, "https://img.test/cover.jpg");
        assert_eq!(song.offset_seconds, Some(42.75));
    }
    #[test]
    fn distinguishes_no_match_and_malformed_response() {
        assert_eq!(parse_match(&serde_json::json!({"matches": []})).unwrap(), None);
        assert!(parse_match(&serde_json::json!({"track": {"title": 123}})).is_err());
        assert!(parse_match(&serde_json::json!({"matches": [{"id": "found-without-details"}]})).is_err());
    }

    #[test]
    fn invalid_high_quality_cover_falls_back_to_valid_standard_cover() {
        let value = serde_json::json!({"track": {"title": "歌曲",
            "images": {"coverarthq": "javascript:invalid", "coverart": "https://img.test/cover.jpg"}}});
        assert_eq!(parse_match(&value).unwrap().unwrap().cover_url, "https://img.test/cover.jpg");
    }

    fn music_samples(seconds: usize) -> Vec<i16> {
        (0..16000 * seconds).map(|index| {
            let time = index as f64 / 16000.0;
            ((time * 2.0 * std::f64::consts::PI * (300.0 + (time * 7.0).sin() * 120.0)).sin() * 14000.0
                + (time * 2.0 * std::f64::consts::PI * (1800.0 + time * 170.0)).sin() * 8000.0) as i16
        }).collect()
    }

    #[tokio::test]
    async fn unmatched_audio_uses_three_distinct_segments_and_stops() {
        let mut signatures = Vec::new();
        let result = match_samples(music_samples(12), Arc::new(Job::default()), |uri, duration| {
            signatures.push((uri, duration));
            std::future::ready(Ok(None))
        }).await.unwrap();
        assert!(result.is_none());
        assert_eq!(signatures.iter().map(|entry| entry.1).collect::<Vec<_>>(), [12000, 8000, 8000]);
        assert_ne!(signatures[0].0, signatures[1].0);
        assert_ne!(signatures[1].0, signatures[2].0);
    }

    #[tokio::test]
    async fn match_stops_retries_and_preserves_capture_relative_offset() {
        for matched_attempt in [1, 2, 3] {
            let mut attempts = 0;
            let result = match_samples(music_samples(12), Arc::new(Job::default()), |_, _| {
                attempts += 1;
                std::future::ready(if attempts == matched_attempt {
                    parse_match(&serde_json::json!({"matches": [{"offset": 30.0}], "track": {"title": "歌曲"}}))
                } else { Ok(None) })
            }).await.unwrap().unwrap();
            assert_eq!(attempts, matched_attempt);
            assert_eq!(result.offset_seconds, Some(if matched_attempt == 2 { 26.0 } else { 30.0 }));
        }
    }

    #[tokio::test]
    async fn silence_errors_and_network_failures_are_not_retried_as_catalog_misses() {
        let mut queries = 0;
        let result = match_samples(vec![0; 16000 * 12], Arc::new(Job::default()), |_, _| {
            queries += 1;
            std::future::ready(Ok(None))
        }).await;
        assert!(result.unwrap_err().contains("音乐特征不足"));
        assert_eq!(queries, 0);
        let result = match_samples(music_samples(12), Arc::new(Job::default()), |_, _| {
            queries += 1;
            std::future::ready(Err("network".into()))
        }).await;
        assert_eq!(result.unwrap_err(), "network");
        assert_eq!(queries, 1);
    }

    #[tokio::test]
    async fn cancellation_between_attempts_prevents_more_queries() {
        let job = Arc::new(Job::default());
        let mut queries = 0;
        let result = match_samples(music_samples(12), Arc::clone(&job), |_, _| {
            queries += 1;
            job.cancel();
            std::future::ready(Ok(None))
        }).await;
        assert_eq!(result.unwrap_err(), "识曲已取消");
        assert_eq!(queries, 1);
    }

    #[tokio::test]
    async fn short_audio_is_only_queried_once() {
        let mut queries = 0;
        let result = match_samples(music_samples(8), Arc::new(Job::default()), |_, duration| {
            queries += 1;
            assert_eq!(duration, 8000);
            std::future::ready(Ok(None))
        }).await.unwrap();
        assert!(result.is_none());
        assert_eq!(queries, 1);
    }

    #[tokio::test]
    async fn retries_use_newly_recorded_audio_and_report_progress() {
        let (sender, mut windows) = mpsc::channel(2);
        let samples = music_samples(24);
        sender.send(Ok(capture::CaptureWindow {
            samples: samples[..16000 * 12].to_vec(), offset_seconds: 0.0,
        })).await.unwrap();
        sender.send(Ok(capture::CaptureWindow {
            samples: samples[16000 * 12..].to_vec(), offset_seconds: 12.0,
        })).await.unwrap();
        drop(sender);
        let mut signatures = Vec::new();
        let mut phases = Vec::new();
        let matched = match_windows(&mut windows, Arc::new(Job::default()), |uri, duration| {
            signatures.push((uri, duration));
            std::future::ready(if signatures.len() == 4 {
                parse_match(&serde_json::json!({"track": {"title": "新片段命中"}, "matches": [{"offset": 40.0}]}))
            } else { Ok(None) })
        }, |phase| phases.push(phase)).await.unwrap().unwrap();
        assert_eq!(matched.title, "新片段命中");
        assert_eq!(matched.offset_seconds, Some(28.0));
        assert_eq!(signatures.iter().map(|entry| entry.1).collect::<Vec<_>>(), [12000, 8000, 8000, 12000]);
        assert_ne!(signatures[0].0, signatures[3].0);
        assert_eq!(phases, ["matching", "retrying", "matching"]);
    }

    #[tokio::test]
    async fn quiet_first_window_does_not_prevent_a_later_music_match() {
        let (sender, mut windows) = mpsc::channel(2);
        sender.send(Ok(capture::CaptureWindow {
            samples: vec![0; 16000 * 12], offset_seconds: 0.0,
        })).await.unwrap();
        sender.send(Ok(capture::CaptureWindow {
            samples: music_samples(12), offset_seconds: 12.0,
        })).await.unwrap();
        drop(sender);
        let mut queries = 0;
        let matched = match_windows(&mut windows, Arc::new(Job::default()), |_, _| {
            queries += 1;
            std::future::ready(parse_match(&serde_json::json!({"track": {"title": "歌曲"}})))
        }, |_| {}).await.unwrap().unwrap();
        assert_eq!(matched.title, "歌曲");
        assert_eq!(queries, 1);
    }

    #[tokio::test]
    async fn live_capture_errors_and_network_failures_are_not_catalog_misses() {
        for fail_capture in [true, false] {
            let (sender, mut windows) = mpsc::channel(2);
            let window = if fail_capture { Err("capture interrupted".into()) }
                else { Ok(capture::CaptureWindow { samples: music_samples(12), offset_seconds: 0.0 }) };
            sender.send(window).await.unwrap();
            sender.send(Ok(capture::CaptureWindow {
                samples: music_samples(12), offset_seconds: 12.0,
            })).await.unwrap();
            drop(sender);
            let mut queries = 0;
            let result = match_windows(&mut windows, Arc::new(Job::default()), |_, _| {
                queries += 1;
                std::future::ready(Err("network interrupted".into()))
            }, |_| {}).await;
            assert_eq!(result.unwrap_err(), if fail_capture { "capture interrupted" } else { "network interrupted" });
            assert_eq!(queries, if fail_capture { 0 } else { 1 });
        }
    }

    #[tokio::test]
    async fn cancelling_while_waiting_for_new_audio_does_not_wait_for_the_producer() {
        let (_sender, mut windows) = mpsc::channel(2);
        let job = Arc::new(Job::default());
        let recording_job = Arc::clone(&job);
        let cancel = async move {
            tokio::task::yield_now().await;
            recording_job.cancel();
        };
        let recognition = match_windows(&mut windows, job,
            |_, _| std::future::ready(Ok(None)), |_| {});
        let (result, ()) = tokio::join!(recognition, cancel);
        assert_eq!(result.unwrap_err(), "识曲已取消");
    }

    #[tokio::test]
    async fn a_first_window_match_does_not_wait_for_more_audio() {
        let (sender, mut windows) = mpsc::channel(2);
        sender.send(Ok(capture::CaptureWindow {
            samples: music_samples(12), offset_seconds: 0.0,
        })).await.unwrap();
        let matched = match_windows(&mut windows, Arc::new(Job::default()), |_, _| {
            std::future::ready(parse_match(&serde_json::json!({"track": {"title": "首段命中"}})))
        }, |_| {}).await.unwrap().unwrap();
        assert_eq!(matched.title, "首段命中");
        drop(sender);
    }
}
