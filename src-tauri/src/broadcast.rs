//! 网络广播电台板块（LX-FM 泷芯流光模式）的桌面后端。
//!
//! ## 数据源（三套，互不混流）
//! 1. **云听官方专线** `https://ytmsout.radio.cn/web`：分类/省份/电台三条 GET，
//!    请求以 `sign`/`timestamp`/`equipmentId`/`platformCode` 头签名（参数自然
//!    升序拼接 `k=v&timestamp=<毫秒>&key=<SIGN_KEY>` 后 UTF-8 MD5 大写）。
//!    契约依据 _tmp/lx-fm-contracts.md（LX-FM Kotlin 源码静态核对）。
//!    **实测（2026-11-20）**：全国 19 台的 mp3PlayUrlHigh/Low、playUrlLow、
//!    playUrlMulti 全部是 .m3u8（HLS）；省台（如广东 50 台）的 mp3PlayUrlHigh/Low
//!    是 ytcastmp3.radio.cn 的渐进式 MP3 直链（audio/mpeg、无 Content-Length）。
//!    字段名不代表封装，一律按最终 URL 判别 HLS。
//! 2. **radio-browser.info 公网目录**：de1/nl1/at1 镜像，异常时轮换，4 次尝试；
//!    `/json/stations/search?countrycode=CN&hidebroken=true&order=votes&reverse=true`。
//!    省份中文用 name 搜索 + 拼音映射用 state 搜索并行，按 stationuuid 去重。
//! 3. **央视伴音预置**：14 条硬编码（源自 LX-FM PresetsData.kt 原文），全部 HLS，
//!    桌面端抽取 TS 分片的音轨播放。
//!
//! ## 播放：独立直播音路（不经音乐引擎）
//! 渐进式直播流对 Range 请求回 200（服务器忽略 Range），且无 Content-Length——
//! 引擎的 range_reader 200 退化是「先下完再播」，无限直播流永远等不完。所以这里
//! 自建最小直播管线：下载线程把响应体持续追加到临时 spool 文件；解码线程用
//! 「阻塞尾巴 Read+Seek」（读到达写入尾巴时等待新数据，超时判中断）包住该文件，
//! 交给 rodio Decoder -> Sink。OutputStream/Sink 都锁在解码线程内（OutputStream
//! 非 Send），控制经 channel 下发。广播与音乐队列/统计口径完全隔离。
//!
//! HLS 清单与分片由 hls 模块读取，音频送入相同的独立直播音路。

mod hls;

use std::collections::HashMap;
use std::io::{Read, Write};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, OnceLock, RwLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use md5::{Digest, Md5};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter};

use rodio::{ChannelCount, SampleRate, Source};
use crate::audio::fx::{AudioFx, MAX_PCM_TAPS};
use crate::audio::pcm_tap::PcmTap;

// ---------- 常量 ----------

/// 云听官方专线 Base（无末尾斜杠）。连接 6s、读取 8s（LX-FM 契约）。
const YT_BASE: &str = "https://ytmsout.radio.cn/web";
const YT_SIGN_KEY: &str = "f0fc4c668392f9f9a447e48584c214ee";
const YT_USER_AGENT: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";
const YT_EQUIPMENT_ID: &str = "0000";
const YT_PLATFORM_CODE: &str = "WEB";
/// 云听列表缓存 TTL（LX-FM DedicatedSourceManager 同值）。
const YT_CACHE_TTL: Duration = Duration::from_millis(3_600_000);

/// radio-browser 镜像（顺序即初始优先级），连接 3.5s、读取 4.5s。
const RB_MIRRORS: [&str; 3] = [
    "https://de1.api.radio-browser.info",
    "https://nl1.api.radio-browser.info",
    "https://at1.api.radio-browser.info",
];
const RB_USER_AGENT: &str = "qtMusic-broadcast/1.0";
const RB_CONNECT_TIMEOUT: Duration = Duration::from_millis(3_500);
const RB_READ_TIMEOUT: Duration = Duration::from_millis(4_500);

/// 直播流读尾巴等待上限：超过视为中断。
const LIVE_STALL_TIMEOUT: Duration = Duration::from_secs(15);
/// 起播前等待首段数据的上限（下载线程已连上但迟迟不给头也掐）。
const LIVE_FIRST_BYTES_TIMEOUT: Duration = Duration::from_secs(8);
/// 交给解码器探测前至少攒够的字节（MP3 头 + 若干帧）。
const LIVE_MIN_PROBE_BYTES: u64 = 16 * 1024;

// ---------- 输出模型（serde camelCase，前端直接消费） ----------

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BroadcastCategory {
    pub id: i64,
    pub name: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BroadcastProvince {
    pub code: i64,
    pub name: String,
}

/// 一条可播线路。`is_hls` 只是 URL 级初判（.m3u8）。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BroadcastLine {
    pub line_id: String,
    pub name: String,
    pub url: String,
    pub is_hls: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BroadcastStation {
    pub id: String,
    pub name: String,
    pub cover: Option<String>,
    pub region: String,
    pub tags: String,
    /// 由 subtitle 派生的当前节目（契约：排除空与「暂无节目单」，去「正在直播：」前缀）。
    pub current_program: Option<String>,
    /// cloud | browser | cctv
    pub source: String,
    pub lines: Vec<BroadcastLine>,
    pub bitrate: Option<i64>,
    pub votes: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BroadcastStatus {
    /// idle | buffering | playing | paused | error
    pub state: String,
    pub station_id: Option<String>,
    pub station_name: Option<String>,
    pub line_name: Option<String>,
    pub error: Option<String>,
}

// ---------- 工具 ----------

fn blank(s: &&str) -> bool {
    s.trim().is_empty()
}

/// URL 级 HLS 初判（大小写不敏感的 .m3u8 子串）。
fn is_hls_url(url: &str) -> bool {
    url.to_ascii_lowercase().contains(".m3u8")
}

fn now_millis() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0)
}

/// 云听签名原串：参数按键自然升序拼 `k=v&`，再接 `timestamp=<ts>&key=<KEY>`
/// （无参数时直接接，无前导 &）。契约 DedicatedRadioApi.kt:69-86。
fn yt_sign_base(params: &[(&str, String)], ts: &str) -> String {
    let mut sorted: Vec<&(&str, String)> = params.iter().collect();
    sorted.sort_by(|a, b| a.0.cmp(b.0));
    let mut base = sorted
        .iter()
        .map(|(k, v)| format!("{}={}", k, v))
        .collect::<Vec<_>>()
        .join("&");
    if !base.is_empty() {
        base.push('&');
    }
    base.push_str(&format!("timestamp={}&key={}", ts, YT_SIGN_KEY));
    base
}

fn md5_upper_hex(bytes: &[u8]) -> String {
    let digest = Md5::digest(bytes);
    digest.iter().map(|b| format!("{:02X}", b)).collect()
}

/// 专线流地址过期判定（LX-FM DedicatedSourceManager.kt:63-80 原文语义）：
/// `radio.cn` + `time=` + `key=` 子串命中才判；time 先按 16 进制解析签发秒，
/// 失败才按 10 进制；当前秒 - 签发秒 > 3600 或 < -600 才算过期；解析失败不算过期。
fn is_stream_url_expired(url: &str) -> bool {
    if url.trim().is_empty() {
        return true;
    }
    if url.contains("radio.cn") && url.contains("time=") && url.contains("key=") {
        let time_str = match url.split("time=").nth(1) {
            Some(rest) => rest.split('&').next().unwrap_or(""),
            None => return false,
        };
        // 契约：先按 16 进制解析签发秒，失败才按 10 进制（纯数字也优先 hex）
        let hex_first =
            i64::from_str_radix(time_str, 16).ok().or_else(|| time_str.parse::<i64>().ok());
        let token_sec = match hex_first {
            Some(v) => v,
            None => return false,
        };
        let current_sec = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs() as i64)
            .unwrap_or(0);
        let age = current_sec - token_sec;
        if !(-600..=3600).contains(&age) {
            return true;
        }
    }
    false
}

// ---------- 云听 wire 模型 ----------

#[derive(Debug, Deserialize)]
struct YtEnvelope<T> {
    #[serde(default)]
    code: i64,
    #[serde(default)]
    message: Option<String>,
    data: Option<T>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct YtCategory {
    #[serde(default)]
    id: String,
    #[serde(default)]
    category_name: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct YtProvince {
    #[serde(default)]
    province_code: i64,
    #[serde(default)]
    province_name: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct YtBroadcast {
    #[serde(default)]
    content_id: String,
    #[serde(default)]
    title: String,
    #[serde(default)]
    subtitle: Option<String>,
    #[serde(default)]
    image: Option<String>,
    #[serde(default)]
    play_url_low: Option<String>,
    #[serde(default)]
    mp3_play_url_low: Option<String>,
    #[serde(default)]
    mp3_play_url_high: Option<String>,
}

// ---------- 云听客户端 ----------

static YT_CLIENT: OnceLock<RwLock<(u64, reqwest::Client)>> = OnceLock::new();

fn yt_client() -> reqwest::Client {
    crate::net_config::shared_async_client(&YT_CLIENT, || {
        crate::net_config::configure(
            reqwest::Client::builder()
                .user_agent(YT_USER_AGENT)
                .connect_timeout(Duration::from_secs(6))
                .read_timeout(Duration::from_secs(8)),
        )
        .build()
        .unwrap_or_default()
    })
}

async fn yt_get<T: serde::de::DeserializeOwned + Default>(
    path: &str,
    params: &[(&str, String)],
) -> Result<T, String> {
    let ts = now_millis().to_string();
    let sign = md5_upper_hex(yt_sign_base(params, &ts).as_bytes());
    let resp = yt_client()
        .get(format!("{}{}", YT_BASE, path))
        .query(params)
        .header("sign", &sign)
        .header("timestamp", &ts)
        .header("equipmentId", YT_EQUIPMENT_ID)
        .header("platformCode", YT_PLATFORM_CODE)
        .send()
        .await
        .map_err(|e| format!("云听接口请求失败：{e}"))?;
    if !resp.status().is_success() {
        return Err(format!("云听接口返回 HTTP {}", resp.status().as_u16()));
    }
    let body: YtEnvelope<T> = resp
        .json()
        .await
        .map_err(|e| format!("云听接口解析失败：{e}"))?;
    if body.code == 0 {
        if let Some(data) = body.data {
            return Ok(data);
        }
        return Ok(T::default());
    }
    Err(body
        .message
        .filter(|m| !m.trim().is_empty())
        .unwrap_or_else(|| format!("云听接口返回错误码 {}", body.code)))
}

/// subtitle -> current_program（契约：排除 null/空白/「暂无节目单」，
/// 全量替换「正在直播：」「正在直播:」后 trim，不二次判空）。
fn derive_current_program(subtitle: &Option<String>) -> Option<String> {
    let raw = match subtitle {
        Some(s) if !s.trim().is_empty() && s.trim() != "暂无节目单" => s.clone(),
        _ => return None,
    };
    let cleaned = raw
        .replace("正在直播：", "")
        .replace("正在直播:", "")
        .trim()
        .to_string();
    Some(cleaned)
}

/// 专线线路组装（契约 DedicatedRadioApi.kt:205-247）：
/// 主线 = mp3PlayUrlHigh > mp3PlayUrlLow > playUrlLow；主线缺失整台跳过；
/// 高/低 MP3 已用其一且 playUrlLow 与主线不同时，追加「极速备用」。
/// 返回 None 表示整台跳过。
fn build_dedicated_lines(
    high: Option<String>,
    low: Option<String>,
    play_low: Option<String>,
) -> Option<Vec<BroadcastLine>> {
    let high = high.filter(|s| !blank(&s.as_str()));
    let low = low.filter(|s| !blank(&s.as_str()));
    let play_low = play_low.filter(|s| !blank(&s.as_str()));
    let main = high.clone().or_else(|| low.clone()).or_else(|| play_low.clone())?;
    let mut lines = vec![BroadcastLine {
        line_id: "line-dedicated-hq".into(),
        name: "高品质专线".into(),
        url: main.clone(),
        is_hls: is_hls_url(&main),
    }];
    if let Some(backup_url) = play_low.filter(|url| (high.is_some() || low.is_some()) && url != &main) {
        lines.push(BroadcastLine {
            line_id: "line-dedicated-backup".into(),
            name: "极速备用".into(),
            is_hls: is_hls_url(&backup_url),
            url: backup_url,
        });
    }
    Some(lines)
}

fn normalize_cover(url: &Option<String>) -> Option<String> {
    let u = url.as_deref()?.trim();
    if u.is_empty() {
        return None;
    }
    if let Some(rest) = u.strip_prefix("http://") {
        return Some(format!("https://{rest}"));
    }
    Some(u.to_string())
}

// 云听缓存（TTL 1 小时；电台列表以 categoryId+provinceCode 为键）
type YtListCache<Item> = OnceLock<Mutex<Option<(Instant, Vec<Item>)>>>;
type YtStationCache = HashMap<(i64, i64), (Instant, Vec<BroadcastStation>)>;

static YT_CATEGORIES: YtListCache<BroadcastCategory> = OnceLock::new();
static YT_PROVINCES: YtListCache<BroadcastProvince> = OnceLock::new();
static YT_STATIONS: OnceLock<Mutex<YtStationCache>> = OnceLock::new();

fn province_label(code: i64) -> String {
    if code == 0 {
        return "全国".into();
    }
    if let Some(cell) = YT_PROVINCES.get() {
        if let Ok(guard) = cell.lock() {
            if let Some((_, provinces)) = guard.as_ref() {
                if let Some(p) = provinces.iter().find(|p| p.code == code) {
                    return p.name.clone();
                }
            }
        }
    }
    format!("{}", code)
}

async fn fetch_categories_cached(force: bool) -> Result<Vec<BroadcastCategory>, String> {
    let cell = YT_CATEGORIES.get_or_init(|| Mutex::new(None));
    if !force {
        if let Ok(guard) = cell.lock() {
            if let Some((at, list)) = guard.as_ref() {
                if at.elapsed() < YT_CACHE_TTL {
                    return Ok(list.clone());
                }
            }
        }
    }
    let raw: Vec<YtCategory> = yt_get("/appCategory/list/all", &[]).await?;
    let list: Vec<BroadcastCategory> = raw
        .into_iter()
        .filter(|c| !c.id.is_empty())
        .map(|c| BroadcastCategory {
            id: c.id.parse::<i64>().unwrap_or(0),
            name: c.category_name.trim().to_string(),
        })
        .filter(|c| !c.name.is_empty())
        .collect();
    if let Ok(mut guard) = cell.lock() {
        *guard = Some((Instant::now(), list.clone()));
    }
    Ok(list)
}

async fn fetch_provinces_cached(force: bool) -> Result<Vec<BroadcastProvince>, String> {
    let cell = YT_PROVINCES.get_or_init(|| Mutex::new(None));
    if !force {
        if let Ok(guard) = cell.lock() {
            if let Some((at, list)) = guard.as_ref() {
                if at.elapsed() < YT_CACHE_TTL {
                    return Ok(list.clone());
                }
            }
        }
    }
    let raw: Vec<YtProvince> = yt_get("/appProvince/list/all", &[]).await?;
    let list: Vec<BroadcastProvince> = raw
        .into_iter()
        .filter(|p| !p.province_name.trim().is_empty())
        .map(|p| BroadcastProvince {
            code: p.province_code,
            name: p.province_name.trim().to_string(),
        })
        .collect();
    if let Ok(mut guard) = cell.lock() {
        *guard = Some((Instant::now(), list.clone()));
    }
    Ok(list)
}

async fn fetch_stations_cached(
    category_id: i64,
    province_code: i64,
    force: bool,
) -> Result<Vec<BroadcastStation>, String> {
    let cache = YT_STATIONS.get_or_init(|| Mutex::new(HashMap::new()));
    if !force {
        if let Ok(guard) = cache.lock() {
            if let Some((at, list)) = guard.get(&(category_id, province_code)) {
                if at.elapsed() < YT_CACHE_TTL {
                    // 复用前提：列表首台主线地址未过期（LX-FM 同款判定）
                    let fresh = list
                        .first()
                        .and_then(|s| s.lines.first())
                        .map(|l| !is_stream_url_expired(&l.url))
                        .unwrap_or(true);
                    if fresh {
                        return Ok(list.clone());
                    }
                }
            }
        }
    }
    let params = vec![
        ("categoryId", category_id.to_string()),
        ("provinceCode", province_code.to_string()),
    ];
    let raw: Vec<YtBroadcast> = yt_get("/appBroadcast/list", &params).await?;
    let region = province_label(province_code);
    let mut list = Vec::new();
    for b in raw {
        let name = b.title.trim().to_string();
        if name.is_empty() || b.content_id.trim().is_empty() {
            continue;
        }
        let lines = match build_dedicated_lines(
            b.mp3_play_url_high,
            b.mp3_play_url_low,
            b.play_url_low,
        ) {
            Some(l) => l,
            None => continue, // 主线无 URL 则跳过整台
        };
        list.push(BroadcastStation {
            id: format!("cloud_{}", b.content_id),
            name,
            cover: normalize_cover(&b.image),
            region: region.clone(),
            tags: "官方专线, 高品质广播".into(),
            current_program: derive_current_program(&b.subtitle),
            source: "cloud".into(),
            lines,
            bitrate: None,
            votes: 99_999,
        });
    }
    if let Ok(mut guard) = cache.lock() {
        guard.insert((category_id, province_code), (Instant::now(), list.clone()));
    }
    Ok(list)
}

// ---------- radio-browser 公网目录 ----------

static RB_CLIENT: OnceLock<RwLock<(u64, reqwest::Client)>> = OnceLock::new();
static RB_MIRROR_INDEX: AtomicUsize = AtomicUsize::new(0);

fn rb_client() -> reqwest::Client {
    crate::net_config::shared_async_client(&RB_CLIENT, || {
        crate::net_config::configure(
            reqwest::Client::builder()
                .user_agent(RB_USER_AGENT)
                .connect_timeout(RB_CONNECT_TIMEOUT)
                .read_timeout(RB_READ_TIMEOUT),
        )
        .build()
        .unwrap_or_default()
    })
}

/// 省份 → 拼音（LX-FM RadioBrowserApi.kt:63-116 的 34 条写死映射）。
fn province_pinyin(province: &str) -> Option<&'static str> {
    match province.trim() {
        "北京" => Some("Beijing"),
        "天津" => Some("Tianjin"),
        "河北" => Some("Hebei"),
        "山西" => Some("Shanxi"),
        "内蒙古" => Some("Inner Mongolia"),
        "辽宁" => Some("Liaoning"),
        "吉林" => Some("Jilin"),
        "黑龙江" => Some("Heilongjiang"),
        "上海" => Some("Shanghai"),
        "江苏" => Some("Jiangsu"),
        "浙江" => Some("Zhejiang"),
        "安徽" => Some("Anhui"),
        "福建" => Some("Fujian"),
        "江西" => Some("Jiangxi"),
        "山东" => Some("Shandong"),
        "河南" => Some("Henan"),
        "湖北" => Some("Hubei"),
        "湖南" => Some("Hunan"),
        "广东" => Some("Guangdong"),
        "广西" => Some("Guangxi"),
        "海南" => Some("Hainan"),
        "重庆" => Some("Chongqing"),
        "四川" => Some("Sichuan"),
        "贵州" => Some("Guizhou"),
        "云南" => Some("Yunnan"),
        "西藏" => Some("Tibet"),
        "陕西" => Some("Shaanxi"),
        "甘肃" => Some("Gansu"),
        "青海" => Some("Qinghai"),
        "宁夏" => Some("Ningxia"),
        "新疆" => Some("Xinjiang"),
        "香港" => Some("Hong Kong"),
        "澳门" => Some("Macao"),
        "台湾" => Some("Taiwan"),
        _ => None,
    }
}

/// 省名去尾后缀（契约原文先删通用后缀会把「广西壮族自治区」变成「广西壮族」，
/// 属源码缺陷；这里按最长专名后缀优先修正：长后缀先删，命中即停）。
fn province_search_term(province: &str) -> String {
    const SUFFIXES: [&str; 7] = [
        "维吾尔自治区", "特别行政区", "壮族自治区", "回族自治区", "自治区", "省", "市",
    ];
    let s = province.trim();
    for suffix in SUFFIXES {
        if s.ends_with(suffix) && s.len() > suffix.len() {
            return s[..s.len() - suffix.len()].to_string();
        }
    }
    s.to_string()
}

#[derive(Debug, Deserialize, Clone)]
struct RbStation {
    #[serde(default)]
    stationuuid: String,
    #[serde(default)]
    name: String,
    #[serde(default)]
    url: String,
    #[serde(default)]
    url_resolved: Option<String>,
    #[serde(default)]
    favicon: Option<String>,
    #[serde(default)]
    country: String,
    #[serde(default)]
    state: Option<String>,
    #[serde(default)]
    tags: String,
    #[serde(default)]
    codec: Option<String>,
    #[serde(default)]
    bitrate: Option<i64>,
    #[serde(default)]
    votes: i64,
}

/// 镜像轮换：4 次尝试，目标 `servers[(index + attempt) % 3]`；
/// 仅网络异常轮换索引，非 2xx 不轮换（契约 RadioBrowserApi.kt:278-309）。
async fn rb_get(path: &str, pairs: &[(&str, String)]) -> Result<Vec<RbStation>, String> {
    let client = rb_client();
    let mut last_err = String::from("未知错误");
    let start_index = RB_MIRROR_INDEX.load(Ordering::SeqCst);
    // 契约：尝试 0..=servers.size（4 次），目标 (index+attempt)%3；仅异常轮换
    for attempt in 0..RB_MIRRORS.len() + 1 {
        let base = RB_MIRRORS[(start_index + attempt) % RB_MIRRORS.len()];
        let resp = client
            .get(format!("{}{}", base, path))
            .query(pairs)
            .send()
            .await;
        match resp {
            Err(e) => {
                last_err = format!("{e}");
                RB_MIRROR_INDEX.fetch_add(1, Ordering::SeqCst);
                continue;
            }
            Ok(resp) => {
                if !resp.status().is_success() {
                    return Err(format!(
                        "公网电台目录请求失败：HTTP {}",
                        resp.status().as_u16()
                    ));
                }
                let stations: Vec<RbStation> = resp
                    .json()
                    .await
                    .map_err(|e| format!("公网电台目录解析失败：{e}"))?;
                return Ok(stations);
            }
        }
    }
    Err(format!("公网电台目录不可达：{last_err}"))
}

fn rb_common_pairs(limit: u32) -> Vec<(&'static str, String)> {
    vec![
        ("hidebroken", "true".into()),
        ("order", "votes".into()),
        ("reverse", "true".into()),
        ("limit", limit.to_string()),
    ]
}

fn rb_to_station(s: RbStation, fallback_region: &str) -> Option<BroadcastStation> {
    let name = s.name.trim().to_string();
    if name.is_empty() || s.stationuuid.trim().is_empty() {
        return None;
    }
    let resolved = s.url_resolved.clone().filter(|u| !blank(&u.as_str()));
    let direct = if s.url.trim().is_empty() {
        None
    } else {
        Some(s.url.trim().to_string())
    };
    let main = resolved.clone().or_else(|| direct.clone())?;
    let mut lines = vec![BroadcastLine {
        line_id: "line-browser-main".into(),
        name: "公网主线".into(),
        is_hls: is_hls_url(&main),
        url: main.clone(),
    }];
    if let Some(alt) = direct.filter(|u| u != &main) {
        lines.push(BroadcastLine {
            line_id: "line-browser-alt".into(),
            name: "备用地址".into(),
            is_hls: is_hls_url(&alt),
            url: alt,
        });
    }
    Some(BroadcastStation {
        id: format!("browser_{}", s.stationuuid),
        name,
        cover: normalize_cover(&s.favicon),
        region: s
            .state
            .filter(|st| !blank(&st.as_str()))
            .or_else(|| {
                if blank(&s.country.as_str()) {
                    None
                } else {
                    Some(s.country.clone())
                }
            })
            .unwrap_or_else(|| fallback_region.to_string()),
        tags: {
            let base = s.tags.trim().to_string();
            match s.codec.as_deref().map(str::trim).filter(|c| !c.is_empty()) {
                Some(codec) if base.is_empty() => format!("codec: {codec}"),
                Some(codec) => format!("{base}, codec: {codec}"),
                None => base,
            }
        },
        current_program: None,
        source: "browser".into(),
        lines,
        bitrate: s.bitrate,
        votes: s.votes,
    })
}

/// 中国电台（全部）：`countrycode=CN` + 公共参数，limit 缺省 200。
/// 按省份：并行 name=<中文> 与 state=<拼音映射>（无映射跳过 state），
/// name 在前、state 在后，按 stationuuid 去重，合并结果不二次 limit。
async fn fetch_public_stations(
    province: Option<String>,
    limit: u32,
) -> Result<Vec<BroadcastStation>, String> {
    let stations: Vec<BroadcastStation> = match province.as_deref() {
        None => {
            let mut pairs = vec![("countrycode", "CN".to_string())];
            pairs.extend(rb_common_pairs(limit));
            rb_to_station_list(rb_get("/json/stations/search", &pairs).await?, "中国")
        }
        Some(p) => {
            let term = province_search_term(p);
            let pinyin = province_pinyin(&term);
            let mut pairs_name = vec![("countrycode", "CN".to_string()), ("name", term.clone())];
            pairs_name.extend(rb_common_pairs(limit));
            let name_res = rb_get("/json/stations/search", &pairs_name).await;
            let state_res = match pinyin {
                Some(en) => {
                    let mut pairs_state = vec![("countrycode", "CN".to_string()), ("state", en.to_string())];
                    pairs_state.extend(rb_common_pairs(limit));
                    rb_get("/json/stations/search", &pairs_state).await
                }
                None => Err("无拼音映射".to_string()),
            };
            let mut merged: Vec<BroadcastStation> = Vec::new();
            let mut seen: Vec<String> = Vec::new();
            for res in [name_res, state_res] {
                match res {
                    Ok(list) => {
                        for st in rb_to_station_list(list, p) {
                            if !seen.contains(&st.id) {
                                seen.push(st.id.clone());
                                merged.push(st);
                            }
                        }
                    }
                    Err(_) => continue, // 失败按空列表（契约）
                }
            }
            if merged.is_empty() {
                return Err("公网电台目录请求失败：该省份没有结果".to_string());
            }
            // 契约：省份合并按 id 去重后不二次 limit
            merged
        }
    };
    Ok(stations)
}

fn rb_to_station_list(raw: Vec<RbStation>, fallback_region: &str) -> Vec<BroadcastStation> {
    raw.into_iter()
        .filter_map(|s| rb_to_station(s, fallback_region))
        .collect()
}

// ---------- 央视伴音预置（LX-FM PresetsData.kt 原文 14 条，全 HLS） ----------

fn cctv_presets() -> Vec<BroadcastStation> {
    const P: &[(&str, &str, u32, f64, i64)] = &[
        ("preset-cctv13-news", "CCTV-13 新闻伴音", 13, 105.5, 105_500),
        ("preset-cctv1-general", "CCTV-1 综合伴音", 1, 97.4, 86_000),
        ("preset-cctv4-inter", "CCTV-4 中文国际伴音", 4, 102.8, 79_000),
        ("preset-cctv2-econ", "CCTV-2 财经伴音", 2, 96.6, 96_600),
        ("preset-cctv3-arts", "CCTV-3 综艺伴音", 3, 92.5, 92_500),
        ("preset-cctv5-sports", "CCTV-5 体育伴音", 5, 95.5, 95_500),
        ("preset-cctv7-military", "CCTV-7 国防军事伴音", 7, 98.2, 98_200),
        ("preset-cctv8-drama", "CCTV-8 电视剧伴音", 8, 100.8, 100_800),
        ("preset-cctv9-doc", "CCTV-9 纪录片伴音", 9, 103.9, 103_900),
        ("preset-cctv10-science", "CCTV-10 科教伴音", 10, 104.5, 104_500),
        ("preset-cctv11-opera", "CCTV-11 戏曲伴音", 11, 101.9, 101_900),
        ("preset-cctv12-law", "CCTV-12 社会与法伴音", 12, 99.8, 99_800),
        ("preset-cctv14-children", "CCTV-14 少儿伴音", 14, 89.5, 89_500),
        ("preset-cctv17-rural", "CCTV-17 农业农村伴音", 17, 94.3, 94_300),
    ];
    const TAGS: &[&str] = &[
        "央视新闻, 实时伴音, 热点聚焦",
        "央视旗舰, 综合大台, 新闻联播",
        "国际视界, 今日亚洲, 中国文艺",
        "财经资讯, 市场前沿, 经济半小时",
        "国家级文艺, 综艺视听, 欢乐中国",
        "体育赛事, 实时直播, 冠军时刻",
        "国防军事, 铁血强军, 军旅之声",
        "经典剧场, 黄金剧作, 影视原声",
        "自然探索, 历史人文, 纪录中国",
        "科学探索, 人文地理, 百家讲坛",
        "国粹梨园, 京剧经典, 地方戏曲",
        "法律讲堂, 道德观察, 平安中国",
        "童年时光, 益智亲子, 动画乐园",
        "乡村振兴, 田园欢歌, 美丽中国",
    ];
    P.iter()
        .zip(TAGS.iter())
        .map(|((id, name, ch, _freq, votes), tags)| {
            let url = format!("https://piccpndali.v.myalicdn.com/audio/cctv{}_2.m3u8", ch);
            BroadcastStation {
                id: (*id).to_string(),
                name: (*name).to_string(),
                cover: None,
                region: "北京".into(),
                tags: (*tags).to_string(),
                current_program: None,
                source: "cctv".into(),
                lines: vec![BroadcastLine {
                    line_id: "line-cctv-audio".into(),
                    name: "央视伴音".into(),
                    url: url.clone(),
                    is_hls: true,
                }],
                bitrate: Some(128),
                votes: *votes,
            }
        })
        .collect()
}

// ---------- 独立直播音路 ----------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum LivePhase {
    Buffering,
    Playing,
    Paused,
    Error,
}

impl LivePhase {
    fn as_str(self) -> &'static str {
        match self {
            LivePhase::Buffering => "buffering",
            LivePhase::Playing => "playing",
            LivePhase::Paused => "paused",
            LivePhase::Error => "error",
        }
    }
}

struct LiveCore {
    stop: AtomicBool,
    written: AtomicU64,
    phase: Mutex<LivePhase>,
    error: Mutex<Option<String>>,
    station_id: Mutex<String>,
    station_name: Mutex<String>,
    line_name: Mutex<String>,
}

impl LiveCore {
    fn new(station_id: String, station_name: String, line_name: String) -> Self {
        Self {
            stop: AtomicBool::new(false),
            written: AtomicU64::new(0),
            phase: Mutex::new(LivePhase::Buffering),
            error: Mutex::new(None),
            station_id: Mutex::new(station_id),
            station_name: Mutex::new(station_name),
            line_name: Mutex::new(line_name),
        }
    }

    fn written(&self) -> u64 {
        self.written.load(Ordering::SeqCst)
    }

    fn set_phase(&self, phase: LivePhase) {
        if let Ok(mut g) = self.phase.lock() {
            *g = phase;
        }
    }

    fn phase(&self) -> LivePhase {
        self.phase.lock().map(|g| *g).unwrap_or(LivePhase::Error)
    }

    fn set_error(&self, message: String) {
        if let Ok(mut g) = self.error.lock() {
            if g.is_none() {
                *g = Some(message);
            }
        }
    }

    fn error(&self) -> Option<String> {
        self.error.lock().ok().and_then(|g| g.clone())
    }

    fn snapshot(&self) -> BroadcastStatus {
        let phase = self.phase();
        BroadcastStatus {
            state: if self.stop.load(Ordering::SeqCst) {
                "idle".into()
            } else {
                phase.as_str().into()
            },
            station_id: Some(self.station_id.lock().map(|g| g.clone()).unwrap_or_default()),
            station_name: Some(self.station_name.lock().map(|g| g.clone()).unwrap_or_default()),
            line_name: Some(self.line_name.lock().map(|g| g.clone()).unwrap_or_default()),
            error: self.error(),
        }
    }
}

enum LiveCommand {
    Pause,
    Resume,
    SetVolume(f32),
    Stop,
}

struct LiveHandle {
    cmd_tx: std::sync::mpsc::Sender<LiveCommand>,
    core: Arc<LiveCore>,
    app: AppHandle,
    download: tauri::async_runtime::JoinHandle<()>,
    decode_thread: Option<std::thread::JoinHandle<()>>,
}

static LIVE: OnceLock<Mutex<Option<LiveHandle>>> = OnceLock::new();
static PLAYBACK_HANDOVER: Mutex<()> = Mutex::new(());
static LIVE_REQUEST: AtomicU64 = AtomicU64::new(0);

pub enum BroadcastPlayback {
    Play {
        request: u64,
        station_id: String,
        station_name: String,
        line_name: String,
        url: String,
        volume: f32,
    },
    Resume { request: u64 },
}

impl BroadcastPlayback {
    pub(crate) fn is_current(&self) -> bool {
        let request = match self {
            Self::Play { request, .. } | Self::Resume { request } => *request,
        };
        request == LIVE_REQUEST.load(Ordering::SeqCst)
    }
}

pub(crate) fn lock_playback_handover() -> std::sync::MutexGuard<'static, ()> {
    PLAYBACK_HANDOVER.lock().unwrap_or_else(|error| error.into_inner())
}

pub(crate) fn stop_for_music() {
    LIVE_REQUEST.fetch_add(1, Ordering::SeqCst);
    stop_live(None);
}

/// 直播流下载用的异步 client（reqwest blocking 无 read_timeout，无限流会卡死线程）。
static LIVE_DL_CLIENT: OnceLock<RwLock<(u64, reqwest::Client)>> = OnceLock::new();

fn live_cell() -> &'static Mutex<Option<LiveHandle>> {
    LIVE.get_or_init(|| Mutex::new(None))
}

fn emit_status(app: &AppHandle, core: &Arc<LiveCore>) {
    if let Ok(handle) = live_cell().lock() {
        if handle.as_ref().is_some_and(|live| Arc::ptr_eq(&live.core, core)) {
            let _ = app.emit("broadcast://status", core.snapshot());
        }
    }
}

/// 直播流下载任务：异步 client + `chunk()` 循环（read_timeout 约束单次读等待，
/// 无限直播流不会卡死线程也不会误杀长播），响应体持续追加 spool 文件；
/// 任务由 core.stop 标志 / 流结束 / 读超时自然退出。
fn spawn_download(core: Arc<LiveCore>, url: String, mut file: tempfile::NamedTempFile, app: AppHandle) -> tauri::async_runtime::JoinHandle<()> {
    tauri::async_runtime::spawn(async move {
        let client = crate::net_config::shared_async_client(&LIVE_DL_CLIENT, || {
            crate::net_config::configure(
                reqwest::Client::builder()
                    .user_agent("Mozilla/5.0")
                    .connect_timeout(Duration::from_secs(8))
                    .read_timeout(Duration::from_secs(20)),
            )
            .build()
            .unwrap_or_default()
        });
        let mut append = |bytes: &[u8]| -> Result<(), String> {
            if core.stop.load(Ordering::SeqCst) || core.error().is_some() {
                return Err("直播流已停止".into());
            }
            file.write_all(bytes).map_err(|err| format!("直播流缓冲写入失败：{err}"))?;
            core.written.fetch_add(bytes.len() as u64, Ordering::SeqCst);
            Ok(())
        };
        let result = async {
            let network_error = |err: reqwest::Error| format!("直播流读取失败：{}", err.without_url());
            let mut response = client.get(&url).send().await.and_then(reqwest::Response::error_for_status).map_err(network_error)?;
            let mut prefix = Vec::new();
            while prefix.len() < 7 {
                let chunk = response.chunk().await.map_err(network_error)?.ok_or("直播流已结束")?;
                prefix.extend_from_slice(&chunk);
            }
            if is_hls_url(&url) || is_hls_url(response.url().as_str()) || prefix.starts_with(b"#EXTM3U")
                || response.headers().get(reqwest::header::CONTENT_TYPE).and_then(|v| v.to_str().ok())
                    .is_some_and(|ct| ct.to_ascii_lowercase().contains("mpegurl")) {
                return hls::stream(&client, response, prefix, append).await;
            }
            append(&prefix)?;
            while let Some(chunk) = response.chunk().await.map_err(network_error)? { append(&chunk)?; }
            Err("直播流已结束".into())
        }.await;
        if let Err(err) = result {
            core.set_error(err);
            core.set_phase(LivePhase::Error);
            emit_status(&app, &core);
        }
    })
}

/// 阻塞尾巴 Read+Seek：读到达 spool 写入尾巴时等新数据（直播流永不 EOF），
/// 停止标志让解码自然结束；下载报错或长时间无新数据则以 IO 错误中断解码。
struct TailReader {
    file: std::fs::File,
    core: Arc<LiveCore>,
    last_data: Instant,
}

struct BroadcastPcmTapSource<S> {
    inner: S,
    fx: Arc<AudioFx>,
    channels: usize,
    frame_channel: usize,
    frame_sum: f32,
    taps: [Option<Arc<PcmTap>>; MAX_PCM_TAPS],
}

impl<S: Source> BroadcastPcmTapSource<S> {
    fn new(inner: S, fx: Arc<AudioFx>) -> Self {
        Self {
            channels: usize::from(inner.channels().get()).max(1),
            inner,
            fx,
            frame_channel: 0,
            frame_sum: 0.0,
            taps: std::array::from_fn(|_| None),
        }
    }
}

impl<S: Source> Iterator for BroadcastPcmTapSource<S> {
    type Item = rodio::Sample;

    fn next(&mut self) -> Option<Self::Item> {
        let sample = self.inner.next()?;
        if self.frame_channel == 0 {
            self.taps = if self.fx.pcm_tap_enabled() {
                self.fx.pcm_taps().unwrap_or_else(|| self.taps.clone())
            } else {
                std::array::from_fn(|_| None)
            };
            self.channels = usize::from(self.inner.channels().get()).max(1);
            for tap in self.taps.iter().flatten() {
                tap.set_rate(self.inner.sample_rate().get());
            }
            self.frame_sum = 0.0;
        }
        self.frame_sum += sample;
        self.frame_channel += 1;
        if self.frame_channel >= self.channels {
            for tap in self.taps.iter().flatten() {
                tap.push(self.frame_sum / self.channels as f32);
            }
            self.frame_channel = 0;
        }
        Some(sample)
    }
}

impl<S: Source> Source for BroadcastPcmTapSource<S> {
    fn current_span_len(&self) -> Option<usize> {
        self.inner.current_span_len()
    }

    fn channels(&self) -> ChannelCount {
        self.inner.channels()
    }

    fn sample_rate(&self) -> SampleRate {
        self.inner.sample_rate()
    }

    fn total_duration(&self) -> Option<Duration> {
        self.inner.total_duration()
    }
}

impl Read for TailReader {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        if buf.is_empty() {
            return Ok(0);
        }
        loop {
            if self.core.stop.load(Ordering::SeqCst) {
                return Ok(0);
            }
            match self.file.read(buf) {
                Ok(n) if n > 0 => {
                    self.last_data = Instant::now();
                    return Ok(n);
                }
                _ => {}
            }
            if let Some(err) = self.core.error() {
                return Err(std::io::Error::other(err));
            }
            if self.last_data.elapsed() > LIVE_STALL_TIMEOUT {
                return Err(std::io::Error::other("直播流超时无新数据".to_string()));
            }
            std::thread::sleep(Duration::from_millis(40));
        }
    }
}

impl std::io::Seek for TailReader {
    fn seek(&mut self, pos: std::io::SeekFrom) -> std::io::Result<u64> {
        self.file.seek(pos)
    }
}

/// 解码线程：OutputStream/Sink 全部留在线程内（OutputStream 非 Send），
/// 控制命令经 channel 下发；解码结束（下载断流/超时）后进入 error 并上报。
fn spawn_decode(
    core: Arc<LiveCore>,
    fx: Arc<AudioFx>,
    file: std::fs::File,
    cmd_rx: std::sync::mpsc::Receiver<LiveCommand>,
    volume: f32,
    app: AppHandle,
) -> std::thread::JoinHandle<()> {
    std::thread::spawn(move || {
        let deadline = Instant::now() + LIVE_FIRST_BYTES_TIMEOUT;
        while core.written() < LIVE_MIN_PROBE_BYTES {
            if core.stop.load(Ordering::SeqCst) || core.error().is_some() { return; }
            if Instant::now() >= deadline {
                core.set_error("直播流连接超时：未收到足够的音频数据".into());
                core.set_phase(LivePhase::Error);
                emit_status(&app, &core);
                return;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        // rodio 0.22：经典 OutputStream/Sink 已移除，走 DeviceSinkBuilder →
        // MixerDeviceSink + Player（引擎同款接线；output 经 DeviceSource 适配
        // 设备声道/采样率，暂停期 Player 输出静音）。stream/Player 均 !Send，只在线程内。
        let stream = match rodio::DeviceSinkBuilder::from_default_device()
            .map_err(|e| format!("默认音频设备打开失败：{e}"))
            .and_then(|b| b.open_stream().map_err(|e| e.to_string()))
        {
            Ok(s) => s,
            Err(e) => {
                core.set_error(format!("音频输出初始化失败：{e}"));
                core.set_phase(LivePhase::Error);
                emit_status(&app, &core);
                return;
            }
        };
        let (sink, output) = rodio::Player::new();
        stream.mixer().add(crate::audio::device_source::DeviceSource::new(
            output,
            stream.config().channel_count(),
            stream.config().sample_rate(),
        ));
        sink.set_volume(volume.clamp(0.0, 1.0));
        let reader = TailReader { file, core: core.clone(), last_data: Instant::now() };
        let decoder = match rodio::Decoder::new(reader) {
            Ok(d) => d,
            Err(e) => {
                core.set_error(format!(
                    "直播流解码失败：{e}"
                ));
                core.set_phase(LivePhase::Error);
                emit_status(&app, &core);
                return;
            }
        };
        sink.append(BroadcastPcmTapSource::new(decoder, Arc::clone(&fx)));
        core.set_phase(LivePhase::Playing);
        emit_status(&app, &core);
        // 刚 append 时空转是常态（探测/首帧未出），给 2 秒宽限再判 empty
        let started = Instant::now();
        loop {
            while let Ok(cmd) = cmd_rx.try_recv() {
                match cmd {
                    LiveCommand::Pause => {
                        sink.pause();
                        fx.reset_pcm_taps();
                        core.set_phase(LivePhase::Paused);
                        emit_status(&app, &core);
                    }
                    LiveCommand::Resume => {
                        fx.reset_pcm_taps();
                        sink.play();
                        core.set_phase(LivePhase::Playing);
                        emit_status(&app, &core);
                    }
                    LiveCommand::SetVolume(v) => sink.set_volume(v.clamp(0.0, 1.0)),
                    LiveCommand::Stop => return,
                }
            }
            if core.stop.load(Ordering::SeqCst) {
                return;
            }
            if sink.empty() && started.elapsed() > Duration::from_secs(2) {
                // 解码自然结束：要么下载侧已报错，要么流中断/超时
                let message = core
                    .error()
                    .unwrap_or_else(|| "直播流已中断".to_string());
                core.set_error(message);
                core.set_phase(LivePhase::Error);
                emit_status(&app, &core);
                return;
            }
            std::thread::sleep(Duration::from_millis(400));
        }
    })
}

pub(crate) fn stop_live(app: Option<&AppHandle>) {
    let handle = {
        let mut guard = match live_cell().lock() {
            Ok(g) => g,
            Err(_) => return,
        };
        guard.take()
    };
    if let Some(mut h) = handle {
        h.core.stop.store(true, Ordering::SeqCst);
        h.download.abort();
        let _ = h.cmd_tx.send(LiveCommand::Stop);
        if let Some(t) = h.decode_thread.take() {
            let _ = t.join();
        }
        let status = BroadcastStatus {
            state: "idle".into(),
            station_id: None,
            station_name: None,
            line_name: None,
            error: None,
        };
        let _ = app.unwrap_or(&h.app).emit("broadcast://status", status);
    }
}

pub(crate) fn current_status() -> BroadcastStatus {
    let guard = live_cell().lock().ok();
    match guard.and_then(|g| g.as_ref().map(|h| h.core.clone())) {
        Some(core) => core.snapshot(),
        None => BroadcastStatus {
            state: "idle".into(),
            station_id: None,
            station_name: None,
            line_name: None,
            error: None,
        },
    }
}

// ---------- 命令 ----------

#[tauri::command(rename = "broadcast_categories")]
pub async fn cmd_broadcast_categories() -> Result<Vec<BroadcastCategory>, String> {
    fetch_categories_cached(false).await
}

#[tauri::command(rename = "broadcast_provinces")]
pub async fn cmd_broadcast_provinces() -> Result<Vec<BroadcastProvince>, String> {
    fetch_provinces_cached(false).await
}

#[tauri::command(rename = "broadcast_stations")]
pub async fn cmd_broadcast_stations(
    category_id: i64,
    province_code: i64,
    force_refresh: Option<bool>,
) -> Result<Vec<BroadcastStation>, String> {
    // 先取省份（为 region 标签服务），失败不阻塞电台列表
    let _ = fetch_provinces_cached(false).await;
    fetch_stations_cached(
        category_id,
        province_code,
        force_refresh.unwrap_or(false),
    )
    .await
}

#[tauri::command(rename = "broadcast_public_stations")]
pub async fn cmd_broadcast_public_stations(
    province: Option<String>,
    limit: Option<u32>,
) -> Result<Vec<BroadcastStation>, String> {
    fetch_public_stations(province, limit.unwrap_or(200)).await
}

#[tauri::command(rename = "broadcast_cctv_presets")]
pub fn cmd_broadcast_cctv_presets() -> Vec<BroadcastStation> {
    cctv_presets()
}

#[tauri::command(rename = "broadcast_play")]
pub async fn cmd_broadcast_play(
    state: tauri::State<'_, crate::AppState>,
    station_id: String,
    station_name: String,
    line_name: String,
    url: String,
    volume: Option<f32>,
) -> Result<BroadcastStatus, String> {
    let url = url.trim().to_string();
    if !(url.starts_with("http://") || url.starts_with("https://")) {
        return Err("直播流地址必须是 http(s) 链接".into());
    }
    let request = LIVE_REQUEST.fetch_add(1, Ordering::SeqCst).wrapping_add(1);
    state.engine.broadcast_playback(BroadcastPlayback::Play {
        request, station_id, station_name, line_name, url, volume: volume.unwrap_or(1.0),
    }).await
}

pub(crate) fn apply_playback(
    request: BroadcastPlayback,
    app: &AppHandle,
    fx: &Arc<AudioFx>,
) -> Result<BroadcastStatus, String> {
    if !request.is_current() { return Err("broadcast_playback_cancelled".into()); }
    let BroadcastPlayback::Play { station_id, station_name, line_name, url, volume, .. } = request else {
        let guard = live_cell().lock().map_err(|_| "广播播放器不可用")?;
        let handle = guard.as_ref().ok_or("当前没有正在播放的广播")?;
        handle.cmd_tx.send(LiveCommand::Resume).map_err(|_| "广播播放已结束，请重新连接")?;
        return Ok(handle.core.snapshot());
    };
    stop_live(Some(app));
    fx.reset_pcm_taps();
    let core = Arc::new(LiveCore::new(station_id, station_name, line_name));
    let spool = tempfile::Builder::new().prefix("qtmusic-broadcast-").tempfile()
        .map_err(|err| format!("直播流缓冲创建失败：{err}"))?;
    let reader = spool.reopen().map_err(|err| format!("直播流缓冲读取失败：{err}"))?;
    let mut guard = live_cell().lock().map_err(|_| "广播播放器不可用")?;
    let (cmd_tx, cmd_rx) = std::sync::mpsc::channel::<LiveCommand>();
    let download = spawn_download(core.clone(), url, spool, app.clone());
    let decode_thread = spawn_decode(
        core.clone(),
        Arc::clone(fx),
        reader,
        cmd_rx,
        volume,
        app.clone(),
    );
    let handle = LiveHandle {
        cmd_tx,
        core: core.clone(),
        app: app.clone(),
        download,
        decode_thread: Some(decode_thread),
    };
    *guard = Some(handle);
    let status = core.snapshot();
    let _ = app.emit("broadcast://status", status.clone());
    Ok(status)
}

#[tauri::command(rename = "broadcast_pause")]
pub fn cmd_broadcast_pause(_app: AppHandle) -> Result<BroadcastStatus, String> {
    let guard = live_cell().lock().ok();
    let handle = guard.as_ref().and_then(|g| g.as_ref());
    match handle {
        Some(h) => {
            let _ = h.cmd_tx.send(LiveCommand::Pause);
            let status = h.core.snapshot();
            Ok(status)
        }
        None => Err("当前没有正在播放的广播".into()),
    }
}

#[tauri::command(rename = "broadcast_resume")]
pub async fn cmd_broadcast_resume(state: tauri::State<'_, crate::AppState>) -> Result<BroadcastStatus, String> {
    let request = LIVE_REQUEST.fetch_add(1, Ordering::SeqCst).wrapping_add(1);
    state.engine.broadcast_playback(BroadcastPlayback::Resume { request }).await
}

#[tauri::command(rename = "broadcast_stop")]
pub fn cmd_broadcast_stop(app: AppHandle, state: tauri::State<'_, crate::AppState>) -> Result<BroadcastStatus, String> {
    LIVE_REQUEST.fetch_add(1, Ordering::SeqCst);
    let _handover = lock_playback_handover();
    stop_live(Some(&app));
    state.engine.fx().reset_pcm_taps();
    Ok(current_status())
}

#[tauri::command(rename = "broadcast_status")]
pub fn cmd_broadcast_status(_app: AppHandle) -> BroadcastStatus {
    current_status()
}

#[tauri::command(rename = "broadcast_set_volume")]
pub fn cmd_broadcast_set_volume(volume: f32) -> Result<bool, String> {
    let guard = live_cell().lock().ok();
    let handle = guard.as_ref().and_then(|g| g.as_ref());
    match handle {
        Some(h) => {
            let _ = h.cmd_tx.send(LiveCommand::SetVolume(volume.clamp(0.0, 1.0)));
            Ok(true)
        }
        None => Ok(false),
    }
}

/// 强制刷新某台的最新线路（流地址过期/播放失败时的韧性路径）。
/// force 重新拉云听列表并在其中查找该台；找不到返回明确错误。
#[tauri::command(rename = "broadcast_refresh_lines")]
pub async fn cmd_broadcast_refresh_lines(
    station_id: String,
    category_id: i64,
    province_code: i64,
) -> Result<Vec<BroadcastLine>, String> {
    let list = fetch_stations_cached(category_id, province_code, true).await?;
    let target = list
        .iter()
        .find(|s| s.id == station_id)
        .ok_or_else(|| format!("刷新失败：云听列表中找不到该电台（{station_id}）"))?;
    Ok(target.lines.clone())
}

// ---------- 单测 ----------

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn broadcast_feeds_playback_capture_without_a_subtitle_session() {
        let fx = Arc::new(AudioFx::new());
        let source = rodio::buffer::SamplesBuffer::new(
            ChannelCount::new(2).unwrap(),
            SampleRate::new(48_000).unwrap(),
            vec![0.25, 0.75, -0.25, -0.75],
        );
        let mut source = BroadcastPcmTapSource::new(source, Arc::clone(&fx));
        assert_eq!(source.by_ref().take(2).collect::<Vec<_>>(), vec![0.25, 0.75]);
        let capture = fx.subscribe_pcm_tap().unwrap();
        assert_eq!(source.collect::<Vec<_>>(), vec![-0.25, -0.75]);
        let mut recorded = Vec::new();
        assert_eq!(capture.drain_into(&mut recorded), Some((48_000, 0)));
        assert_eq!(recorded, vec![-0.5]);
        fx.unsubscribe_pcm_tap(&capture);
    }

    #[test]
    fn broadcast_subscribers_receive_independent_audio_and_cancel_independently() {
        let fx = Arc::new(AudioFx::new());
        let captions = fx.subscribe_pcm_tap().unwrap();
        let recognition = fx.subscribe_pcm_tap().unwrap();
        let source = rodio::buffer::SamplesBuffer::new(
            ChannelCount::new(2).unwrap(),
            SampleRate::new(16_000).unwrap(),
            vec![0.25, 0.75, -0.25, -0.75, 0.5, 0.5],
        );
        let mut source = BroadcastPcmTapSource::new(source, Arc::clone(&fx));
        assert_eq!(source.by_ref().take(2).collect::<Vec<_>>(), vec![0.25, 0.75]);
        let mut recognized = Vec::new();
        assert_eq!(recognition.drain_into(&mut recognized), Some((16_000, 0)));
        assert_eq!(recognized, vec![0.5]);
        let mut captioned = Vec::new();
        assert_eq!(captions.drain_into(&mut captioned), Some((16_000, 0)));
        assert_eq!(captioned, vec![0.5]);
        fx.unsubscribe_pcm_tap(&recognition);
        assert!(recognition.is_closed());
        assert_eq!(source.collect::<Vec<_>>(), vec![-0.25, -0.75, 0.5, 0.5]);
        captioned.clear();
        assert_eq!(captions.drain_into(&mut captioned), Some((16_000, 0)));
        assert_eq!(captioned, vec![-0.5, 0.5]);
        fx.unsubscribe_pcm_tap(&captions);
    }

    #[test]
    fn sign_base_orders_params_and_appends_key() {
        let params = vec![
            ("provinceCode", "0".to_string()),
            ("categoryId", "4".to_string()),
        ];
        assert_eq!(
            yt_sign_base(&params, "123", ),
            "categoryId=4&provinceCode=0&timestamp=123&key=f0fc4c668392f9f9a447e48584c214ee"
        );
        assert_eq!(
            yt_sign_base(&[], "5", ),
            "timestamp=5&key=f0fc4c668392f9f9a447e48584c214ee"
        );
    }

    #[test]
    fn sign_uses_uppercase_md5() {
        // 空参数、ts=1、key=K 的确定性结果（手工可复算）
        let base = yt_sign_base(&[], "1");
        let digest = md5_upper_hex(base.as_bytes());
        assert_eq!(digest.len(), 32);
        assert!(digest.chars().all(|c| c.is_ascii_hexdigit() && !c.is_ascii_lowercase()));
    }

    #[test]
    fn dedicated_lines_priority() {
        let lines = build_dedicated_lines(
            Some("http://a/high.mp3".into()),
            Some("http://a/low.mp3".into()),
            Some("http://b/play.mp3".into()),
        )
        .unwrap();
        assert_eq!(lines.len(), 2);
        assert_eq!(lines[0].url, "http://a/high.mp3");
        assert_eq!(lines[1].url, "http://b/play.mp3");

        let lines = build_dedicated_lines(None, Some("http://a/low.mp3".into()), None).unwrap();
        assert_eq!(lines.len(), 1);
        assert_eq!(lines[0].url, "http://a/low.mp3");
        assert!(build_dedicated_lines(None, None, None).is_none());
    }

    #[test]
    fn hls_sniffing() {
        assert!(is_hls_url("https://x/y/index.m3u8?type=1"));
        assert!(is_hls_url("https://x/Y.M3U8"));
        assert!(!is_hls_url("http://x/stream_23339.mp3?type=1"));
        assert!(!is_hls_url("https://x/live.aac"));
    }

    #[test]
    fn province_suffix_strip() {
        assert_eq!(province_search_term("广西壮族自治区"), "广西");
        assert_eq!(province_search_term("新疆维吾尔自治区"), "新疆");
        assert_eq!(province_search_term("宁夏回族自治区"), "宁夏");
        assert_eq!(province_search_term("内蒙古自治区"), "内蒙古");
        assert_eq!(province_search_term("香港特别行政区"), "香港");
        assert_eq!(province_search_term("广东省"), "广东");
        assert_eq!(province_search_term("北京市"), "北京");
        assert_eq!(province_search_term("黑龙江"), "黑龙江");
    }

    #[test]
    fn expired_detection() {
        assert!(is_stream_url_expired(""));
        // time=1（hex 1 = 1970 年）早已过期
        assert!(is_stream_url_expired("http://radio.cn/x?time=1&key=k"));
        // 当前时间的 16 进制秒：新鲜
        let now_hex = format!("{:x}", SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_secs());
        assert!(!is_stream_url_expired(&format!("http://radio.cn/x?time={}&key=k", now_hex)));
        // 未来 700 秒：< -600 过期
        let future = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_secs() + 700;
        assert!(is_stream_url_expired(&format!("http://radio.cn/x?time={}&key=k", future)));
        // 无 time= 不判过期
        assert!(!is_stream_url_expired("http://radio.cn/x?key=k"));
        assert!(!is_stream_url_expired("http://other.cn/x?time=1&key=k"));
    }

    #[test]
    fn current_program_derivation() {
        assert_eq!(derive_current_program(&None), None);
        assert_eq!(derive_current_program(&Some("  ".into())), None);
        assert_eq!(derive_current_program(&Some("暂无节目单".into())), None);
        assert_eq!(
            derive_current_program(&Some("正在直播：新闻".into())),
            Some("新闻".to_string())
        );
        assert_eq!(
            derive_current_program(&Some("正在直播:夜航".into())),
            Some("夜航".to_string())
        );
    }

    #[test]
    fn cctv_presets_all_hls() {
        let presets = cctv_presets();
        assert_eq!(presets.len(), 14);
        assert!(presets.iter().all(|s| s.source == "cctv" && s.lines.len() == 1 && s.lines[0].is_hls));
        assert_eq!(presets[0].id, "preset-cctv13-news");
        assert_eq!(presets[0].lines[0].url, "https://piccpndali.v.myalicdn.com/audio/cctv13_2.m3u8");
    }
}
