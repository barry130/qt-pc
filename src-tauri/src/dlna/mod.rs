//! Native DLNA controller. Logical playback remains owned by AudioEngine.
pub mod media;
pub mod protocol;

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use reqwest::blocking::Client;
use serde::Serialize;

use crate::audio::engine::PlaySource;
use crate::provider::types::Track;
use media::{MediaServer, Resource};
use protocol::{Capabilities, Device, Renderer};

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CastState {
    pub session_id: u64,
    pub generation: u64,
    pub device_id: String,
    pub device_name: String,
    pub capabilities: Capabilities,
}

struct ManagerInner {
    devices: Mutex<HashMap<String, Renderer>>,
    selected: Mutex<Option<Connection>>,
    nonce: AtomicU64,
    io: Arc<Mutex<()>>,
}

#[derive(Clone)]
pub struct DlnaManager(Arc<ManagerInner>);
impl Default for DlnaManager {
    fn default() -> Self {
        Self(Arc::new(ManagerInner {
            devices: Mutex::new(HashMap::new()),
            selected: Mutex::new(None),
            nonce: AtomicU64::new(0),
            io: Arc::new(Mutex::new(())),
        }))
    }
}

pub struct ConnectionInner {
    pub id: u64,
    pub device: Renderer,
    pub client: Client,
    pub generation: AtomicU64,
    pub revision: AtomicU64,
    play_revision: AtomicU64,
    duration_probe_pending: AtomicBool,
    seek_revision: AtomicU64,
    volume_revision: AtomicU64,
    pub desired_play: AtomicBool,
    active: AtomicBool,
    io: Arc<Mutex<()>>,
    server: MediaServer,
    capabilities: Mutex<Capabilities>,
    ready: Arc<SwitchBarrier>,
}

struct SwitchBarrier {
    result: Mutex<Option<Result<(), String>>>,
    changed: Condvar,
}

#[derive(Clone)]
pub struct Connection(Arc<ConnectionInner>);
impl std::ops::Deref for Connection {
    type Target = ConnectionInner;
    fn deref(&self) -> &Self::Target {
        &self.0
    }
}

impl DlnaManager {
    pub fn discover(&self, timeout_ms: u64) -> Result<Vec<Device>, String> {
        let found = protocol::discover(timeout_ms)?;
        let result = found.iter().map(Renderer::device).collect();
        *self
            .0
            .devices
            .lock()
            .unwrap_or_else(|error| error.into_inner()) = found
            .into_iter()
            .map(|device| (device.id.clone(), device))
            .collect();
        Ok(result)
    }
    pub fn selected(&self) -> Option<Connection> {
        self.0
            .selected
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .clone()
    }
    pub fn select(&self, id: &str) -> Result<Connection, String> {
        let device = self
            .0
            .devices
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .get(id)
            .cloned()
            .ok_or("设备已失效，请重新搜索")?;
        let client = protocol::renderer_client(&device)?;
        let connection = Connection(Arc::new(ConnectionInner {
            capabilities: Mutex::new(device.capabilities.clone()),
            ready: Arc::new(SwitchBarrier {
                result: Mutex::new(Some(Ok(()))),
                changed: Condvar::new(),
            }),
            id: self.0.nonce.fetch_add(1, Ordering::AcqRel).wrapping_add(1),
            device,
            client,
            generation: AtomicU64::new(0),
            revision: AtomicU64::new(0),
            play_revision: AtomicU64::new(0),
            duration_probe_pending: AtomicBool::new(false),
            seek_revision: AtomicU64::new(0),
            volume_revision: AtomicU64::new(0),
            active: AtomicBool::new(true),
            desired_play: AtomicBool::new(false),
            io: self.0.io.clone(),
            server: MediaServer::start()?,
        }));
        let previous = self
            .0
            .selected
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .replace(connection.clone());
        if let Some(previous) = previous {
            let completion = if previous.device.id != connection.device.id {
                *connection
                    .ready
                    .result
                    .lock()
                    .unwrap_or_else(|error| error.into_inner()) = None;
                Some(connection.ready.clone())
            } else {
                None
            };
            self.retire(previous, completion);
        }
        Ok(connection)
    }
    pub fn disconnect(&self) {
        let previous = self
            .0
            .selected
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .take();
        if let Some(previous) = previous {
            self.retire(previous, None);
        }
    }
    fn retire(&self, previous: Connection, completion: Option<Arc<SwitchBarrier>>) {
        previous.active.store(false, Ordering::Release);
        previous.server.stop();
        let manager = self.clone();
        std::thread::spawn(move || {
            let _gate = previous
                .io
                .lock()
                .unwrap_or_else(|error| error.into_inner());
            // Reconnecting to the same UDN must never deliver an old Stop to the new session.
            let result = if manager
                .selected()
                .is_none_or(|current| current.device.id != previous.device.id)
            {
                protocol::transport(&previous.client, &previous.device, "Stop", &[])
                    .map(|_| ())
                    .map_err(|error| format!("上一个投屏设备未确认停止：{error}"))
            } else {
                Ok(())
            };
            if let Some(completion) = completion {
                *completion
                    .result
                    .lock()
                    .unwrap_or_else(|error| error.into_inner()) = Some(result);
                completion.changed.notify_all();
            }
        });
    }
}

impl Connection {
    fn await_previous_stop(&self) -> Result<(), String> {
        let result = self
            .ready
            .result
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        let (result, _) = self
            .ready
            .changed
            .wait_timeout_while(result, Duration::from_secs(20), |result| result.is_none())
            .unwrap_or_else(|error| error.into_inner());
        result
            .clone()
            .unwrap_or_else(|| Err("等待上一个投屏设备停止超时".into()))
    }
    pub fn stop_for_transition(&self, generation: u64, revision: u64) -> Result<(), String> {
        let previous = self.await_previous_stop();
        self.action(generation, revision, Action::Stop)?;
        previous
    }
    pub fn state(&self) -> CastState {
        CastState {
            session_id: self.id,
            generation: self.generation.load(Ordering::Acquire),
            device_id: self.device.id.clone(),
            device_name: self.device.name.clone(),
            capabilities: self
                .capabilities
                .lock()
                .unwrap_or_else(|error| error.into_inner())
                .clone(),
        }
    }
    pub fn matches(&self, id: u64, generation: u64) -> bool {
        self.id == id
            && self.active.load(Ordering::Acquire)
            && self.generation.load(Ordering::Acquire) == generation
    }
    pub fn begin_load(&self, generation: u64, autoplay: bool) {
        self.generation.store(generation, Ordering::Release);
        self.revision.fetch_add(1, Ordering::AcqRel);
        self.play_revision.fetch_add(1, Ordering::AcqRel);
        self.desired_play.store(autoplay, Ordering::Release);
        self.server.clear();
        self.duration_probe_pending.store(true, Ordering::Release);
    }
    pub fn change_intent(&self, autoplay: bool) {
        self.desired_play.store(autoplay, Ordering::Release);
        self.revision.fetch_add(1, Ordering::AcqRel);
        self.play_revision.fetch_add(1, Ordering::AcqRel);
    }
    pub fn change_seek(&self) {
        self.revision.fetch_add(1, Ordering::AcqRel);
        self.seek_revision.fetch_add(1, Ordering::AcqRel);
    }
    pub fn change_volume(&self) {
        self.volume_revision.fetch_add(1, Ordering::AcqRel);
    }
    pub fn effect_revision(&self, action: Action) -> u64 {
        match action {
            Action::Play | Action::Pause | Action::Stop => {
                self.play_revision.load(Ordering::Acquire)
            }
            Action::Seek(_) => self.seek_revision.load(Ordering::Acquire),
            Action::Volume(_) => self.volume_revision.load(Ordering::Acquire),
        }
    }
    fn qualify(&self, generation: u64) -> Result<(), String> {
        if self.matches(self.id, generation) {
            Ok(())
        } else {
            Err("投屏操作已被新的播放动作替代".into())
        }
    }
    // 只重试被设备明确拒绝的动作。每次重试重新核对曲目和播放意图，
    // 避免重发已成功的装载请求或在用户暂停后再次发出 Play。
    fn transport_when_ready(
        &self,
        generation: u64,
        action: &str,
        args: &[(&str, String)],
        play_revision: Option<u64>,
    ) -> Result<bool, String> {
        let mut delays = [200, 500].into_iter();
        loop {
            self.qualify(generation)?;
            if let Some(revision) = play_revision
                && (!self.desired_play.load(Ordering::Acquire)
                    || self.effect_revision(Action::Play) != revision)
            {
                return Ok(false);
            }
            match protocol::transport(&self.client, &self.device, action, args) {
                Ok(_) => return Ok(true),
                Err(error) if error.busy => {
                    let Some(delay) = delays.next() else { return Err(error.into()) };
                    std::thread::sleep(Duration::from_millis(delay));
                }
                Err(error) => return Err(error.into()),
            }
        }
    }

    fn play_when_ready(&self, generation: u64, revision: u64) -> Result<bool, String> {
        self.transport_when_ready(generation, "Play", &[("Speed", "1".into())], Some(revision))
    }

    pub fn load(
        &self,
        generation: u64,
        source: PlaySource,
        track: &Track,
        start_ms: u64,
    ) -> Result<Loaded, String> {
        self.await_previous_stop()?;
        let _gate = self.io.lock().unwrap_or_else(|error| error.into_inner());
        self.qualify(generation)?;
        self.server.clear();
        if track.start_ms.is_some() || track.end_ms.is_some() {
            return Err("DLNA 暂不支持 CUE 区间曲目".into());
        }
        let address = protocol::route_ip(&self.device)?;
        let (resource, raw, is_local, fetched_at) = match source {
            PlaySource::Local { path } => (Resource::File(path.clone().into()), path, true, None),
            PlaySource::Online {
                url,
                referer,
                fetchedAt,
            } => {
                crate::net_guard::ensure_public_http_url(&url)?;
                (
                    Resource::Online {
                        url: url.clone(),
                        referer,
                    },
                    url,
                    false,
                    Some(fetchedAt),
                )
            }
        };
        let info = self.server.probe(&resource, media::mime(&raw, false))?;
        let mime = info.mime;
        if !self.device.supports_mime(&mime) {
            return Err(format!("设备未声明支持此音频格式（{mime}）"));
        }
        self.qualify(generation)?;
        let seekable = self.device.capabilities.seek && info.seek;
        self.capabilities
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .seek = seekable;
        let uri = self.server.register(address, resource, &mime)?;
        let cover = if track.pic_url.is_empty() {
            String::new()
        } else {
            let resource = if track.pic_url.starts_with("http") {
                Some(Resource::Online {
                    url: track.pic_url.clone(),
                    referer: String::new(),
                })
            } else if std::path::Path::new(&track.pic_url).is_absolute() {
                Some(Resource::File(track.pic_url.clone().into()))
            } else {
                None
            };
            resource
                .and_then(|resource| {
                    self.server
                        .register(address, resource, media::mime(&track.pic_url, true))
                        .ok()
                })
                .unwrap_or_default()
        };
        let duration_ms = if is_local {
            crate::local::read_metadata(std::path::Path::new(&raw))
                .map_or(0, |meta| (meta.duration_secs * 1000.0).round() as u64)
        } else {
            0
        };
        let metadata = metadata(track, &uri, &mime, &cover, duration_ms);
        self.stop_before_load(generation)?;
        self.qualify(generation)?;
        self.transport_when_ready(
            generation,
            "SetAVTransportURI",
            &[
                ("CurrentURI", uri.clone()),
                ("CurrentURIMetaData", metadata),
            ],
            None,
        )?;
        self.qualify(generation)?;
        // Some devices only accept Seek after Play.
        let mut playing = self.play_when_ready(generation, self.effect_revision(Action::Play))?;
        if start_ms > 0 && seekable {
            self.qualify(generation)?;
            protocol::transport(
                &self.client,
                &self.device,
                "Seek",
                &[
                    ("Unit", "REL_TIME".into()),
                    ("Target", protocol::format_time(start_ms)),
                ],
            )?;
        }
        self.qualify(generation)?;
        if playing && !self.desired_play.load(Ordering::Acquire) {
            protocol::transport(
                &self.client,
                &self.device,
                if self.device.capabilities.pause {
                    "Pause"
                } else {
                    "Stop"
                },
                &[],
            )?;
            playing = false;
        } else if !playing && self.desired_play.load(Ordering::Acquire) {
            playing = self.play_when_ready(generation, self.effect_revision(Action::Play))?;
        }
        self.qualify(generation)?;
        Ok(Loaded {
            duration_ms,
            uri,
            play_url: (!is_local).then_some(raw),
            is_local,
            fetched_at,
            playing,
            position_ms: if seekable { start_ms } else { 0 },
        })
    }
    /// Stop acknowledgements can precede decoder teardown on televisions.
    /// Keep the I/O gate through the bounded wait and recheck the media generation.
    fn stop_before_load(&self, generation: u64) -> Result<(), String> {
        self.qualify(generation)?;
        if protocol::transport(&self.client, &self.device, "Stop", &[]).is_err() {
            // Empty renderers may reject Stop; the following URI load is authoritative.
            return Ok(());
        }
        let deadline = Instant::now() + Duration::from_secs(3);
        for _ in 0..12 {
            self.qualify(generation)?;
            let state = protocol::transport(&self.client, &self.device, "GetTransportInfo", &[])?;
            self.qualify(generation)?;
            if matches!(
                state.av_field("CurrentTransportState").to_ascii_uppercase().as_str(),
                "STOPPED" | "NO_MEDIA_PRESENT"
            ) {
                return Ok(());
            }
            if Instant::now() >= deadline {
                break;
            }
            std::thread::sleep(Duration::from_millis(250));
        }
        Err("接收设备尚未停止旧曲，请重试".into())
    }
    pub fn action(&self, generation: u64, revision: u64, action: Action) -> Result<(), String> {
        let _gate = self.io.lock().unwrap_or_else(|error| error.into_inner());
        self.qualify(generation)?;
        if self.effect_revision(action) != revision {
            return Err("投屏控制已被新的同类操作替代".into());
        }
        match action {
            Action::Play => return self.play_when_ready(generation, revision).map(|_| ()),
            Action::Pause => {
                if !self.device.capabilities.pause {
                    return Err("此设备不支持暂停，可停止投屏".into());
                }
                protocol::transport(&self.client, &self.device, "Pause", &[]).map(|_| ())
            }
            Action::Stop => {
                protocol::transport(&self.client, &self.device, "Stop", &[]).map(|_| ())
            }
            Action::Seek(ms) => {
                if !self
                    .capabilities
                    .lock()
                    .unwrap_or_else(|error| error.into_inner())
                    .seek
                {
                    return Err("此设备或当前音频不支持进度拖动".into());
                }
                protocol::transport(
                    &self.client,
                    &self.device,
                    "Seek",
                    &[
                        ("Unit", "REL_TIME".into()),
                        ("Target", protocol::format_time(ms)),
                    ],
                )
                .map(|_| ())
            }
            Action::Volume(value) => {
                if !self.device.capabilities.volume {
                    return Err("此设备不支持远程音量".into());
                }
                let service = self.device.rendering.as_ref().ok_or("设备没有音量服务")?;
                let range = self
                    .device
                    .volume_max
                    .saturating_sub(self.device.volume_min);
                let volume =
                    self.device.volume_min + (value.clamp(0.0, 1.0) * range as f32).round() as u32;
                protocol::soap(
                    &self.client,
                    service,
                    "SetVolume",
                    &[
                        ("InstanceID", "0".into()),
                        ("Channel", "Master".into()),
                        ("DesiredVolume", volume.to_string()),
                    ],
                )
                .map(|_| ())
            }
        }
        .map_err(String::from)
    }
    pub fn poll(&self, generation: u64, known_duration_ms: u64) -> Result<Poll, String> {
        let _gate = self.io.lock().unwrap_or_else(|error| error.into_inner());
        self.qualify(generation)?;
        let revision = self.revision.load(Ordering::Acquire);
        let (position, position_error) = match protocol::transport(&self.client, &self.device, "GetPositionInfo", &[]) {
            Ok(position) => (position, None),
            Err(error) if matches!(error.fault_code, Some(701 | 702)) => (Default::default(), Some(error)),
            Err(error) => return Err(error.into()),
        };
        let position_at = Instant::now();
        self.qualify(generation)?;
        let mut duration_ms = protocol::parse_time(position.av_field("TrackDuration"));
        let relative = position.av_field("RelTime");
        let raw_position = if relative.is_empty() {
            protocol::parse_time(position.av_field("AbsTime"))
        } else {
            protocol::parse_time(relative)
        };
        let mut uri = position.av_field("TrackURI").to_owned();
        if raw_position.is_some_and(|ms| ms > 0) {
            // Some renderers only expose a duration via GetMediaInfo. Probe once
            // per load if we already have the URI.
            let need_duration = known_duration_ms == 0 && duration_ms.unwrap_or(0) == 0
                && self.duration_probe_pending.swap(false, Ordering::AcqRel);
            let limit = duration_ms.filter(|&ms| ms > 0).unwrap_or(known_duration_ms);
            let need_uri = uri.is_empty()
                && (!relative.is_empty() || raw_position.is_some_and(|ms| ms <= limit));
            if need_duration || need_uri {
                let media = protocol::transport(&self.client, &self.device, "GetMediaInfo", &[]);
                self.qualify(generation)?;
                if let Ok(media) = media {
                    let current = media.av_field("CurrentURI");
                    if uri.is_empty() {
                        uri = current.to_owned();
                    }
                    if !uri.is_empty() && uri == current && duration_ms.unwrap_or(0) == 0 {
                        duration_ms = protocol::parse_time(media.av_field("MediaDuration"));
                    }
                }
            }
        }
        let position_ms = if relative.is_empty() {
            let limit = duration_ms.filter(|&ms| ms > 0).unwrap_or(known_duration_ms);
            raw_position.filter(|&ms| limit > 0 && ms <= limit)
        } else {
            raw_position
        };
        let transport = protocol::transport(&self.client, &self.device, "GetTransportInfo", &[])?;
        self.qualify(generation)?;
        let phase = transport.av_field("CurrentTransportState").to_ascii_uppercase();
        if let Some(error) = position_error
            && !matches!(phase.as_str(), "STOPPED" | "NO_MEDIA_PRESENT")
        {
            return Err(error.into());
        }
        Ok(Poll {
            phase,
            position_ms,
            position_at,
            duration_ms,
            uri,
            revision,
        })
    }
}

#[tauri::command(rename = "dlna_discover")]
pub async fn cmd_discover(
    state: tauri::State<'_, crate::AppState>,
    timeout_ms: Option<u64>,
) -> Result<Vec<Device>, String> {
    let manager = state.engine.dlna_manager();
    tauri::async_runtime::spawn_blocking(move || manager.discover(timeout_ms.unwrap_or(3000)))
        .await
        .map_err(|error| error.to_string())?
}

#[tauri::command(rename = "dlna_connect")]
pub async fn cmd_connect(
    state: tauri::State<'_, crate::AppState>,
    device_id: String,
) -> Result<CastState, String> {
    state.engine.connect_dlna(device_id).await
}

#[tauri::command(rename = "dlna_disconnect")]
pub async fn cmd_disconnect(
    state: tauri::State<'_, crate::AppState>,
    return_to_local: Option<bool>,
) -> Result<(), String> {
    state
        .engine
        .disconnect_dlna(return_to_local.unwrap_or(false))
        .await
}

pub struct Loaded {
    pub uri: String,
    pub play_url: Option<String>,
    pub is_local: bool,
    pub fetched_at: Option<u64>,
    pub playing: bool,
    pub position_ms: u64,
    pub duration_ms: u64,
}

#[derive(Clone, Copy)]
pub enum Action {
    Play,
    Pause,
    Stop,
    Seek(u64),
    Volume(f32),
}

pub struct Poll {
    pub phase: String,
    pub position_ms: Option<u64>,
    pub position_at: Instant,
    pub duration_ms: Option<u64>,
    pub uri: String,
    pub revision: u64,
}

fn metadata(track: &Track, uri: &str, mime: &str, cover: &str, duration_ms: u64) -> String {
    let cover = if cover.is_empty() {
        String::new()
    } else {
        format!(
            "<upnp:albumArtURI>{}</upnp:albumArtURI>",
            protocol::escape(cover)
        )
    };
    let duration = if duration_ms > 0 {
        format!(" duration=\"{}.{:03}\"", protocol::format_time(duration_ms), duration_ms % 1000)
    } else {
        String::new()
    };
    format!("<DIDL-Lite xmlns=\"urn:schemas-upnp-org:metadata-1-0/DIDL-Lite/\" xmlns:dc=\"http://purl.org/dc/elements/1.1/\" xmlns:upnp=\"urn:schemas-upnp-org:metadata-1-0/upnp/\"><item id=\"0\" parentID=\"0\" restricted=\"1\"><dc:title>{}</dc:title><upnp:artist>{}</upnp:artist><upnp:album>{}</upnp:album><upnp:class>object.item.audioItem.musicTrack</upnp:class>{cover}<res protocolInfo=\"http-get:*:{mime}:*\"{duration}>{}</res></item></DIDL-Lite>",
        protocol::escape(&track.title), protocol::escape(&track.singer), protocol::escape(&track.album), protocol::escape(uri))
}

/// Tracks the last device-reported PLAYING sample, not the UI's extrapolated time.
/// The caller scopes this to one media load and clears it on failed transport I/O.
#[derive(Default)]
pub struct NaturalEndTracker {
    playing: Option<(u64, std::time::Instant, u64)>,
    /// Near-end position the renderer keeps reporting while PLAYING/PAUSED:
    /// (anchor position, revision, first seen, already completed).
    stall: Option<(u64, u64, std::time::Instant, bool)>,
}

impl NaturalEndTracker {
    pub fn reset(&mut self) {
        self.playing = None;
        self.stall = None;
    }

    /// Stale control receipts are ignored without consuming current evidence.
    pub fn observe(
        &mut self,
        poll: &Poll,
        expected_uri: &str,
        duration_ms: u64,
        desired_play: bool,
        current_revision: u64,
        now: std::time::Instant,
    ) -> bool {
        if poll.revision != current_revision {
            return false;
        }
        let same_uri = !expected_uri.is_empty() && poll.uri == expected_uri;
        let uri_owned = same_uri || poll.uri.is_empty();
        let previous = self.playing.take();
        let ended = previous.is_some_and(|(position_ms, received_at, revision)| {
            let Some(elapsed) = now.checked_duration_since(received_at) else {
                return false;
            };
            // A lost/very slow poll is not evidence that playback kept moving.
            if revision != current_revision || elapsed > Duration::from_millis(5000) {
                return false;
            }
            let estimated = position_ms.saturating_add(elapsed.as_millis() as u64);
            let candidate = estimated.max(poll.position_ms.unwrap_or(0)).min(duration_ms);
            natural_end(true, &poll.phase, candidate, duration_ms,
                desired_play, uri_owned)
        });
        // Some renderers pass through TRANSITIONING between the last PLAYING
        // sample and STOPPED; that hop keeps (never renews) the earlier sample.
        if desired_play && uri_owned && poll.phase == "TRANSITIONING" {
            self.playing = previous.filter(|(_, _, revision)| *revision == current_revision);
        }
        if desired_play && same_uri && poll.phase == "PLAYING"
            && let Some(position_ms) = poll.position_ms.filter(|position| *position > 0)
        {
            self.playing = Some((position_ms, poll.position_at, current_revision));
        }
        ended || self.observe_stall(poll, same_uri, duration_ms, desired_play, current_revision)
    }

    /// Renderers that never report STOPPED keep PLAYING/PAUSED with a frozen
    /// position at the end. Three seconds without movement there completes once.
    fn observe_stall(&mut self, poll: &Poll, same_uri: bool, duration_ms: u64,
        desired_play: bool, current_revision: u64) -> bool {
        let near_end = poll.position_ms.filter(|position| {
            desired_play && same_uri && duration_ms > 2000 && *position > 0
                && matches!(poll.phase.as_str(), "PLAYING" | "PAUSED_PLAYBACK")
                && position.saturating_add(STALL_END_WINDOW_MS) >= duration_ms
        });
        let Some(position_ms) = near_end else {
            self.stall = None;
            return false;
        };
        let (anchor, since, fired) = match self.stall {
            Some((anchor, revision, since, fired))
                if revision == current_revision && anchor.abs_diff(position_ms) <= 500 => (anchor, since, fired),
            _ => (position_ms, poll.position_at, false),
        };
        let stalled = !fired && poll.position_at.checked_duration_since(since)
            .is_some_and(|frozen| frozen >= Duration::from_millis(STALL_END_MS));
        self.stall = Some((anchor, current_revision, since, fired || stalled));
        stalled
    }
}

const STALL_END_WINDOW_MS: u64 = 1500;
const STALL_END_MS: u64 = 3000;

/// Reported durations often exceed the streamed audio by a few seconds.
pub fn end_tolerance_ms(duration_ms: u64) -> u64 {
    (duration_ms * 3 / 100).clamp(1800, 8000)
}

/// Terminal state and URI compatibility alone do not establish natural completion.
/// Callers also require fresh, current-control PLAYING evidence.
pub fn natural_end(
    was_playing: bool,
    phase: &str,
    previous_ms: u64,
    duration_ms: u64,
    desired_play: bool,
    uri_owned: bool,
) -> bool {
    was_playing
        && desired_play
        && uri_owned
        && matches!(phase, "STOPPED" | "NO_MEDIA_PRESENT")
        && duration_ms > 2000
        && previous_ms > 0
        && previous_ms.saturating_add(end_tolerance_ms(duration_ms)) >= duration_ms
}

/// Isolated real transport for adapter regressions; never discovers LAN devices.
#[cfg(test)]
pub(crate) fn loopback_test_connection(
    pause: bool,
    control_url: tauri::Url,
) -> (Connection, media::MediaServerRun) {
    assert_eq!(control_url.host_str(), Some("127.0.0.1"));
    let client = Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(3))
        .build()
        .unwrap();
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let (server, run) = MediaServer::start_owned_loopback(listener, client.clone()).unwrap();
    let capabilities = Capabilities { pause, ..Capabilities::default() };
    let device = Renderer {
        id: "uuid:pause-regression".into(),
        name: "Pause regression".into(),
        location: control_url.clone(),
        transport: protocol::Service {
            kind: "urn:schemas-upnp-org:service:AVTransport:1".into(),
            control_url: control_url.clone(),
            scpd_url: control_url,
        },
        rendering: None,
        connection: None,
        capabilities: capabilities.clone(),
        mime_types: Vec::new(),
        volume_min: 0,
        volume_max: 100,
        peer_ip: None,
    };
    let connection = Connection(Arc::new(ConnectionInner {
        id: 1,
        device,
        client,
        generation: AtomicU64::new(0),
        revision: AtomicU64::new(0),
        play_revision: AtomicU64::new(0),
        duration_probe_pending: AtomicBool::new(false),
        seek_revision: AtomicU64::new(0),
        volume_revision: AtomicU64::new(0),
        desired_play: AtomicBool::new(false),
        active: AtomicBool::new(true),
        io: Arc::new(Mutex::new(())),
        server,
        capabilities: Mutex::new(capabilities),
        ready: Arc::new(SwitchBarrier {
            result: Mutex::new(Some(Ok(()))),
            changed: Condvar::new(),
        }),
    }));
    (connection, run)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn stopped_requires_qualified_near_end_playback() {
        assert!(natural_end(true, "STOPPED", 29_000, 30_000, true, true));
        assert!(!natural_end(false, "STOPPED", 29_000, 30_000, true, true));
        assert!(!natural_end(true, "STOPPED", 0, 30_000, true, true));
        assert!(!natural_end(true, "STOPPED", 29_000, 30_000, false, true));
        // uri_owned=false（外来内容）不是自然结束。
        assert!(!natural_end(true, "STOPPED", 29_000, 30_000, true, false));
        assert!(!natural_end(true, "STOPPED", 29_000, 0, true, true));
        assert!(!natural_end(
            true,
            "PAUSED_PLAYBACK",
            29_000,
            30_000,
            true,
            true
        ));
    }

    /// Predicate-only checks; URI mapping and timed evidence are tested below.
    #[test]
    fn compatible_terminal_states_require_near_end_evidence() {
        // STOPPED 与 NO_MEDIA_PRESENT 同为终态，near-end 时都算自然结束。
        assert!(natural_end(true, "NO_MEDIA_PRESENT", 29_000, 30_000, true, true));
        assert!(natural_end(true, "STOPPED", 30_000, 30_000, true, true));
        assert!(natural_end(true, "NO_MEDIA_PRESENT", 29_500, 30_000, true, true));
        // 终态但远离结尾（如手动停止后位置归零）不算自然结束。
        assert!(!natural_end(true, "NO_MEDIA_PRESENT", 1_000, 30_000, true, true));
        assert!(!natural_end(true, "NO_MEDIA_PRESENT", 0, 30_000, true, true));
        // 非终态相位即便 near-end 也不算。
        assert!(!natural_end(true, "TRANSITIONING", 29_000, 30_000, true, true));
        assert!(!natural_end(true, "PLAYING", 29_000, 30_000, true, true));
        // 外来内容（uri_owned=false）即便 NO_MEDIA_PRESENT 也不算。
        assert!(!natural_end(true, "NO_MEDIA_PRESENT", 29_000, 30_000, true, false));
        // 暂停意图 / 时长未知仍被否决。
        assert!(!natural_end(true, "NO_MEDIA_PRESENT", 29_000, 30_000, false, true));
        assert!(!natural_end(true, "NO_MEDIA_PRESENT", 29_000, 0, true, true));
    }

    fn samples_at(position_at: Instant) -> impl Fn(&str, &str, u64, u64) -> Poll {
        move |phase, uri, position_ms, revision| Poll {
            phase: phase.into(), uri: uri.into(), position_ms: Some(position_ms),
            position_at, duration_ms: Some(60_000), revision,
        }
    }

    #[test]
    fn natural_end_tracker_requires_a_meaningful_duration() {
        let uri = "http://127.0.0.1/media/current";
        for duration in [0, 1, 1000, 2000] {
            let mut tracker = NaturalEndTracker::default();
            let now = std::time::Instant::now();
            let sample = samples_at(now);
            assert!(!tracker.observe(&sample("PLAYING", uri, 900, 1), uri, duration, true, 1, now));
            assert!(!tracker.observe(&sample("STOPPED", "", 0, 1), uri, duration, true, 1,
                now + Duration::from_millis(100)), "duration={duration}");
        }
    }

    #[test]
    fn natural_end_tracker_accepts_owned_or_empty_terminal_uri_once() {
        let uri = "http://127.0.0.1/media/current";
        let now = std::time::Instant::now();
        let sample = samples_at(now);
        for phase in ["STOPPED", "NO_MEDIA_PRESENT"] {
            for terminal_uri in [uri, ""] {
                let mut tracker = NaturalEndTracker::default();
                assert!(!tracker.observe(&sample("PLAYING", uri, 58_000, 1), uri, 60_000, true, 1, now));
                let terminal = sample(phase, terminal_uri, 0, 1);
                let at = now + Duration::from_millis(1500);
                assert!(tracker.observe(&terminal, uri, 60_000, true, 1, at), "{phase}/{terminal_uri}");
                assert!(!tracker.observe(&terminal, uri, 60_000, true, 1, at), "consumed once");
            }
        }
    }

    #[test]
    fn natural_end_tracker_requires_fresh_owned_device_playing_evidence() {
        let uri = "http://127.0.0.1/media/current";
        let now = std::time::Instant::now();
        let sample = samples_at(now);
        for (first_phase, first_uri, first_position, terminal_uri, intent, elapsed) in [
            ("PLAYING", uri, 59_000, uri, true, 5001),
            ("PLAYING", uri, 59_000, "http://127.0.0.1/foreign", true, 100),
            ("PLAYING", uri, 59_000, uri, false, 100),
            ("PLAYING", uri, 10_000, uri, true, 1500),
            ("PLAYING", uri, 0, uri, true, 1500),
            ("PLAYING", "", 59_000, "", true, 100),
            ("PLAYING", "http://127.0.0.1/foreign", 59_000, "", true, 100),
            ("PAUSED_PLAYBACK", uri, 59_000, "", true, 100),
            ("TRANSITIONING", uri, 59_000, "", true, 100),
        ] {
            let mut tracker = NaturalEndTracker::default();
            assert!(!tracker.observe(&sample(first_phase, first_uri, first_position, 1), uri, 60_000, true, 1, now));
            assert!(!tracker.observe(&sample("STOPPED", terminal_uri, 0, 1), uri, 60_000, intent, 1,
                now + Duration::from_millis(elapsed)), "{first_phase}/{first_uri}/{first_position}/{terminal_uri}/{intent}/{elapsed}");
        }
        let mut tracker = NaturalEndTracker::default();
        assert!(!tracker.observe(&sample("STOPPED", "", 59_000, 1), uri, 60_000, true, 1, now), "fresh load");
        let slow = samples_at(now - Duration::from_secs(6))("PLAYING", uri, 59_000, 1);
        tracker.observe(&slow, uri, 60_000, true, 1, now);
        assert!(!tracker.observe(&sample("STOPPED", "", 0, 1), uri, 60_000, true, 1, now),
            "delayed transport or media lookup must not renew an old position");
    }

    #[test]
    fn natural_end_tracker_invalidates_on_nonplaying_error_and_control_changes() {
        let uri = "http://127.0.0.1/media/current";
        let now = std::time::Instant::now();
        let sample = samples_at(now);
        for phase in ["PAUSED_PLAYBACK", "UNKNOWN", "PLAYING"] {
            let mut tracker = NaturalEndTracker::default();
            tracker.observe(&sample("PLAYING", uri, 59_000, 1), uri, 60_000, true, 1, now);
            // Even PLAYING with no usable raw position cannot preserve older evidence.
            tracker.observe(&sample(phase, uri, 0, 1), uri, 60_000, true, 1, now);
            assert!(!tracker.observe(&sample("STOPPED", "", 0, 1), uri, 60_000, true, 1, now));
        }
        let mut tracker = NaturalEndTracker::default();
        tracker.observe(&sample("PLAYING", uri, 59_000, 1), uri, 60_000, true, 1, now);
        tracker.reset(); // A failed transport poll or new load revokes the sample.
        assert!(!tracker.observe(&sample("STOPPED", "", 0, 1), uri, 60_000, true, 1, now));
        tracker.observe(&sample("PLAYING", uri, 59_000, 1), uri, 60_000, true, 1, now);
        assert!(!tracker.observe(&sample("STOPPED", "", 0, 2), uri, 60_000, true, 2, now), "new play/seek revision");
        tracker.observe(&sample("PLAYING", uri, 59_000, 2), uri, 60_000, true, 2, now);
        assert!(!tracker.observe(&sample("STOPPED", "", 0, 1), uri, 60_000, true, 2, now), "stale receipt");
        assert!(tracker.observe(&sample("STOPPED", "", 0, 2), uri, 60_000, true, 2, now), "stale receipt did not consume newer sample");
    }

    #[test]
    fn natural_end_tracker_uses_current_position_and_bounded_monotonic_time() {
        let uri = "http://127.0.0.1/media/current";
        let now = std::time::Instant::now();
        let sample = samples_at(now);
        for (previous, current, elapsed, expected) in [
            (58_000, 59_500, 0, true), (58_000, 0, 199, false),
            (58_000, 0, 200, true), (53_200, 0, 5000, true),
            (53_200, 0, 5001, false), (59_000, u64::MAX, 100, true),
        ] {
            let mut tracker = NaturalEndTracker::default();
            tracker.observe(&sample("PLAYING", uri, previous, 1), uri, 60_000, true, 1, now);
            assert_eq!(tracker.observe(&sample("STOPPED", uri, current, 1), uri, 60_000, true, 1,
                now + Duration::from_millis(elapsed)), expected, "{previous}/{current}/{elapsed}");
        }
        let mut tracker = NaturalEndTracker::default();
        tracker.observe(&sample("PLAYING", uri, 59_000, 1), uri, 60_000, true, 1, now);
        assert!(!tracker.observe(&sample("STOPPED", uri, 0, 1), uri, 60_000, true, 1,
            now - Duration::from_millis(1)), "clock moved backwards");
    }

    #[test]
    fn natural_end_tracker_keeps_playing_evidence_across_transitioning() {
        let uri = "http://127.0.0.1/media/current";
        let now = std::time::Instant::now();
        let sample = samples_at(now);
        for (position, expected) in [(59_000, true), (20_000, false)] {
            let mut tracker = NaturalEndTracker::default();
            assert!(!tracker.observe(&sample("PLAYING", uri, position, 1), uri, 60_000, true, 1, now));
            assert!(!tracker.observe(&sample("TRANSITIONING", "", 0, 1), uri, 60_000, true, 1,
                now + Duration::from_millis(500)));
            let stop = sample("STOPPED", "", 0, 1);
            assert_eq!(tracker.observe(&stop, uri, 60_000, true, 1, now + Duration::from_millis(1000)), expected, "{position}");
            assert!(!tracker.observe(&stop, uri, 60_000, true, 1, now + Duration::from_millis(2000)), "completes once");
        }
        let mut tracker = NaturalEndTracker::default();
        tracker.observe(&sample("PLAYING", uri, 59_000, 1), uri, 60_000, true, 1, now);
        tracker.observe(&sample("TRANSITIONING", "", 0, 1), uri, 60_000, false, 1, now);
        assert!(!tracker.observe(&sample("STOPPED", "", 0, 1), uri, 60_000, true, 1, now), "pause intent revokes evidence");
    }

    #[test]
    fn natural_end_tolerates_streams_shorter_than_reported_duration() {
        assert_eq!(end_tolerance_ms(60_000), 1800);
        assert_eq!(end_tolerance_ms(180_000), 5400);
        assert_eq!(end_tolerance_ms(600_000), 8000);
        assert!(natural_end(true, "STOPPED", 175_000, 180_000, true, true));
        assert!(!natural_end(true, "STOPPED", 170_000, 180_000, true, true));
        let uri = "http://127.0.0.1/media/current";
        let now = std::time::Instant::now();
        let sample = samples_at(now);
        let mut tracker = NaturalEndTracker::default();
        tracker.observe(&sample("PLAYING", uri, 175_500, 1), uri, 180_000, true, 1, now);
        assert!(tracker.observe(&sample("STOPPED", "", 0, 1), uri, 180_000, true, 1, now + Duration::from_millis(1000)));
    }

    #[test]
    fn natural_end_tracker_completes_a_renderer_frozen_at_the_end_once() {
        let uri = "http://127.0.0.1/media/current";
        let start = std::time::Instant::now();
        for phase in ["PLAYING", "PAUSED_PLAYBACK"] {
            let mut tracker = NaturalEndTracker::default();
            let mut completions = 0;
            for second in 0..8 {
                let poll = samples_at(start + Duration::from_secs(second))(phase, uri, 59_500, 1);
                if tracker.observe(&poll, uri, 60_000, true, 1, poll.position_at) { completions += 1; }
                assert_eq!(completions, usize::from(second >= 3), "{phase}/{second}");
            }
        }
        for (desired_play, position, poll_uri) in [(false, 59_500, uri), (true, 50_000, uri), (true, 59_500, "")] {
            let mut tracker = NaturalEndTracker::default();
            for second in 0..8 {
                let poll = samples_at(start + Duration::from_secs(second))("PAUSED_PLAYBACK", poll_uri, position, 1);
                assert!(!tracker.observe(&poll, uri, 60_000, desired_play, 1, poll.position_at),
                    "{desired_play}/{position}/{poll_uri}");
            }
        }
        let mut tracker = NaturalEndTracker::default();
        for (second, position) in [(0, 58_600), (1, 59_600), (2, 59_600), (3, 59_600)] {
            let poll = samples_at(start + Duration::from_secs(second))("PLAYING", uri, position, 1);
            assert!(!tracker.observe(&poll, uri, 60_000, true, 1, poll.position_at), "moving then frozen < 3s");
        }
    }

    #[test]
    #[ignore = "requires tools/dlna/emulator.mjs and DLNA_TEST_RENDERER_URL"]
    fn emulator_production_transport_and_media() {
        use crate::provider::types::SourceId;
        let location = std::env::var("DLNA_TEST_RENDERER_URL").expect("renderer device.xml URL");
        let client = protocol::client().unwrap();
        let device = protocol::inspect(&client, tauri::Url::parse(&location).unwrap()).unwrap();
        let discovered = protocol::discover(1000).unwrap();
        assert!(discovered.iter().any(|renderer| renderer.id == device.id),
            "production SSDP discovery did not find the running emulator");
        let manager = DlnaManager::default();
        manager
            .0
            .devices
            .lock()
            .unwrap()
            .insert(device.id.clone(), device.clone());
        let connection = manager.select(&device.id).unwrap();
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("tests/fixtures/self-authored-silence.wav");
        let track = Track {
            id: path.to_string_lossy().into_owned(),
            platform: SourceId::new("local"),
            title: "DLNA <test> & 本地".into(),
            singer: "QuietMusic".into(),
            album: "test".into(),
            pic_url: String::new(),
            duration: 30.0,
            recording: Default::default(), music_id: None,
            start_ms: None,
            end_ms: None,
        };
        connection.begin_load(1, true);
        let loaded = connection
            .load(
                1,
                PlaySource::Local {
                    path: track.id.clone(),
                },
                &track,
                0,
            )
            .unwrap();
        let state = connection.poll(1, 30_000).unwrap();
        assert_eq!(state.phase, "PLAYING");
        assert_eq!(state.uri, loaded.uri);
        let head = client.head(&loaded.uri).send().unwrap();
        assert_eq!(head.status().as_u16(), 200);
        assert!(head.headers().contains_key("content-length"));
        let range = client
            .get(&loaded.uri)
            .header("Range", "bytes=0-15")
            .send()
            .unwrap();
        assert_eq!(range.status().as_u16(), 206);
        assert_eq!(range.bytes().unwrap().len(), 16);
        connection.change_intent(false);
        connection
            .action(1, connection.effect_revision(Action::Pause), Action::Pause)
            .unwrap();
        assert_eq!(connection.poll(1, 30_000).unwrap().phase, "PAUSED_PLAYBACK");
        connection.change_intent(true);
        let play_revision = connection.effect_revision(Action::Play);
        connection.change_volume();
        // A later volume operation must not revoke an independent Play.
        connection.action(1, play_revision, Action::Play).unwrap();
        connection
            .action(
                1,
                connection.effect_revision(Action::Volume(0.4)),
                Action::Volume(0.4),
            )
            .unwrap();
        assert_eq!(connection.poll(1, 30_000).unwrap().phase, "PLAYING");
        connection.change_seek();
        connection
            .action(
                1,
                connection.effect_revision(Action::Seek(5000)),
                Action::Seek(5000),
            )
            .unwrap();
        assert!(connection.poll(1, 30_000).unwrap().position_ms.unwrap() >= 5000);
        connection.begin_load(2, false);
        assert!(connection.action(1, play_revision, Action::Play).is_err());
        connection
            .action(2, connection.effect_revision(Action::Stop), Action::Stop)
            .unwrap();
        assert_eq!(connection.poll(2, 30_000).unwrap().phase, "STOPPED");
        manager.disconnect();
    }
}
