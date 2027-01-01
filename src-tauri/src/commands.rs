//! Tauri 命令函数，与 lib.rs 分离以规避宏展开冲突。

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::Arc;

use crate::audio::engine::AudioCmd;
use crate::audio::fx::{EqParams, FadeParams, FxState};
use crate::audio::play_intent::QueueCommitReply;
use crate::audio::state::PlayMode;
use crate::credential_store::SessionStatus;
use crate::download::{self, DownloadJob, DownloadManager};
use crate::provider::types::{Quality, QueueAppendReply, Track};
use crate::provider::url_cache::PlayUrlCache;
use crate::provider::ProviderError;
use crate::{quality_str, resolve_play_url_script};
use tauri::{Emitter, State};

use crate::db::store::{DownloadTask, HistoryItem, PlaylistSummary};
use crate::AppState;

// 平台插件的统一 HTTP 桥。官方脚本和声明式模板均经原生端准入，
// 调用方只接收状态码、响应头和解析后的正文。

/// 插件的请求选项（前端以 camelCase 传入；引擎页注入的 request）
#[derive(Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceRequestOptions {
    pub method: Option<String>,
    pub headers: Option<std::collections::HashMap<String, String>>,
    pub body: Option<String>,
    pub timeout_ms: Option<u64>,
    /// v14（QQ 扫码 authorize 取 code）："manual" = 不跟随重定向，302 的
    /// Location 原样回传 headers.location（reqwest 默认自动跟随，中间跳转的
    /// Location/中间响应 Set-Cookie 全丢）。缺省 follow 保持原行为。
    pub redirect: Option<String>,
    /// v14（QQ 扫码 ptqrshow 出 PNG）："base64" = 原始字节 base64 串回传
    /// （默认文本通道会经 UTF-8 lossy 损坏二进制）。
    pub response_encoding: Option<String>,
}

/// 插件的响应（契约见 src/source-scripts/qt-contract/contract.ts）
#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceResponse {
    pub status_code: u16,
    pub headers: std::collections::HashMap<String, String>,
    /// JSON 响应为已解析值；非 JSON 为字符串
    pub body: serde_json::Value,
}

/// builtin_request 允许的请求方法（脚本只会用到这些；CONNECT/TRACE 之类没有正当用途）
const ALLOWED_REQUEST_METHODS: [&str; 7] =
    ["GET", "POST", "PUT", "DELETE", "HEAD", "OPTIONS", "PATCH"];

/// 同时约束已知长度和分块传输的响应。
const MAX_RESPONSE_BYTES: usize = 64 * 1024 * 1024;

const SOURCE_CERTIFICATE_ERROR: &str = "音源 TLS 证书验证失败";
const SOURCE_DNS_ERROR: &str = "音源 DNS 域名解析失败";

pub(crate) fn source_request_error(error: reqwest::Error) -> String {
    // 音源 URL 的查询参数可能含登录凭据，错误消息只保留故障类别。
    if error.is_timeout() {
        "音源请求超时，请稍后重试".into()
    } else if error.is_connect() {
        // reqwest 把证书、解析与 TCP 握手失败都归入 connect。只检查底层错误，
        // 不把带查询参数的请求或服务端返回的错误文本直接写进日志。
        let mut cause = std::error::Error::source(&error);
        while let Some(err) = cause {
            let message = format!("{err}").to_ascii_lowercase();
            if message.contains("certificate") || message.contains("unknownissuer") {
                return SOURCE_CERTIFICATE_ERROR.into();
            }
            if message.contains("dns error") || message.contains("failed to lookup address") {
                return SOURCE_DNS_ERROR.into();
            }
            cause = err.source();
        }
        "音源连接失败，请检查网络或代理设置".into()
    } else if error.is_redirect() {
        "音源重定向地址或跳转次数超出限制".into()
    } else {
        crate::astral::sanitize_err(error.without_url())
    }
}

pub(crate) async fn read_source_body(mut response: reqwest::Response, limit: usize) -> Result<Vec<u8>, String> {
    if let Some(len) = response.content_length()
        && len > limit as u64
    {
        return Err(format!("响应过大（{len} 字节），已拒绝"));
    }
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(source_request_error)? {
        if chunk.len() > limit - body.len() {
            return Err(format!("响应过大（超过 {limit} 字节），已拒绝"));
        }
        body.extend_from_slice(&chunk);
    }
    Ok(body)
}

/// 部分 CDN 忽略 Range，直接回 200 和整首音频。预检只消费请求的头部，
/// 保留响应原始 Content-Length 用于音质判定，播放时仍走正常的音频流。
async fn read_probe_head(mut response: reqwest::Response) -> Result<Vec<u8>, String> {
    const HEAD: usize = 64;
    let mut head = Vec::with_capacity(HEAD);
    while head.len() < HEAD {
        let Some(chunk) = response.chunk().await.map_err(source_request_error)? else { break };
        head.extend_from_slice(&chunk[..chunk.len().min(HEAD - head.len())]);
    }
    Ok(head)
}

/// 内置 HTTP 客户端：桌面浏览器 UA 兜底（各平台特殊头由脚本按需覆盖）。
///
/// 第二波（代理）：走 net_config 的代际缓存 —— 用户改代理后 generation 失配，
/// 下一次请求在锁外重建客户端（对**下一次音源请求**生效，不打断当前播放）。
/// 返回值改为按值 clone（reqwest::Client 是 Arc 句柄，调用点无感）。
static SOURCE_BUILTIN_CLIENT_CACHE: std::sync::OnceLock<std::sync::RwLock<(u64, reqwest::Client)>> =
    std::sync::OnceLock::new();

fn source_redirect_policy() -> reqwest::redirect::Policy {
    reqwest::redirect::Policy::custom(|attempt| {
        if crate::net_guard::ensure_public_http_url(attempt.url().as_str()).is_err() {
            return attempt.error("音源重定向目标不符合公网地址要求");
        }
        reqwest::redirect::Policy::default().redirect(attempt)
    })
}

fn source_builtin_client() -> reqwest::Client {
    crate::net_config::shared_async_client(&SOURCE_BUILTIN_CLIENT_CACHE, || {
        crate::net_config::configure(
            reqwest::Client::builder().user_agent(
                "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
            ).redirect(source_redirect_policy()),
        )
        .build()
        .expect("source builtin client")
    })
}

/// redirect=manual 专用客户端（v14，QQ 扫码链）：不跟随重定向——302 的
/// Location 与该响应上的 Set-Cookie 都必须原样交给脚本。与默认客户端共用
/// 网络设置（代理/超时等），只是 redirect 策略不同，同样走代际缓存。
static SOURCE_BUILTIN_MANUAL_CLIENT_CACHE: std::sync::OnceLock<
    std::sync::RwLock<(u64, reqwest::Client)>,
> = std::sync::OnceLock::new();

pub(crate) fn source_builtin_manual_client() -> reqwest::Client {
    crate::net_config::shared_async_client(&SOURCE_BUILTIN_MANUAL_CLIENT_CACHE, || {
        crate::net_config::configure(
            reqwest::Client::builder()
                .user_agent(
                    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
                )
                .redirect(reqwest::redirect::Policy::none()),
        )
        .build()
        .expect("source builtin manual client")
    })
}

/// The final HTTP builder boundary; URL/method/response policy remains shared below.
pub trait SourceBuiltinTransport: Sync {
    fn request(
        &self,
        method: reqwest::Method,
        target: &reqwest::Url,
        manual_redirect: bool,
    ) -> Result<reqwest::RequestBuilder, String>;
}

struct LiveSourceBuiltinTransport;

impl SourceBuiltinTransport for LiveSourceBuiltinTransport {
    fn request(
        &self,
        method: reqwest::Method,
        target: &reqwest::Url,
        manual_redirect: bool,
    ) -> Result<reqwest::RequestBuilder, String> {
        let client = if manual_redirect {
            source_builtin_manual_client()
        } else {
            source_builtin_client()
        };
        Ok(client.request(method, target.as_str()))
    }
}

/// builtin_request 的可直调实现（供命令与测试共用）。
pub(crate) async fn source_builtin_request(
    url: &str,
    options: Option<&SourceRequestOptions>,
) -> Result<SourceResponse, String> {
    if !url.contains("music.163.com/") && !url.contains("music.126.net/") {
        return source_builtin_request_with_transport(url, options, &LiveSourceBuiltinTransport).await;
    }
    let started = std::time::Instant::now();
    let result = source_builtin_request_with_transport(url, options, &LiveSourceBuiltinTransport).await;
    if let Ok(target) = reqwest::Url::parse(url) {
        let host = target.host_str().unwrap_or_default();
        let stage = if host == "music.163.com" && target.path() == "/weapi/song/enhance/player/url/v1" {
            Some("取链")
        } else if host.ends_with(".music.126.net") && is_audio_probe(options) {
            Some("音频预检")
        } else {
            None
        };
        if let Some(stage) = stage {
            let ms = started.elapsed().as_millis();
            match &result {
                Ok(res) => {
                    let code = res.body.get("code").and_then(serde_json::Value::as_i64);
                    let item = res.body.pointer("/data/0/code").and_then(serde_json::Value::as_i64);
                    log::debug!("[wyy] {stage} {ms}ms HTTP {} code={code:?} item={item:?}", res.status_code);
                }
                Err(reason) => {
                    let kind = match reason.as_str() {
                        SOURCE_CERTIFICATE_ERROR => "TLS 证书验证失败",
                        SOURCE_DNS_ERROR => "DNS 解析失败",
                        s if s.starts_with("音源连接失败") => "连接失败",
                        s if s.starts_with("音源请求超时") => "超时",
                        _ => "请求或读取失败",
                    };
                    log::warn!("[wyy] {stage} {ms}ms {kind}");
                }
            }
        }
    }
    result
}

fn is_audio_probe(options: Option<&SourceRequestOptions>) -> bool {
    options.and_then(|o| o.headers.as_ref()).is_some_and(|headers| {
        headers.iter().any(|(key, value)| key.eq_ignore_ascii_case("range") && value == "bytes=0-63")
    })
}

pub async fn source_builtin_request_with_transport(
    url: &str,
    options: Option<&SourceRequestOptions>,
    transport: &impl SourceBuiltinTransport,
) -> Result<SourceResponse, String> {
    // 官方插件和用户模板都只允许请求公网 HTTP(S)，重定向逐跳检查。
    let target = crate::net_guard::ensure_public_http_url(url)?;
    let method = options
        .and_then(|o| o.method.as_deref())
        .unwrap_or("GET")
        .to_uppercase();
    if !ALLOWED_REQUEST_METHODS.contains(&method.as_str()) {
        return Err(format!("不支持的请求方法 {method}"));
    }
    // 单源超时兜底可调（第二波）：脚本显式传 timeoutMs 仍优先，
    // 未传时用网络设置里的值（默认 10s，见 net_config）。
    let timeout = std::time::Duration::from_millis(
        options
            .and_then(|o| o.timeout_ms)
            .unwrap_or_else(crate::net_config::source_timeout_ms),
    );
    let manual_redirect = options
        .and_then(|o| o.redirect.as_deref())
        .map(|v| v.eq_ignore_ascii_case("manual"))
        .unwrap_or(false);
    let mut req = transport
        .request(
            reqwest::Method::from_bytes(method.as_bytes()).map_err(|e| e.to_string())?,
            &target,
            manual_redirect,
        )?
        .timeout(timeout);
    if let Some(headers) = options.and_then(|o| o.headers.as_ref()) {
        for (key, value) in headers {
            req = req.header(key, value);
        }
    }
    if let Some(body) = options.and_then(|o| o.body.as_deref()) {
        req = req.body(body.to_string());
    }
    let res = req.send().await.map_err(source_request_error)?;
    let status = res.status().as_u16();
    let mut headers: std::collections::HashMap<String, String> = std::collections::HashMap::new();
    for (name, value) in res.headers() {
        if let Ok(v) = value.to_str() {
            let key = name.as_str().to_lowercase();
            // 重复头（多值）按 fetch 语义用 ", " 合并：last-wins 会把一次下发多个
            // 的 Set-Cookie 只留最后一个（扫码确认一次回 4 个），包侧就取不到
            // SESSDATA 了。Expires 日期里自带的逗号由包侧按 cookie 名白名单拆分。
            match headers.get_mut(&key) {
                Some(prev) => {
                    prev.push_str(", ");
                    prev.push_str(v);
                }
                None => {
                    headers.insert(key, v.to_string());
                }
            }
        }
    }
    // 上游 content-type 不可靠（网易歌单接口回 text/plain、QQ 回 x-javascript、
    // 酷狗回 text/html），对齐蓝本 http.ts 的行为：不看 content-type 直接尝试
    // JSON 解析，失败则原样字符串。
    //
    // 这里不能直接调用 `res.text()`：Range 预检的 FLAC STREAMINFO 位深字段位于
    // 二进制字节中，先按 UTF-8 解码会把高位字节替换/展开，包侧再也无法按字节偏移
    // 读取。先保留原始响应字节做一次可靠嗅探，再按原有文本契约交给脚本。
    let raw = if status == 200 && method == "GET" && is_audio_probe(options) {
        read_probe_head(res).await?
    } else {
        read_source_body(res, MAX_RESPONSE_BYTES).await?
    };
    if let Some(bits) = flac_bits_of(&raw) {
        headers.insert("x-qt-flac-bits".to_string(), bits.to_string());
    }
    // v14：base64 通道（QQ 扫码 ptqrshow 的 PNG 等）——原始字节 base64 回传，
    // 不做 JSON 解析（base64 串被 serde_json 解析成字符串没有歧义，但显式短路
    // 更省一次无谓解析；flac 嗅探对二进制图像无意义但无害，保持共用逻辑）。
    if options
        .and_then(|o| o.response_encoding.as_deref())
        .map(|v| v.eq_ignore_ascii_case("base64"))
        .unwrap_or(false)
    {
        use base64::Engine as _;
        let encoded = base64::engine::general_purpose::STANDARD.encode(&raw);
        return Ok(SourceResponse {
            status_code: status,
            headers,
            body: serde_json::Value::String(encoded),
        });
    }
    let text = String::from_utf8_lossy(&raw);
    let body = serde_json::from_str::<serde_json::Value>(&text)
        .unwrap_or_else(|_| serde_json::Value::String(text.into_owned()));
    Ok(SourceResponse {
        status_code: status,
        headers,
        body,
    })
}

#[tauri::command(rename = "builtin_request")]
pub async fn cmd_builtin_request(
    url: String,
    options: Option<SourceRequestOptions>,
) -> Result<SourceResponse, String> {
    source_builtin_request(&url, options.as_ref()).await
}

/// 取链脚本化（方案 v3）：前端共享脚本包解析出的播放地址回填引擎缓存。
///
/// 引擎侧取链的缓存键为 `{platform}:{trackId}:{quality}`，
/// 回填后播放/预取直接命中缓存；未回填（解析失败）时引擎经
/// playurl_bridge 现问前端，仍失败则本次取链按失败处理。
///
/// `referer` / `size` / `actualQuality` 是随地址一起下发的伴随字段
/// （2026-10-06 取链诚实性）：Referer 取字节要带（B 站部分 CDN 节点无它 403）、
/// size 是 Range 预检实测的文件总长、actualQuality 是按实测码率重标后的档位
/// （**只降不升**，空串 = 未重标）。下载命名与进度靠后两者，缺了就把
/// 320k 的文件命名成 `.flac`（虚标）。
#[tauri::command(rename = "set_resolved_play_url")]
#[allow(clippy::too_many_arguments)] // Flat IPC fields preserve the existing host contract.
pub async fn cmd_set_resolved_play_url(
    state: State<'_, AppState>,
    track: Track,
    quality: Quality,
    url: String,
    referer: String,
    size: Option<u64>,
    actual_quality: Option<String>,
    cache_epoch: u64,
    play_intent: Option<u64>,
    preferred: Option<crate::provider::url_cache::PreferredLine>,
) -> Result<(), ProviderError> {
    if url.is_empty() {
        return Ok(());
    }
    let resolved = crate::provider::url_cache::ResolvedPlayUrl {
        preload_request_id: None,
        url,
        referer,
        size,
        actual_quality: actual_quality.unwrap_or_default(),
        fetched_at: 0,
    };
    let platform = track.platform.as_str();
    let stored = if let Some(play_intent) = play_intent {
        if !state.engine.can_stage_source_choice(play_intent) {
            return Err(ProviderError::ResolveStalled);
        }
        let route = crate::provider::url_cache::ManualRoute {
            play_intent,
            preferred: preferred.ok_or(ProviderError::NoPlayableUrl)?,
            original_quality: quality,
            quality_override: false,
        };
        state.url_cache.stage_manual(platform, &track.id, route, resolved, cache_epoch)
    } else {
        let key = PlayUrlCache::cache_key(platform, &track.id, quality.as_str());
        state.url_cache.set_if_current(key, resolved, cache_epoch)
    };
    if !stored {
        return Err(ProviderError::ResolveStalled);
    }
    Ok(())
}

#[tauri::command(rename = "play_url_cache_epoch")]
pub fn cmd_play_url_cache_epoch(state: State<'_, AppState>) -> u64 {
    state.url_cache.generation()
}

/// 引擎 → 前端取链桥（playurl_bridge）：主窗口挂载后置就绪标志。
/// 未就绪期间引擎的取链不等待，直接按失败处理（前端未挂载时必然无答案）。
#[tauri::command(rename = "script_bridge_ready")]
pub async fn cmd_script_bridge_ready() {
    crate::playurl_bridge::set_ready();
    // 替身搜索桥（本地优先池 C）与取链桥同一条就绪语义：主窗口挂载后
    // 才可能有脚本线路应答，两座桥一起置位
    crate::search_bridge::set_ready();
}

/// 引擎 → 前端替身搜索桥（search_bridge，本地优先池 C）：前端按
/// requestId 回一批候选；空列表 = 搜不到 / 搜索失败，都按「无替身」处理。
/// 挑选逻辑在引擎侧（local_first::pick_best_search），这里只管搬运。
#[tauri::command(rename = "search_substitute_reply")]
pub async fn cmd_search_substitute_reply(request_id: u64, tracks: Vec<Track>) {
    crate::search_bridge::reply(request_id, tracks);
}

/// 引擎 → 前端取链桥（playurl_bridge）：前端脚本包按 requestId 应答播放地址；
/// 空串 = 前端解析失败，引擎把本次取链按失败处理。
///
/// `referer` / `size` / `actualQuality` 由前端一并回填：宿主之后自己向 CDN
/// 取字节（播放 range_reader / 下载 download.rs）拿不到"声明它的那一侧"，
/// 只能随地址一起存进缓存。referer 空串 = 该源没声明、取字节时不发这个头；
/// size = None / actualQuality 空串 = 这次没测出来，按未知处理。
///
/// `stalled` 由前端回传：本次失败是**环境问题**（弱网 / 引擎页未就绪 /
/// 应答超时）而非「音源确实没这首」。引擎据此不把曲目拉黑、不计入连续
/// 失败熔断（2026-10-03 弱网修复）—— 否则弱网 5 首就把自动切歌关死。
#[tauri::command(rename = "resolve_play_url_reply")]
pub async fn cmd_resolve_play_url_reply(
    request_id: u64,
    url: String,
    referer: String,
    stalled: bool,
    size: Option<u64>,
    actual_quality: Option<String>,
    policy_error: Option<String>,
) {
    crate::playurl_bridge::reply(
        request_id,
        crate::playurl_bridge::BridgeReply {
            url,
            referer,
            size,
            actual_quality: actual_quality.unwrap_or_default(),
            stalled,
            policy_error,
        },
    );
}

#[tauri::command(rename = "invalidate_play_url")]
pub async fn cmd_invalidate_play_url(
    state: State<'_, AppState>,
    track: Track,
    quality: Quality,
) -> Result<(), String> {
    let key = crate::provider::url_cache::PlayUrlCache::cache_key(
        track.platform.as_str(),
        &track.id,
        quality_str(&quality),
    );
    state.url_cache.invalidate(&key);
    Ok(())
}

// ---------- 播放控制 ----------

/// 单曲播放（DESIGN §11.2）：**不替换播放列表** —— 队列里已有同一首
/// （同 id + 同 platform）就播它原来那条，否则追加到队尾再播。
/// 列表整体入队请用 `play_queue`。
#[tauri::command(rename = "play_track")]
pub async fn cmd_play_track(
    state: State<'_, AppState>,
    track: Track,
    quality: Quality,
    play_intent: Option<u64>,
) -> Result<QueueCommitReply, String> {
    // Preserve the existing quality contract; resolution uses engine preferences.
    let _ = quality;
    state
        .engine
        .play_track_with_receipt(track, play_intent)
        .await
}

/// 设置「默认播放音质」（设置页入口，DESIGN §7.3）：写进 settings 重启后保持，
/// 并对当前曲目立即生效（当前这首被单独指定过音质时除外）。
#[tauri::command(rename = "set_default_quality")]
pub async fn cmd_set_default_quality(
    state: State<'_, AppState>,
    quality: crate::audio::state::Quality,
) -> Result<(), String> {
    state.engine.send(AudioCmd::SetDefaultQuality { quality });
    Ok(())
}

/// 只改当前这首的音质（播放条入口）：不写 settings，切到别的歌自动回到默认音质。
#[tauri::command(rename = "set_track_quality")]
pub async fn cmd_set_track_quality(
    state: State<'_, AppState>,
    quality: crate::audio::state::Quality,
) -> Result<(), String> {
    state.engine.send(AudioCmd::SetTrackQuality { quality });
    Ok(())
}

/// 各平台独立音质（音源账号页）：全量推送 {平台: 档位}，只更新引擎运行时副本
/// （持久化在前端设置库，应用启动/变更时由前端重灌）。缺平台 = 该平台回落
/// 全局默认音质。未知档位直接报错（前端归一后的值都来自注册表声明）。
#[tauri::command(rename = "set_source_qualities")]
pub async fn cmd_set_source_qualities(
    state: State<'_, AppState>,
    qualities: HashMap<String, String>,
) -> Result<(), String> {
    let mut parsed: HashMap<String, Quality> = HashMap::new();
    for (platform, q) in qualities {
        let quality = Quality::parse(&q).ok_or_else(|| format!("未知音质: {q}"))?;
        parsed.insert(platform, quality);
    }
    state
        .engine
        .send(AudioCmd::SetSourceQualities { qualities: parsed });
    Ok(())
}

/// Register a caller-owned manual play ticket before frontend preparation/awaits.
#[tauri::command(rename = "begin_play_intent")]
pub fn cmd_begin_play_intent(
    state: State<'_, AppState>,
    expected_revision: Option<u64>,
    source_choice: Option<bool>,
) -> Option<u64> {
    match expected_revision {
        Some(expected) => state.engine.begin_play_intent_if_queue_current(expected),
        None if source_choice == Some(true) => Some(state.engine.begin_source_choice()),
        None => Some(state.engine.begin_play_intent()),
    }
}

/// Idempotent finally: only this still-pending ticket may be abandoned.
#[tauri::command(rename = "abandon_play_intent")]
pub fn cmd_abandon_play_intent(state: State<'_, AppState>, play_intent: u64) {
    state.engine.abandon_play_intent(play_intent);
}

/// 列表入队并播放 startIndex（DESIGN §11.2 play_queue）
///
/// 入队前先剔除「不喜欢列表」里的曲目 —— 用户屏蔽它们的意图就是别让它自己出现。
/// 被点的那首永远保留（语义是「别自动出现」，不是「禁止聆听」），
/// 起播下标会按过滤后的数组重算。详见 `db::store::filter_disliked_tracks`。
#[tauri::command(rename = "play_queue")]
pub async fn cmd_play_queue(
    state: State<'_, AppState>,
    tracks: Vec<Track>,
    start_index: u32,
    play_intent: Option<u64>,
    expected_revision: Option<u64>,
    paused_position_ms: Option<u64>,
) -> Result<QueueCommitReply, String> {
    let db = state.db.clone();
    state
        .engine
        .queue_after_filter_with_revision(
            tracks,
            start_index as usize,
            play_intent,
            expected_revision,
            paused_position_ms,
            move |tracks, index| async move {
                let filtered = match db {
                    Some(db) => {
                        tauri::async_runtime::spawn_blocking(move || {
                            db.with(|conn| {
                                crate::db::store::filter_disliked_tracks(conn, tracks, index)
                            })
                        })
                        .await
                        // Preserve the existing DB-filter failure behavior in this intent slice.
                        .map_err(|e| format!("过滤屏蔽列表失败: {e}"))
                        .unwrap_or_else(|_| Ok((Vec::new(), 0)))
                        .unwrap_or_else(|_| (Vec::new(), 0))
                    }
                    None => (tracks, index),
                };
                Ok(filtered)
            },
        )
        .await
}

#[tauri::command(rename = "play_at")]
pub async fn cmd_play_at(
    state: State<'_, AppState>,
    index: u32,
    play_intent: Option<u64>,
) -> Result<QueueCommitReply, String> {
    state
        .engine
        .play_at_with_receipt(index as usize, play_intent)
        .await
}

#[tauri::command(rename = "next")]
pub async fn cmd_next(
    state: State<'_, AppState>,
    play_intent: Option<u64>,
) -> Result<QueueCommitReply, String> {
    state.engine.next_with_receipt(play_intent).await
}

#[tauri::command(rename = "previous")]
pub async fn cmd_previous(
    state: State<'_, AppState>,
    play_intent: Option<u64>,
) -> Result<QueueCommitReply, String> {
    state.engine.previous_with_receipt(play_intent).await
}

#[tauri::command(rename = "set_play_mode")]
pub async fn cmd_set_play_mode(state: State<'_, AppState>, mode: PlayMode) -> Result<(), String> {
    state.engine.send(AudioCmd::SetPlayMode(mode));
    Ok(())
}

#[tauri::command(rename = "get_queue")]
pub async fn cmd_get_queue(state: State<'_, AppState>) -> Result<serde_json::Value, String> {
    let q = state.engine.queue_snapshot();
    Ok(serde_json::json!({
        "queueRevision": q.revision(),
        "tracks": q.tracks,
        "index": q.index.map(|i| i as u32),
    }))
}

#[tauri::command(rename = "clear_queue")]
pub async fn cmd_clear_queue(state: State<'_, AppState>) -> Result<(), String> {
    state.engine.send(AudioCmd::ClearQueue);
    Ok(())
}

// ---------- 队列编辑（DESIGN §11.5 队列 2.0） ----------

/// 下一首播放：插到当前曲目之后，不打断当前播放。
#[tauri::command(rename = "queue_add_next")]
pub async fn cmd_queue_add_next(state: State<'_, AppState>, track: Track) -> Result<(), String> {
    state.engine.send(AudioCmd::AddNext(Box::new(track)));
    Ok(())
}

/// 加入队尾（不打断当前播放）；空队列时只入队，等用户点播。
#[tauri::command(rename = "queue_append")]
pub async fn cmd_queue_append(
    state: State<'_, AppState>,
    tracks: Vec<Track>,
) -> Result<(), String> {
    state.engine.send(AudioCmd::Append(tracks));
    Ok(())
}

/// FM/refill append only while its actual accepted queue revision still owns the queue.
#[tauri::command(rename = "queue_append_if_current")]
pub async fn cmd_queue_append_if_current(
    state: State<'_, AppState>,
    tracks: Vec<Track>,
    expected_revision: u64,
) -> Result<QueueAppendReply, String> {
    state
        .engine
        .append_if_current_with_receipt(tracks, expected_revision)
        .await
}

/// Revoke a cancellable append's owner at the shared queue lock, not the actor FIFO.
#[tauri::command(rename = "queue_release_if_current")]
pub async fn cmd_queue_release_if_current(
    state: State<'_, AppState>,
    expected_revision: u64,
) -> Result<QueueAppendReply, String> {
    Ok(state.engine.release_queue_if_current(expected_revision))
}

/// 移除队列中的某一项。
#[tauri::command(rename = "queue_remove_at")]
pub async fn cmd_queue_remove_at(state: State<'_, AppState>, index: u32) -> Result<(), String> {
    state.engine.send(AudioCmd::RemoveAt(index as usize));
    Ok(())
}

/// 拖动排序：把 from 位置的曲目移到 to。
#[tauri::command(rename = "queue_move")]
pub async fn cmd_queue_move(state: State<'_, AppState>, from: u32, to: u32) -> Result<(), String> {
    state.engine.send(AudioCmd::MoveItem {
        from: from as usize,
        to: to as usize,
    });
    Ok(())
}

/// 清空当前曲目之后的所有曲目。
#[tauri::command(rename = "queue_clear_after")]
pub async fn cmd_queue_clear_after(state: State<'_, AppState>) -> Result<(), String> {
    state.engine.send(AudioCmd::ClearAfter);
    Ok(())
}

/// 批量移除队列中的多项（队列批量管理）。下标全部按移除前的位置给出；
/// 引擎侧一次重排只发一次 queue-changed 事件，列表以事件回灌为准。
#[tauri::command(rename = "queue_remove_indices")]
pub async fn cmd_queue_remove_indices(
    state: State<'_, AppState>,
    indices: Vec<u32>,
) -> Result<(), String> {
    let idx = indices.into_iter().map(|i| i as usize).collect::<Vec<_>>();
    state.engine.send(AudioCmd::RemoveIndices(idx));
    Ok(())
}

#[tauri::command(rename = "queue_deduplicate")]
pub async fn cmd_queue_deduplicate(state: State<'_, AppState>) -> Result<(), String> {
    state.engine.send(AudioCmd::DeduplicateQueue);
    Ok(())
}

// ---------- 基础控制 ----------

#[tauri::command(rename = "set_volume")]
pub async fn cmd_set_volume(state: State<'_, AppState>, volume: f32) -> Result<(), String> {
    state.engine.send(AudioCmd::SetVolume(volume));
    Ok(())
}

#[tauri::command(rename = "set_muted")]
pub async fn cmd_set_muted(state: State<'_, AppState>, muted: bool) -> Result<(), String> {
    state.engine.send(AudioCmd::SetMuted(muted));
    Ok(())
}

#[tauri::command(rename = "get_playback_state")]
pub async fn cmd_get_playback_state(
    state: State<'_, AppState>,
) -> Result<crate::audio::state::PlaybackStateSnapshot, String> {
    Ok(state.engine.snapshot())
}

/// 恢复上次播放现场（DESIGN §8.3 / §11.2）：读 play_queue + settings，
/// 引擎置队列、应用播放模式/音质/音量与上次进度；仅 auto_play=true 时起播。
/// 无存档返回 null。
#[tauri::command(rename = "restore_last_session")]
pub async fn cmd_restore_last_session(
    state: State<'_, AppState>,
    auto_play: Option<bool>,
) -> Result<Option<crate::audio::state::PlaybackStateSnapshot>, String> {
    let db = state.db.clone();
    // The public engine seam captures read-only eligibility before this loader runs.
    state
        .engine
        .restore_after_load_with_autoplay(auto_play.unwrap_or(false), move || async move {
            let Some(db) = db else {
                return Ok(None);
            };
            let session = tauri::async_runtime::spawn_blocking(move || {
                db.with(crate::db::store::load_session)
            })
            .await
            .map_err(|e| format!("读取恢复播放现场失败: {e}"))??;
            let Some(session) = session else {
                return Ok(None);
            };
            let s = session.state;
            // Removed legacy modes still fall back to list-loop, without widening qualities.
            let play_mode = serde_json::from_value(serde_json::json!(s.play_mode))
                .unwrap_or(PlayMode::ListLoop);
            let quality = Quality::parse(&s.quality).unwrap_or_default();
            Ok(Some(crate::audio::playback_commit::RestoredPlayback {
                tracks: session.tracks,
                index: s.index,
                position_ms: s.position_ms,
                play_mode,
                volume: s.volume.clamp(0.0, 1.0),
                muted: s.muted,
                quality,
            }))
        })
        .await
}

#[tauri::command(rename = "pause")]
pub async fn cmd_pause(
    state: State<'_, AppState>,
    target: Option<crate::audio::play_intent::PlayTarget>,
) -> Result<(), String> {
    if let Some(target) = target {
        state
            .engine
            .set_source_paused(&target, true)
            .map(|_| ())
            .map_err(|e| e.to_string())
    } else {
        state.engine.send(AudioCmd::Pause);
        Ok(())
    }
}

#[tauri::command(rename = "resume")]
pub async fn cmd_resume(state: State<'_, AppState>) -> Result<(), String> {
    state.engine.send(AudioCmd::Play);
    Ok(())
}

#[tauri::command(rename = "stop")]
pub async fn cmd_stop(state: State<'_, AppState>) -> Result<(), String> {
    state.engine.send(AudioCmd::Stop);
    Ok(())
}

#[tauri::command(rename = "seek")]
pub async fn cmd_seek(
    state: State<'_, AppState>,
    position_ms: u64,
    target: Option<crate::audio::play_intent::PlayTarget>,
) -> Result<(), String> {
    if let Some(target) = target {
        let original = state
            .engine
            .begin_source_seek(&target, position_ms)
            .map_err(|e| e.to_string())?;
        original.wait().await.map(|_| ()).map_err(|e| e.to_string())
    } else {
        state.engine.send(AudioCmd::Seek(position_ms));
        Ok(())
    }
}

// ---------- 倍速 / 睡眠定时 / 音效（EQ / 响度归一化 / 淡入淡出） ----------

/// 无目标时全局调速并沿既有 actor 路径持久化（0.5 ~ 2.0，引擎侧夹紧）。
/// 带 target 时只提交原音源速度；失效返回错误，不发送无目标传输／持久化命令。
/// 原票作用域不能通过成功验证升级成对其他 current/reserved 音源的全局控制。
#[tauri::command(rename = "set_speed")]
pub async fn cmd_set_speed(
    state: State<'_, AppState>,
    speed: f32,
    target: Option<crate::audio::play_intent::PlayTarget>,
) -> Result<(), String> {
    if let Some(pending) = set_speed_for_target(&state.engine, speed, target.as_ref())? {
        pending.wait().await?;
    }
    Ok(())
}

/// Shared production adapter: Some returns its original persistence receipt, None
/// remains an explicit Native global transport. Awaiting must never recapture a source.
pub fn set_speed_for_target(
    engine: &crate::audio::engine::AudioEngine,
    speed: f32,
    target: Option<&crate::audio::play_intent::PlayTarget>,
) -> Result<Option<crate::audio::engine::SpeedSettingPending>, String> {
    if engine.dlna_manager().selected().is_some() {
        return Err("DLNA 投屏不支持倍速播放".into());
    }
    if let Some(target) = target {
        return engine.begin_source_speed_setting(target, speed).map(Some);
    }
    engine.send(AudioCmd::SetSpeed(speed));
    Ok(None)
}

/// 无缝播放开关：引擎立即应用并持久化，下次启动恢复。
#[tauri::command(rename = "set_gapless")]
pub async fn cmd_set_gapless(state: State<'_, AppState>, enabled: bool) -> Result<(), String> {
    state.engine.set_gapless(enabled);
    Ok(())
}

// ---------- 本地优先播放（DESIGN §7.13）开关 ----------

/// 本地优先播放总开关读取（settings key = `play.localFirst`）。
/// 键不存在 / 无数据库都按**开**（默认值，新功能默认生效）。
#[tauri::command(rename = "get_local_first")]
pub async fn cmd_get_local_first(state: State<'_, AppState>) -> Result<bool, String> {
    let Some(db) = state.db.clone() else {
        return Ok(true);
    };
    let read = tauri::async_runtime::spawn_blocking(move || {
        db.with(|c| Ok(crate::local_first::enabled(c)))
    })
    .await
    .map_err(|e| format!("读取本地优先开关失败: {e}"))?;
    Ok(read.unwrap_or(true))
}

/// 本地优先播放总开关写入。只落库不通知——引擎每次 LoadJob 现读
/// （开关是低频操作，现读保证任何播放入口都立即生效，也不用维护缓存）。
#[tauri::command(rename = "set_local_first")]
pub async fn cmd_set_local_first(state: State<'_, AppState>, enabled: bool) -> Result<(), String> {
    let Some(db) = state.db.clone() else {
        return Ok(());
    };
    let v = if enabled { "true" } else { "false" };
    tauri::async_runtime::spawn_blocking(move || {
        db.with(|c| {
            crate::db::store::set_setting(c, crate::settings_keys::SETTING_PLAY_LOCAL_FIRST, v)
        })
    })
    .await
    .map_err(|e| format!("写入本地优先开关失败: {e}"))??;
    Ok(())
}

/// 本地优先命中项：文件绝对路径 + 命中层（见 local_first.rs 的解析链注释）。
#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalFileHit {
    pub path: String,
    /// ledger / task / orphan / library / local
    pub kind: String,
}

/// 这条曲目**此刻会播的本地文件**（管理端「播放地址」面板用）。
///
/// 面板为什么要问 Rust：本地优先命中时引擎走 `PlaySource::Local`，快照里
/// `playUrl` 是空的（真的没有在线地址），而真正在播的是磁盘上那个文件——
/// 只有 Rust 这边知道命中了哪个文件（前端没有这份数据）。纯只读查询：
/// 与引擎同一条链（`local_first::find_online_local_file`），不触发播放。
///
/// 返回 None = 没命中本地 / 本地优先开关关 / 无数据库，面板据此显示
/// 「未命中本地」而不是编一个地址出来。
#[tauri::command(rename = "resolve_local_file")]
pub async fn cmd_resolve_local_file(
    window: tauri::WebviewWindow,
    state: State<'_, AppState>,
    track: Track,
) -> Result<Option<LocalFileHit>, String> {
    let lyrics = window.label() == crate::lyric_window::LYRIC_WINDOW_LABEL;
    let track = if lyrics {
        let current = state.engine.snapshot().track;
        crate::lyric_access::authorized_track(current.as_ref(), &track)
            .map_err(|error| error.to_string())?
    } else {
        track
    };
    let hit = resolve_track_local_file(&state, &track).await;
    if lyrics {
        // 本地优先查询可能等待数据库：返回前仍须属于同一条正在播放的曲目。
        crate::lyric_access::authorized_track(state.engine.snapshot().track.as_ref(), &track)
            .map_err(|error| error.to_string())?;
    }
    Ok(hit)
}

/// 两个歌词命令共享可信解析链；歌词窗口传入的 Track 必须先替换成原生快照。
pub(crate) async fn resolve_track_local_file(
    state: &AppState,
    track: &Track,
) -> Option<LocalFileHit> {
    if track.platform.is_local() {
        let path = crate::cue::strip_cue_suffix(&track.id).to_owned();
        return std::path::Path::new(&path)
            .exists()
            .then_some(LocalFileHit {
                path,
                kind: String::from("local"),
            });
    }
    let db = state.db.as_ref()?;
    crate::local_first::find_online_local_file(db, track)
        .await
        .map(|hit| LocalFileHit {
            path: hit.path,
            kind: hit.kind.to_owned(),
        })
}

/// 武装 / 取消睡眠定时。`remainingMs` = 倒计时剩余毫秒（None = 取消）；
/// `afterTrack` = 播完当前曲目后停止。到点引擎暂停播放并广播 sleep-timer-fired。
#[tauri::command(rename = "set_sleep_timer")]
pub async fn cmd_set_sleep_timer(
    state: State<'_, AppState>,
    remaining_ms: Option<u64>,
    after_track: bool,
) -> Result<(), String> {
    state.engine.send(AudioCmd::SetSleepTimer {
        remaining_ms,
        after_track,
    });
    Ok(())
}

/// 当前音效设置（设置页「音效」分区回读）。
#[tauri::command(rename = "get_fx_state")]
pub async fn cmd_get_fx_state(state: State<'_, AppState>) -> Result<FxState, String> {
    Ok(state.engine.fx_state())
}

/// 独立升降调（整数半音）；返回持久化并应用后的值，保持原播放源和倍速。
#[tauri::command(rename = "set_pitch")]
pub async fn cmd_set_pitch(state: State<'_, AppState>, semitones: i32) -> Result<i32, String> {
    state.engine.set_pitch(semitones).wait().await
}

/// 整体替换均衡器参数并持久化（含开关 / 前置放大 / 十段增益）。
#[tauri::command(rename = "set_eq")]
pub async fn cmd_set_eq(state: State<'_, AppState>, eq: EqParams) -> Result<(), String> {
    state.engine.send(AudioCmd::SetEq(eq));
    Ok(())
}

/// 响度归一化开关并持久化。
#[tauri::command(rename = "set_loudnorm")]
pub async fn cmd_set_loudnorm(state: State<'_, AppState>, enabled: bool) -> Result<(), String> {
    state.engine.send(AudioCmd::SetLoudNorm(enabled));
    Ok(())
}

/// ReplayGain 静态增益模式（`off` / `track` / `album`，A1）并持久化。
///
/// 收字符串而不是枚举：模式本来就是设置表里的一行文本，解析只在后端做一处
/// （`ReplayGainMode::from_setting`，认不出的值当关闭）。切完引擎会按当前曲目
/// 立刻重算增益，正在播的那首当场生效。
#[tauri::command(rename = "set_replay_gain_mode")]
pub async fn cmd_set_replay_gain_mode(
    state: State<'_, AppState>,
    mode: String,
) -> Result<(), String> {
    let mode = crate::audio::ReplayGainMode::from_setting(&mode);
    state.engine.send(AudioCmd::SetReplayGain(mode));
    Ok(())
}

/// 淡入淡出参数（开关 + 时长）并持久化。
#[tauri::command(rename = "set_fade")]
pub async fn cmd_set_fade(state: State<'_, AppState>, fade: FadeParams) -> Result<(), String> {
    state.engine.send(AudioCmd::SetFade(fade));
    Ok(())
}

/// 播放条频谱背景开关并持久化（开 = 引擎侧 FFT 推 `spectrum` 事件）。
#[tauri::command(rename = "set_spectrum")]
pub async fn cmd_set_spectrum(state: State<'_, AppState>, enabled: bool) -> Result<(), String> {
    state.engine.send(AudioCmd::SetSpectrum(enabled));
    Ok(())
}

// ---------- 播放缓存（在线流的磁盘缓冲，cache/audio/<sha1>.part） ----------

/// 缓存统计（设置页「通用」显示体积）：audio_* = 播放流缓存，
/// web_* = WebView2 的纯缓存子目录（封面 / 脚本 / HTTP 资源，可再生）。
#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioCacheStats {
    pub total_bytes: u64,
    pub file_count: u64,
    pub web_bytes: u64,
    pub web_count: u64,
}

/// 缓存清理结果：freed = 实际删掉的字节；failed = 被占用等原因删不掉的文件数。
#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioCacheClearResult {
    pub freed_bytes: u64,
    pub failed_count: u64,
}

/// 进程内可再生缓存清理结果：实际移除的条目数。
#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeCacheClearResult {
    pub cleared_count: u64,
}

/// 递归统计目录体积。缓存目录通常只有一层 `.part` 文件，按通用目录处理以兜底。
fn dir_stats(dir: &std::path::Path) -> (u64, u64) {
    crate::cache::dir_stats(dir)
}

/// 当前缓存**根目录**（设置页「缓存位置」回显、换目录的基准）。
///
/// 读的是运行期状态而不是 settings 表：用户刚点完「换目录」，库里那条可能还没
/// 写完，界面必须立刻反映内存里的权威值。
pub(crate) fn cache_root(state: &AppState) -> PathBuf {
    state
        .cache_root
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .clone()
}

/// 缓存根目录下的音频缓存目录（引擎实际写文件的地方）。
fn cache_audio_dir(state: &AppState) -> PathBuf {
    cache_root(state).join("audio")
}

/// WebView2 用户数据目录（EBWebView，app_local_data_dir 下）。
fn webview_profile_dir(app: &tauri::AppHandle) -> Result<std::path::PathBuf, String> {
    use tauri::Manager;
    app.path()
        .app_local_data_dir()
        .map(|p| p.join("EBWebView"))
        .map_err(|e| format!("取应用数据目录失败: {e}"))
}

#[tauri::command(rename = "audio_cache_stats")]
pub async fn cmd_audio_cache_stats(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
) -> Result<AudioCacheStats, String> {
    let dir = cache_audio_dir(&state);
    tauri::async_runtime::spawn_blocking(move || {
        let (total_bytes, file_count) = dir_stats(&dir);
        // 网页缓存只统计「纯缓存」子目录（与 clear_web_cache 的清理范围一致），
        // Local Storage / Cookies 等用户数据既不统计也不清理
        let mut web_bytes = 0u64;
        let mut web_count = 0u64;
        if let Ok(base) = webview_profile_dir(&app) {
            for rel in crate::cache::WEBVIEW_CACHE_DIRS {
                let (b, c) = dir_stats(&base.join(rel));
                web_bytes += b;
                web_count += c;
            }
        }
        Ok(AudioCacheStats {
            total_bytes,
            file_count,
            web_bytes,
            web_count,
        })
    })
    .await
    .map_err(|e| format!("统计缓存失败: {e}"))?
}

/// 清理播放缓存。正在播放的那条流对应的文件会被跳过（Windows 上删被占用
/// 的文件必然失败），其余逐个删除；删除失败的文件计入 failedCount。
#[tauri::command(rename = "clear_audio_cache")]
pub async fn cmd_clear_audio_cache(
    state: State<'_, AppState>,
) -> Result<AudioCacheClearResult, String> {
    let dir = cache_audio_dir(&state);
    // 引擎侧拿「正在使用」的缓存文件（正在播放的在线流）
    let engine = state.engine.clone();
    let busy = tauri::async_runtime::spawn_blocking(move || engine.current_cache_file())
        .await
        .unwrap_or(None);
    tauri::async_runtime::spawn_blocking(move || {
        let (freed, failed) = crate::cache::clear_dir_files(&dir, busy.as_deref());
        Ok(AudioCacheClearResult {
            freed_bytes: freed,
            failed_count: failed,
        })
    })
    .await
    .map_err(|e| format!("清理缓存失败: {e}"))?
}

/// 清理网页缓存（WebView2 的封面 / 脚本 / HTTP 资源缓存）。
///
/// 只删 crate::cache::WEBVIEW_CACHE_DIRS 里的文件：这些目录 Chromium 会
/// 按需重建，删掉的都是可再生内容；Local Storage / Cookies / IndexedDB
/// 存着界面设置与登录态，绝不能碰 —— 所以不走 WebView2 的
/// ClearBrowsingDataAll（那会把用户数据一起清掉）。
/// 正在运行时个别文件被占用删不掉，计入 failedCount。
#[tauri::command(rename = "clear_web_cache")]
pub async fn cmd_clear_web_cache(app: tauri::AppHandle) -> Result<AudioCacheClearResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let base = webview_profile_dir(&app)?;
        let mut freed = 0u64;
        let mut failed = 0u64;
        for rel in crate::cache::WEBVIEW_CACHE_DIRS {
            let (f, fl) = crate::cache::clear_dir_files(&base.join(rel), None);
            freed += f;
            failed += fl;
        }
        Ok(AudioCacheClearResult {
            freed_bytes: freed,
            failed_count: failed,
        })
    })
    .await
    .map_err(|e| format!("清理网页缓存失败: {e}"))?
}

/// 清空 Rust 进程内播放地址缓存。下一次播放会重新走前端音源脚本取链。
#[tauri::command(rename = "clear_play_url_cache")]
pub async fn cmd_clear_play_url_cache(
    state: State<'_, AppState>,
    keep_play_intent: Option<u64>,
    auth_updating: Option<bool>,
) -> Result<RuntimeCacheClearResult, String> {
    if auth_updating == Some(true) {
        state.engine.send(AudioCmd::SourceAuthChanged { updating: true });
    }
    let cleared = match (auth_updating, keep_play_intent) {
        (None, Some(intent)) => state.url_cache.clear_except_intent(Some(intent)),
        (None, None) => {
            state.engine.cancel_source_choice();
            state.url_cache.clear()
        }
        (Some(_), _) => state.url_cache.clear(),
    };
    if auth_updating == Some(false) {
        state.engine.send(AudioCmd::SourceAuthChanged { updating: false });
    }
    Ok(RuntimeCacheClearResult { cleared_count: cleared as u64 })
}

/// 设置播放缓存体积上限（MB，0 = 不限）。引擎侧落 settings 并立即修剪；
/// 之后每挂载一条新流都会自动检查（LRU 清最旧，跳过在播文件）。
#[tauri::command(rename = "set_audio_cache_limit")]
pub async fn cmd_set_audio_cache_limit(state: State<'_, AppState>, mb: u64) -> Result<(), String> {
    state.engine.send(AudioCmd::SetCacheLimit(mb));
    Ok(())
}

// ---------- 开机自启（tauri-plugin-autostart，Windows 走注册表 Run 键） ----------

#[tauri::command(rename = "autostart_state")]
pub async fn cmd_autostart_state(app: tauri::AppHandle) -> Result<bool, String> {
    use tauri_plugin_autostart::ManagerExt;
    app.autolaunch().is_enabled().map_err(|e| e.to_string())
}

#[tauri::command(rename = "set_autostart")]
pub async fn cmd_set_autostart(app: tauri::AppHandle, enable: bool) -> Result<(), String> {
    use tauri_plugin_autostart::ManagerExt;
    let launcher = app.autolaunch();
    if enable {
        launcher.enable().map_err(|e| e.to_string())
    } else {
        launcher.disable().map_err(|e| e.to_string())
    }
}

// ---------- 音频输出设备（蓝牙耳机 / HDMI 插拔） ----------

/// 枚举系统输出设备（设置页下拉用）。
#[tauri::command(rename = "list_output_devices")]
pub async fn cmd_list_output_devices() -> Result<Vec<String>, String> {
    use cpal::traits::{DeviceTrait, HostTrait};
    let host = cpal::default_host();
    let mut names: Vec<String> = host
        .output_devices()
        .map_err(|e| e.to_string())?
        .filter_map(|d| d.description().ok().map(|desc| desc.name().to_string()))
        .collect();
    names.sort();
    names.dedup();
    Ok(names)
}

/// 切换输出设备。`name` 不传/空 = 跟随系统默认（默认设备变化时自动跟随）；
/// 传入具体设备名 = 固定到该设备。主动切换时当前曲目从原进度无缝续播；
/// 目标设备当前不可用则暂停播放并说明。
#[tauri::command(rename = "set_output_device")]
pub async fn cmd_set_output_device(
    state: State<'_, AppState>,
    name: Option<String>,
) -> Result<(), String> {
    state.engine.send(AudioCmd::SetOutputDevice { name });
    Ok(())
}

/// 读取音频输出模式（shared / adaptive / exclusive，默认 shared）。
#[tauri::command(rename = "get_output_mode")]
pub async fn cmd_get_output_mode(state: State<'_, AppState>) -> Result<String, String> {
    let db = state.db.clone();
    let raw = tauri::async_runtime::spawn_blocking(move || {
        let Some(db) = db else {
            return Ok(None);
        };
        db.with(|conn| {
            crate::db::store::get_setting(conn, crate::audio::engine::SETTING_OUTPUT_MODE)
        })
        .map_err(|err| err.to_string())
    })
    .await
    .map_err(|err| format!("读取音频输出模式任务异常: {err}"))??;
    let mode = raw
        .as_deref()
        .and_then(crate::audio::OutputMode::parse)
        .unwrap_or_default();
    Ok(mode.as_str().to_string())
}

/// 切换音频输出模式（shared / adaptive / exclusive）。
#[tauri::command(rename = "set_output_mode")]
pub async fn cmd_set_output_mode(state: State<'_, AppState>, mode: String) -> Result<(), String> {
    let parsed = crate::audio::OutputMode::parse(&mode)
        .ok_or_else(|| format!("不支持的音频输出模式：{mode}"))?;
    state.engine.send(AudioCmd::SetOutputMode { mode: parsed });
    Ok(())
}

// ---------- 全局快捷键（DESIGN §14.2：可改键 / 可禁用） ----------

/// 当前生效的快捷键表（默认值 + 用户自定义 + 启用状态）。
#[tauri::command(rename = "list_shortcuts")]
pub async fn cmd_list_shortcuts(
    state: State<'_, AppState>,
) -> Result<Vec<crate::shortcuts::ShortcutEntry>, String> {
    let db = state.db.clone();
    let entries = tauri::async_runtime::spawn_blocking(move || {
        let entries: Vec<crate::shortcuts::ShortcutEntry> =
            crate::shortcuts::load_shortcuts(db.as_deref())
                .into_iter()
                .map(
                    |(action, accelerator, enabled)| crate::shortcuts::ShortcutEntry {
                        conflict: crate::shortcuts::is_conflicted(&accelerator),
                        id: action.id().to_string(),
                        accelerator,
                        enabled,
                    },
                )
                .collect();
        entries
    })
    .await
    .map_err(|e| format!("读取快捷键失败: {e}"))?;
    Ok(entries)
}

/// 保存快捷键配置（整份快照）并热重载：先注销旧的，再按新表注册。
#[tauri::command(rename = "save_shortcuts")]
pub async fn cmd_save_shortcuts(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    config: serde_json::Value,
) -> Result<Vec<crate::shortcuts::ShortcutEntry>, String> {
    use tauri_plugin_global_shortcut::GlobalShortcutExt;

    let db = state.db.clone();
    let keymap = tauri::async_runtime::spawn_blocking(move || {
        let Some(db) = db else {
            return Err("数据库不可用".to_string());
        };
        crate::shortcuts::save_shortcuts(&db, &config)
    })
    .await
    .map_err(|e| format!("保存快捷键失败: {e}"))??;

    // 热重载：全量注销后按新表注册（注册失败的项只记日志）
    let gs = app.global_shortcut();
    if let Err(e) = gs.unregister_all() {
        log::warn!("[shortcuts] 重载时注销旧快捷键失败: {e}");
    }
    crate::shortcuts::register_shortcuts(&app, &keymap);

    Ok(keymap
        .into_iter()
        .map(
            |(action, accelerator, enabled)| crate::shortcuts::ShortcutEntry {
                conflict: crate::shortcuts::is_conflicted(&accelerator),
                id: action.id().to_string(),
                accelerator,
                enabled,
            },
        )
        .collect())
}

// ---------- 外观偏好（DESIGN §9.2 AppearancePreference，存 settings 表） ----------

/// 读外观偏好；未设置过返回默认值（跟随系统 + 默认皮肤）。
#[tauri::command(rename = "get_appearance")]
pub async fn cmd_get_appearance(state: State<'_, AppState>) -> Result<serde_json::Value, String> {
    let Some(db) = &state.db else {
        return Ok(default_appearance());
    };
    let saved =
        db.with(|c| crate::db::store::get_setting(c, crate::settings_keys::SETTING_APPEARANCE))?;
    match saved {
        Some(json) => serde_json::from_str(&json).map_err(|e| format!("外观偏好解析失败: {e}")),
        None => Ok(default_appearance()),
    }
}

/// 写外观偏好（整体覆盖，与 §9.2 的单对象结构一致）。
#[tauri::command(rename = "set_appearance")]
pub async fn cmd_set_appearance(
    state: State<'_, AppState>,
    appearance: serde_json::Value,
) -> Result<(), String> {
    let json =
        serde_json::to_string(&appearance).map_err(|e| format!("外观偏好序列化失败: {e}"))?;
    let Some(db) = &state.db else {
        return Ok(()); // 数据库不可用时只保持本次会话内存值
    };
    db.with(|c| crate::db::store::set_setting(c, crate::settings_keys::SETTING_APPEARANCE, &json))
}

fn default_appearance() -> serde_json::Value {
    serde_json::json!({
        "uiTheme": "default",
        "mode": "system",
        "skinId": "default",
        "customColor": "#6366f1",
        "cardStyle": "outlined",
        "accentStyle": "skin",
        "coverRadius": "soft",
        "wallpaperOpacity": "medium",
        "followCoverColor": false,
        "reduceMotion": false,
        "fontScale": 1.0,
        "fontStyle": "studio",
        "customFontName": "",
        "bgImage": "",
    })
}

// ---------- Astral：更新 / 消息 / 统计 / 反馈（DESIGN §15） ----------
// 平台参数按编译目标取值：type = app_config::UPDATE_TYPE（1103/1104/1105）、
// channel 固定 pc、ut = astral::CLIENT_UT（app-windows / app-linux / app-macos）；
// 每个请求的 X-App-Ut / X-App-Version / X-Device / X-OS 由 astral.rs::client_headers() 统一注入

#[tauri::command(rename = "astral_app_update")]
pub async fn cmd_astral_app_update(
    state: State<'_, AppState>,
) -> Result<serde_json::Value, String> {
    state.astral.app_update(crate::astral::version_code()).await
}

#[tauri::command(rename = "astral_check_official_version")]
pub async fn cmd_astral_check_official_version(
    state: State<'_, AppState>,
) -> Result<serde_json::Value, String> {
    state
        .astral
        .check_official_version(crate::astral::version_code(), crate::astral::version_name())
        .await
}

#[tauri::command(rename = "astral_github_accels")]
pub async fn cmd_astral_github_accels(
    state: State<'_, AppState>,
) -> Result<serde_json::Value, String> {
    state.astral.github_accels().await
}

/// 组装更新下载地址：GitHub 直链时自动探测加速节点选最快的拼接。
#[tauri::command(rename = "resolve_update_url")]
pub async fn cmd_resolve_update_url(
    state: State<'_, AppState>,
    download_url: String,
) -> Result<serde_json::Value, String> {
    let update = serde_json::json!({ "downloadUrl": download_url });
    Ok(state.astral.resolve_download_url(&update).await)
}

/// 下载更新包：流式写入 + `update-download-progress` 进度事件 + MD5/大小校验。
/// 完成返回落盘路径；启动安装器走 `run_update_installer`。
/// 加速节点中途劣化（探测时可用、下载时挂）时自动降级原始直链重试一次，
/// 不让更新卡死在垃圾节点上。
#[tauri::command(rename = "download_update_file")]
pub async fn cmd_download_update_file(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    url: String,
    md5: Option<String>,
    file_size: Option<i64>,
) -> Result<String, String> {
    let http_client = state.astral.http();
    // 安装包会被本机执行，所以先审"从哪下"：协议、是否公网、明文链路是否可以接受
    //（后端给了 MD5 或目标是自有 CDN 才允许明文 —— 见 net_guard 的规则说明）
    let has_hash = md5.as_deref().is_some_and(|s| !s.trim().is_empty());
    let checked = crate::net_guard::ensure_installer_url(&url, has_hash)?;
    let result =
        crate::astral::AstralClient::download_update_file(&http_client, checked.as_str(), &app)
            .await;
    let (path, final_url) = match result {
        Ok(p) => (p, checked),
        Err(first_err) => {
            // 加速链接失败且原始 GitHub 链接和它不同 → 降级直链重试
            //（拼前缀的链接失败几乎都是加速节点劣化；直链本身失败时重试同样没坏处）
            let original_raw = crate::astral::AstralClient::strip_accel_prefix(&url);
            if original_raw != url {
                let original = crate::net_guard::ensure_installer_url(&original_raw, has_hash)?;
                log::warn!("[update] 加速下载失败（{first_err}），降级原始直链重试");
                let p = crate::astral::AstralClient::download_update_file(
                    &http_client,
                    original.as_str(),
                    &app,
                )
                .await
                .map_err(|e| format!("加速链接与原始直链均失败：{e} / {first_err}"))?;
                (p, original)
            } else {
                return Err(first_err);
            }
        }
    };
    // 校验是同步文件 IO（MD5 流式读 + ed25519 整读进内存）：几十 MB 的包直接跑在
    // async worker 上会把 worker 占住到校验结束，与下载侧的 spawn_blocking 纪律
    // 对齐，一并搬到阻塞池
    let verify_path = path.clone();
    tauri::async_runtime::spawn_blocking(move || {
        crate::astral::AstralClient::verify_update_file(&verify_path, md5.as_deref(), file_size)
    })
    .await
    .map_err(|e| format!("校验任务异常: {e}"))??;
    // ed25519 签名校验：MD5 只能防传输损坏，防不了分发链路被掉包。签名文件与
    // 安装包同址（URL + ".sig"）；缺 .sig / 验签失败都拒绝安装（否则攻击者
    // 换掉安装包再删掉 .sig 就绕过了）。
    let sig_url = format!("{}.sig", final_url);
    let sig = match crate::astral::AstralClient::fetch_update_signature(&http_client, &sig_url)
        .await
    {
        Ok(s) => s,
        Err(e) => {
            // .sig 与安装包同源：加速域名对签名文件不可达时降级原始直链再试一次
            let original_raw = crate::astral::AstralClient::strip_accel_prefix(final_url.as_str());
            if original_raw != final_url.as_str() {
                crate::astral::AstralClient::fetch_update_signature(
                    &http_client,
                    &format!("{}.sig", original_raw),
                )
                .await
                .map_err(|e2| format!("签名校验不可用：{e} / {e2}"))?
            } else {
                return Err(format!("签名校验不可用：{e}"));
            }
        }
    };
    // ed25519 需要整包在内存里验（ring 不支持流式），同样走阻塞池（理由见上）
    let sig_path = path.clone();
    tauri::async_runtime::spawn_blocking(move || {
        crate::astral::AstralClient::verify_installer_signature(&sig_path, &sig)
    })
    .await
    .map_err(|e| format!("校验任务异常: {e}"))??;
    crate::astral::mark_installer_signature_verified();
    log::info!("[update] 安装包 ed25519 签名校验通过");
    Ok(path.to_string_lossy().to_string())
}

/// 运行已下载的更新安装器，并随后退出本应用（让安装器接管覆盖安装）。
///
/// 关键点：
/// - 传 `/UPDATE`：Tauri 的 NSIS 安装器识别到该参数后跳过「维护页」，
///   不再默认走「先卸载再安装」，而是就地覆盖（安装目录由安装器自己从注册表恢复）。
///   不加这个参数时，升级会停在“建议先卸载当前版本”的选项页。
/// - 启动后延时退出：安装器会检测 `quietmusic.exe` 是否在运行，运行中就弹
///   「Click OK to kill it」；同时运行中的 exe 会锁住自己要覆盖的文件。
///   延时是为了让前端先把「正在退出」渲染出来，再走正常退出流程（含托盘/清理）。
#[cfg(target_os = "windows")]
#[tauri::command(rename = "run_update_installer")]
pub async fn cmd_run_update_installer(app: tauri::AppHandle, path: String) -> Result<(), String> {
    use std::os::windows::process::CommandExt;
    // CREATE_NO_WINDOW：不闪控制台
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    // 只执行"本次进程内通过了 ed25519 签名校验"的安装包：标记由
    // download_update_file 校验通过后置位，重启归零（重新下载才可能再置位）
    if !crate::astral::installer_signature_verified() {
        return Err("安装包未通过签名校验，请重新走应用内更新流程下载".to_string());
    }
    // 只允许执行"我们自己刚下载到固定路径"的那个安装包。
    // path 虽然来自前端的 download_update_file 返回值，但命令入口不能假设调用方诚实：
    // 命令一旦能执行任意路径 + 传参，就等于把"启动本机任意程序"开放出去
    //（这也是 ipc_guard 里必须把本命令挡在音源引擎窗口之外的原因）。
    let expected = crate::astral::update_installer_path();
    let got = std::fs::canonicalize(&path).map_err(|e| format!("安装包路径无效（{path}）：{e}"))?;
    let want = std::fs::canonicalize(&expected)
        .map_err(|e| format!("更新临时目录里没有安装包（{}）：{e}", expected.display()))?;
    if got != want {
        return Err(format!("拒绝执行非更新安装包：{}", got.display()));
    }
    // 直接 spawn 安装器。不能走 `cmd /C start`：实测 start 会把 `/UPDATE`
    // 当成自己的路径参数吞掉（转成 `E:/Git/UPDATE`），安装器收不到就
    // 走全新安装流程（「先卸载再安装」维护页）。
    std::process::Command::new(&got)
        .arg("/UPDATE")
        .creation_flags(CREATE_NO_WINDOW)
        .spawn()
        .map_err(|e| format!("启动安装器失败: {e}"))?;

    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(900));
        app.exit(0);
    });
    Ok(())
}

/// 非 Windows（Linux/macOS）：应用内自装安装器是 NSIS `.exe` 专用的
/// （`/UPDATE` 静默覆盖 + CREATE_NO_WINDOW）。Linux/macOS 的更新策略是
/// 浏览器下载（AppImage/deb/dmg 手动覆盖），不走本命令。
#[cfg(not(target_os = "windows"))]
#[tauri::command(rename = "run_update_installer")]
pub async fn cmd_run_update_installer(_app: tauri::AppHandle, _path: String) -> Result<(), String> {
    Err("当前平台不支持应用内自动安装，请从下载页手动更新".to_string())
}

/// 用系统默认浏览器打开链接（更新页 browserUrl 兜底）。
///
/// 原来走 `cmd /C start "" <url>`：URL 是被**拼进命令行**的，`&`、`^`、引号都能
/// 变成第二条命令（命令注入）。改用 `ShellExecuteW` 直接调 ShellExecute，
/// 不经过任何 shell；同时把协议收敛到 http/https（挡掉 `file:` / 自定义协议）。
/// 非 Windows 走 `xdg-open` / `open`，argv 传参同样不经过 shell，无注入面。
#[tauri::command(rename = "run_update_browser")]
pub async fn cmd_run_update_browser(url: String) -> Result<(), String> {
    let target = crate::net_guard::ensure_http_url(&url)?;
    #[cfg(target_os = "windows")]
    {
        use windows::core::{HSTRING, PCWSTR};
        use windows::Win32::UI::Shell::ShellExecuteW;
        use windows::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

        let op = HSTRING::from("open");
        let file = HSTRING::from(target.as_str());
        // SAFETY: 两个 PCWSTR 都在本调用期间有效（HSTRING 是自有缓冲），
        // ShellExecuteW 只在调用内读取它们，不保留引用。
        let ret = unsafe {
            ShellExecuteW(
                None,
                &op,
                &file,
                PCWSTR::null(),
                PCWSTR::null(),
                SW_SHOWNORMAL,
            )
        };
        // 该 API 的约定：返回值 <= 32 表示失败（32 以后的整数才是成功句柄）
        if ret.0 as isize <= 32 {
            return Err(format!(
                "打开浏览器失败（ShellExecuteW 返回 {}）",
                ret.0 as isize
            ));
        }
        Ok(())
    }
    #[cfg(not(target_os = "windows"))]
    {
        #[cfg(target_os = "macos")]
        let program = "open";
        #[cfg(target_os = "macos")]
        let open_fail = "open 命令失败";
        #[cfg(not(any(target_os = "macos", target_os = "windows")))]
        let program = "xdg-open";
        #[cfg(not(any(target_os = "macos", target_os = "windows")))]
        let open_fail = "xdg-open 命令失败（桌面环境可能未安装 xdg-utils）";
        // 必须显式转成 &str：`Url` 只实现了 `AsRef<str>`，不实现 `AsRef<OsStr>`，
        // 直接 `.arg(&target)` 在 Linux/macOS 上是 E0277 编译错误（Windows 分支
        // 因为整块被 cfg 掉，本地编译发现不了）。
        std::process::Command::new(program)
            .arg(target.as_str())
            .spawn()
            .map(|_| ())
            .map_err(|e| format!("打开浏览器失败（{open_fail}）：{e}"))
    }
}

#[tauri::command(rename = "astral_active_messages")]
pub async fn cmd_astral_active_messages(
    state: State<'_, AppState>,
    version_code: Option<i64>,
) -> Result<serde_json::Value, String> {
    let code = version_code.unwrap_or_else(crate::astral::version_code);
    state.astral.active_messages(code).await
}

#[tauri::command(rename = "astral_message_center")]
pub async fn cmd_astral_message_center(
    state: State<'_, AppState>,
) -> Result<serde_json::Value, String> {
    state.astral.message_center().await
}

#[tauri::command(rename = "astral_unread_count")]
pub async fn cmd_astral_unread_count(
    state: State<'_, AppState>,
) -> Result<serde_json::Value, String> {
    state.astral.unread_count().await
}

#[tauri::command(rename = "astral_ack_messages")]
pub async fn cmd_astral_ack_messages(
    state: State<'_, AppState>,
    ids: Vec<i64>,
) -> Result<serde_json::Value, String> {
    state.astral.ack_messages(&ids).await
}

/// 匿名批量统计上报；失败时前端/调用方负责进入本地队列重试（§15.4）
#[tauri::command(rename = "astral_report_stats")]
pub async fn cmd_astral_report_stats(
    state: State<'_, AppState>,
    events: Vec<serde_json::Value>,
) -> Result<(), String> {
    state.astral.report_stats(events).await
}

#[tauri::command(rename = "astral_submit_feedback")]
pub async fn cmd_astral_submit_feedback(
    state: State<'_, AppState>,
    kind: String,
    title: String,
    content: String,
    contact: String,
) -> Result<serde_json::Value, String> {
    state
        .astral
        .submit_feedback(&kind, &title, &content, &contact)
        .await
}

#[tauri::command(rename = "astral_my_feedback")]
pub async fn cmd_astral_my_feedback(
    state: State<'_, AppState>,
    page_num: i64,
    page_size: i64,
) -> Result<serde_json::Value, String> {
    state.astral.my_feedback(page_num, page_size).await
}

#[tauri::command(rename = "astral_public_feedback")]
pub async fn cmd_astral_public_feedback(
    state: State<'_, AppState>,
    page_num: i64,
    page_size: i64,
) -> Result<serde_json::Value, String> {
    state.astral.public_feedback(page_num, page_size).await
}

#[tauri::command(rename = "astral_feedback_detail")]
pub async fn cmd_astral_feedback_detail(
    state: State<'_, AppState>,
    id: i64,
) -> Result<serde_json::Value, String> {
    state.astral.feedback_detail(id).await
}

#[tauri::command(rename = "astral_feedback_replies")]
pub async fn cmd_astral_feedback_replies(
    state: State<'_, AppState>,
    id: i64,
) -> Result<serde_json::Value, String> {
    state.astral.feedback_replies(id).await
}

#[tauri::command(rename = "astral_reply_feedback")]
pub async fn cmd_astral_reply_feedback(
    state: State<'_, AppState>,
    feedback_id: i64,
    content: String,
) -> Result<serde_json::Value, String> {
    state.astral.reply_feedback(feedback_id, &content).await
}

// ---------- AI 助手（与 qt-uniappx 同一套 App 端契约） ----------
//
// 前端不能直连后端（CSP 只允许 self/ipc），每个接口都要一个命令转一手。

#[tauri::command(rename = "astral_ai_agents")]
pub async fn cmd_astral_ai_agents(state: State<'_, AppState>) -> Result<serde_json::Value, String> {
    state.astral.ai_agents().await
}

#[tauri::command(rename = "astral_ai_capabilities")]
pub async fn cmd_astral_ai_capabilities(
    state: State<'_, AppState>,
    agent_code: String,
) -> Result<serde_json::Value, String> {
    state.astral.ai_capabilities(&agent_code).await
}

#[tauri::command(rename = "astral_ai_conversations")]
pub async fn cmd_astral_ai_conversations(
    state: State<'_, AppState>,
    agent_code: String,
) -> Result<serde_json::Value, String> {
    state.astral.ai_conversations(&agent_code).await
}

#[tauri::command(rename = "astral_ai_create_conversation")]
pub async fn cmd_astral_ai_create_conversation(
    state: State<'_, AppState>,
    agent_code: String,
    title: String,
) -> Result<serde_json::Value, String> {
    state
        .astral
        .ai_create_conversation(&agent_code, &title)
        .await
}

#[tauri::command(rename = "astral_ai_conversation")]
pub async fn cmd_astral_ai_conversation(
    state: State<'_, AppState>,
    id: i64,
) -> Result<serde_json::Value, String> {
    state.astral.ai_conversation(id).await
}

#[tauri::command(rename = "astral_ai_delete_conversation")]
pub async fn cmd_astral_ai_delete_conversation(
    state: State<'_, AppState>,
    id: i64,
) -> Result<serde_json::Value, String> {
    state.astral.ai_delete_conversation(id).await
}

#[tauri::command(rename = "astral_ai_messages")]
pub async fn cmd_astral_ai_messages(
    state: State<'_, AppState>,
    conversation_id: i64,
    before_id: Option<i64>,
    limit: Option<i64>,
) -> Result<serde_json::Value, String> {
    state
        .astral
        .ai_messages(conversation_id, before_id, limit)
        .await
}

#[tauri::command(rename = "astral_ai_send_message")]
pub async fn cmd_astral_ai_send_message(
    state: State<'_, AppState>,
    conversation_id: i64,
    content: String,
    context: serde_json::Value,
    idempotency_key: String,
) -> Result<serde_json::Value, String> {
    state
        .astral
        .ai_send_message(conversation_id, &content, context, &idempotency_key)
        .await
}

#[tauri::command(rename = "astral_ai_events")]
pub async fn cmd_astral_ai_events(
    state: State<'_, AppState>,
    request_id: i64,
    after: i64,
    limit: i64,
) -> Result<serde_json::Value, String> {
    state.astral.ai_events(request_id, after, limit).await
}

#[tauri::command(rename = "astral_ai_cancel_request")]
pub async fn cmd_astral_ai_cancel_request(
    state: State<'_, AppState>,
    request_id: i64,
    reason: String,
) -> Result<serde_json::Value, String> {
    state.astral.ai_cancel_request(request_id, &reason).await
}

#[tauri::command(rename = "astral_ai_feedback")]
pub async fn cmd_astral_ai_feedback(
    state: State<'_, AppState>,
    message_id: i64,
    feedback_type: String,
    reason_code: String,
    comment: String,
) -> Result<serde_json::Value, String> {
    state
        .astral
        .ai_feedback(message_id, &feedback_type, &reason_code, &comment)
        .await
}

#[tauri::command(rename = "astral_ai_execute_action")]
pub async fn cmd_astral_ai_execute_action(
    state: State<'_, AppState>,
    action_id: String,
    action_type: String,
    success: bool,
    message: String,
) -> Result<serde_json::Value, String> {
    state
        .astral
        .ai_execute_action(&action_id, &action_type, success, &message)
        .await
}

#[tauri::command(rename = "astral_recommend_listens_batch")]
pub async fn cmd_astral_recommend_listens_batch(
    state: State<'_, AppState>,
    batch: serde_json::Value,
) -> Result<serde_json::Value, String> {
    state.astral.recommend_listens_batch(batch).await
}

#[tauri::command(rename = "astral_recommend_anonymous_listens_batch")]
pub async fn cmd_astral_recommend_anonymous_listens_batch(
    state: State<'_, AppState>,
    batch: serde_json::Value,
) -> Result<serde_json::Value, String> {
    state.astral.recommend_anonymous_listens_batch(batch).await
}

// Uses the same authenticated transport as uploads; no history API is exposed.
#[tauri::command(rename = "astral_recommend_feature_status")]
pub async fn cmd_astral_recommend_feature_status(
    state: State<'_, AppState>,
    body: serde_json::Value,
) -> Result<serde_json::Value, String> {
    state.astral.recommend_feature_status(body).await
}

#[tauri::command(rename = "astral_recommend_daily")]
pub async fn cmd_astral_recommend_daily(
    state: State<'_, AppState>,
    platforms: Option<Vec<String>>,
    limit: Option<i64>,
    taste: Option<String>,
) -> Result<serde_json::Value, String> {
    let list = platforms.unwrap_or_default();
    state
        .astral
        .recommend_daily(&list, limit, taste.as_deref())
        .await
}

#[tauri::command(rename = "astral_recommend_fm")]
pub async fn cmd_astral_recommend_fm(
    state: State<'_, AppState>,
    body: serde_json::Value,
) -> Result<serde_json::Value, String> {
    state.astral.recommend_fm(body).await
}

#[tauri::command(rename = "astral_recommend_preference")]
pub async fn cmd_astral_recommend_preference(
    state: State<'_, AppState>,
    platform: String,
    track_id: String,
    value: String,
) -> Result<serde_json::Value, String> {
    state
        .astral
        .recommend_preference(&platform, &track_id, &value)
        .await
}

/// 当前版本（§15.7 单一真值：Cargo 包版本派生，前端不手写）
#[tauri::command(rename = "get_app_version")]
pub async fn cmd_get_app_version() -> std::collections::HashMap<String, serde_json::Value> {
    let mut map = std::collections::HashMap::new();
    map.insert(
        "versionName".to_string(),
        serde_json::json!(crate::astral::version_name()),
    );
    map.insert(
        "versionCode".to_string(),
        serde_json::json!(crate::astral::version_code()),
    );
    map
}

// ---------- 数据目录 / 便携模式（DESIGN §8.2） ----------

/// 数据目录快照：设置页「关于 → 数据目录」与诊断包（B8）共用。
///
/// 只读、不含隐私（都是本机路径），因此不需要脱敏。
#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppPathsView {
    /// 是否便携模式（exe 同目录有 `portable.txt`，或 `QUIETMUSIC_PORTABLE=1`）
    pub portable: bool,
    /// 数据根：库（`data/music.db`）、平台插件（`source-plugins/`）、歌单封面都在其下
    pub data_root: String,
    /// 播放缓存根
    pub cache_root: String,
    /// 日志目录（文件日志没启用时给默认落点，界面不留空）
    pub logs_root: String,
}

#[tauri::command(rename = "get_app_paths")]
pub async fn cmd_get_app_paths(app: tauri::AppHandle) -> AppPathsView {
    let show = |p: std::path::PathBuf| p.to_string_lossy().to_string();
    AppPathsView {
        portable: crate::app_paths::is_portable(),
        data_root: show(crate::app_paths::data_root(&app)),
        cache_root: show(crate::app_paths::cache_root(&app)),
        logs_root: crate::file_logger::effective_dir()
            .or_else(crate::app_paths::logs_root_from_env)
            .map(show)
            .unwrap_or_default(),
    }
}

// ---------- URI scheme（B4，DESIGN §4.13） ----------

/// `quietmusic://` 注册状态：设置页「通用 → 链接唤起」回显用。
#[tauri::command(rename = "get_uri_scheme_state")]
pub async fn cmd_get_uri_scheme_state() -> Result<crate::uri_scheme::UriSchemeState, String> {
    crate::uri_scheme::state()
}

/// 注册 `quietmusic://`（只写 HKCU，无需管理员），返回注册后的状态。
#[tauri::command(rename = "register_uri_scheme")]
pub async fn cmd_register_uri_scheme() -> Result<crate::uri_scheme::UriSchemeState, String> {
    crate::uri_scheme::register()
}

/// 取消注册：删掉 `HKCU\Software\Classes\quietmusic` 整棵子树。
#[tauri::command(rename = "unregister_uri_scheme")]
pub async fn cmd_unregister_uri_scheme() -> Result<crate::uri_scheme::UriSchemeState, String> {
    crate::uri_scheme::unregister()
}

// ---------- 诊断包（B8，DESIGN §18） ----------

/// 诊断包（B8）：日志 + 脱敏配置 + 数据库版本 + 设备信息，打包成 stored zip。
#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiagnosticBundleView {
    /// 建议文件名（前端拿去调「另存为」的默认名）
    pub file_name: String,
    /// zip 的 base64（不含 `data:` 前缀，直接喂 `saveBinaryFile`）
    pub base64: String,
    /// 条目数（含 README / summary / settings）
    pub files: usize,
    /// 字节数
    pub bytes: usize,
}

/// 打包诊断包。落盘交给前端（先让用户选路径，再 `save_binary_file`），
/// 这样后端只负责「打包」这一件事，不会在用户没同意时往磁盘写文件。
#[tauri::command(rename = "build_diagnostics")]
pub async fn cmd_build_diagnostics(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
) -> Result<DiagnosticBundleView, String> {
    let db = state.db.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let bundle = crate::diagnostics::build(&app, db.as_deref())?;
        use base64::Engine as _;
        Ok(DiagnosticBundleView {
            file_name: bundle.file_name,
            base64: base64::engine::general_purpose::STANDARD.encode(&bundle.bytes),
            files: bundle.files,
            bytes: bundle.bytes.len(),
        })
    })
    .await
    .map_err(|e| format!("诊断包任务失败: {e}"))?
}

// ---------- 桌面歌词窗口（DESIGN §4.2 / §10 / §11.7） ----------

#[tauri::command(rename = "show_desktop_lyric")]
pub async fn cmd_show_desktop_lyric(
    app: tauri::AppHandle,
) -> Result<crate::lyric_window::LyricWindowState, String> {
    crate::lyric_window::show(&app)
}

#[tauri::command(rename = "hide_desktop_lyric")]
pub async fn cmd_hide_desktop_lyric(
    app: tauri::AppHandle,
) -> Result<crate::lyric_window::LyricWindowState, String> {
    crate::lyric_window::hide(&app)
}

#[tauri::command(rename = "get_desktop_lyric_state")]
pub async fn cmd_get_desktop_lyric_state(
    app: tauri::AppHandle,
) -> Result<crate::lyric_window::LyricWindowState, String> {
    Ok(crate::lyric_window::get_state(&app))
}

#[tauri::command(rename = "set_desktop_lyric_locked")]
pub async fn cmd_set_desktop_lyric_locked(
    app: tauri::AppHandle,
    locked: bool,
) -> Result<crate::lyric_window::LyricWindowState, String> {
    crate::lyric_window::set_locked(&app, locked)
}

#[tauri::command(rename = "set_desktop_lyric_style")]
pub async fn cmd_set_desktop_lyric_style(
    app: tauri::AppHandle,
    patch: serde_json::Value,
) -> Result<crate::lyric_window::LyricWindowState, String> {
    crate::lyric_window::set_style(&app, patch)
}

#[tauri::command(rename = "set_desktop_lyric_bounds")]
pub async fn cmd_set_desktop_lyric_bounds(
    app: tauri::AppHandle,
    x: i32,
    y: i32,
    width: u32,
    height: u32,
) -> Result<crate::lyric_window::LyricWindowState, String> {
    crate::lyric_window::set_bounds(&app, x, y, width, height)
}

#[tauri::command(rename = "reset_desktop_lyric")]
pub async fn cmd_reset_desktop_lyric(
    app: tauri::AppHandle,
) -> Result<crate::lyric_window::LyricWindowState, String> {
    crate::lyric_window::reset(&app)
}

/// 歌词工具条「打开歌词设置」：唤起主窗口并跳到桌面歌词设置页
#[tauri::command(rename = "open_lyric_settings")]
pub async fn cmd_open_lyric_settings(app: tauri::AppHandle) -> Result<(), String> {
    crate::lyric_window::open_main_settings(&app);
    Ok(())
}

// ---------- 歌词偏移与歌词落库（lyric_settings / lyrics 表） ----------
//
// 背景：两张表在 V11 就建好了，但此前全库零读写——歌词正文只活在前端进程内 LRU，
// 退出即丢；歌词快慢不同步也没有任何可调入口（lx-music-desktop 有 `offset`，
// LX 还在 `lyric` 表里落库）。这里补齐读写两端。
//
// 键口径：`trackId` = `platform:原始id`，与 `db::store::db_track_id()` 一致；
// 前端自己拼这个串（已有同样的拼法在播放页与桌面歌词窗口的 trackKey 里）。

/// 读逐曲目歌词偏移（毫秒）。没设过 / 曲目未入库都返回 0（= 不偏移）。
#[tauri::command(rename = "get_lyric_offset")]
pub async fn cmd_get_lyric_offset(
    state: State<'_, AppState>,
    track_id: String,
) -> Result<i64, String> {
    let Some(db) = state.db.clone() else {
        return Ok(0);
    };
    tauri::async_runtime::spawn_blocking(move || {
        db.with(|conn| crate::db::store::get_lyric_offset(conn, &track_id))
    })
    .await
    .map_err(|e| format!("读取歌词偏移失败: {e}"))?
}

/// 写逐曲目歌词偏移（毫秒）。Rust 侧夹紧到 ±10s（`MAX_OFFSET_MS`）。
#[tauri::command(rename = "set_lyric_offset")]
pub async fn cmd_set_lyric_offset(
    state: State<'_, AppState>,
    track_id: String,
    offset_ms: i64,
) -> Result<(), String> {
    let Some(db) = state.db.clone() else {
        return Ok(());
    };
    tauri::async_runtime::spawn_blocking(move || {
        db.with(|conn| crate::db::store::set_lyric_offset(conn, &track_id, offset_ms))
    })
    .await
    .map_err(|e| format!("保存歌词偏移失败: {e}"))?
}

/// 取词成功后把歌词正文落库（火后不管，失败不影响播放）。
///
/// `source` 记实际取词的音源：换源兜底时是目标源，回读才知道这份词属于哪个版本。
/// `word_by_word` / `romanization` 是 2026-10-06 补上的逐字与罗马音面：wyy/qq/kg 的包
/// 有，bili/kw/migu 的包恒空串，取不到就照写空串（语义见 `db/store/lyrics.rs`）。
/// 参数名用前端口径（`wordByWord` / `romanization`，与平台插件契约 `ContractLyric` 一致），
/// 落库时才映射到 V11 迁移定下的列名 `word_lrc` / `romaji`。
///
/// `manual` = 这份词是不是用户在播放页「搜索歌词」手动挑的。自动取词一律传 `false`
/// —— 见 `db/store/lyrics.rs`：手动标记写了 1 之后，取词链路就不再打源站而是直接
/// 回读它，所以自动链路重新取到词时必须把标记交回 0，否则用户的选择会永久粘住。
#[allow(clippy::too_many_arguments)] // 参数与前端 invoke 键 1:1，收敛成结构体会改 IPC 契约
#[tauri::command(rename = "save_lyric")]
pub async fn cmd_save_lyric(
    state: State<'_, AppState>,
    track_id: String,
    lrc: String,
    word_by_word: String,
    translation: String,
    romanization: String,
    source: String,
    manual: bool,
) -> Result<(), String> {
    let Some(db) = state.db.clone() else {
        return Ok(());
    };
    tauri::async_runtime::spawn_blocking(move || {
        db.with(|conn| {
            crate::db::store::upsert_lyric(
                conn,
                &track_id,
                &lrc,
                &word_by_word,
                &translation,
                &romanization,
                &source,
                manual,
            )
        })
    })
    .await
    .map_err(|e| format!("保存歌词失败: {e}"))?
}

/// 回读已落库的歌词（网络取词失败的兜底）。没落过返回 null。
#[tauri::command(rename = "get_lyric")]
pub async fn cmd_get_lyric(
    state: State<'_, AppState>,
    track_id: String,
) -> Result<Option<crate::db::store::LyricRecord>, String> {
    let Some(db) = state.db.clone() else {
        return Ok(None);
    };
    tauri::async_runtime::spawn_blocking(move || {
        db.with(|conn| crate::db::store::get_lyric(conn, &track_id))
    })
    .await
    .map_err(|e| format!("读取歌词失败: {e}"))?
}

// ---------- 评分（A6，2026-11-01，track_ratings 表） ----------
//
// 五星制，`rating <= 0` = 清除（DELETE，表里只留真正打过分的曲目）。
// 键 = `platform:id`，与 `tracks.id` / `download_files.key` 同口径；刻意不挂
// 外键 —— 评分是用户偏好，曲目被清出曲库后重新扫回来，评分要还在。
//
// 写入不做去抖：一次点击 = 一次 IPC，行内按钮也会乐观更新，失败再回滚。

/// 写入 / 更新 / 清除一首歌的评分（`rating <= 0` = 清除）。
#[tauri::command(rename = "set_track_rating")]
pub async fn cmd_set_track_rating(
    state: State<'_, AppState>,
    key: String,
    rating: i64,
) -> Result<(), String> {
    let Some(db) = state.db.clone() else {
        return Err("数据库未就绪".into());
    };
    tauri::async_runtime::spawn_blocking(move || {
        db.with(|conn| crate::db::store::set_track_rating(conn, &key, rating))
    })
    .await
    .map_err(|e| format!("写入评分失败: {e}"))?
}

/// 批量读取评分（只返回有评分的键；列表页一次取一屏，避免 N 次 IPC）。
#[tauri::command(rename = "get_track_ratings")]
pub async fn cmd_get_track_ratings(
    state: State<'_, AppState>,
    keys: Vec<String>,
) -> Result<HashMap<String, i64>, String> {
    let Some(db) = state.db.clone() else {
        return Ok(HashMap::new());
    };
    tauri::async_runtime::spawn_blocking(move || {
        db.with(|conn| crate::db::store::get_track_ratings(conn, &keys))
    })
    .await
    .map_err(|e| format!("读取评分失败: {e}"))?
}

/// 评分不低于 `minRating` 的曲目键（智能歌单的 `rating >= N`、按星级筛选）。
#[tauri::command(rename = "list_rated_keys")]
pub async fn cmd_list_rated_keys(
    state: State<'_, AppState>,
    min_rating: i64,
) -> Result<Vec<String>, String> {
    let Some(db) = state.db.clone() else {
        return Ok(Vec::new());
    };
    tauri::async_runtime::spawn_blocking(move || {
        db.with(|conn| crate::db::store::rated_keys_at_least(conn, min_rating))
    })
    .await
    .map_err(|e| format!("读取评分列表失败: {e}"))?
}

// ---------- 不喜欢列表（屏蔽规则，dislike_rules 表） ----------
//
// 规则按「歌名 + 歌手」匹配，不按曲目 id —— id 是平台私有的，换源兜底后同一首歌
// 的 id 与 platform 都会变。代价是匹配必须是容许吵闹的那类：详见
// `db/store/dislikes.rs` 的 `normalize_key`（全角折叠 + 去标点 + 剥版本后缀）。
//
// **被用户点播的那首永不被过滤**：规则的语义是「别让它自动出现」，不是「禁止聆听」。

/// 全部屏蔽规则（按最近屏蔽倒序）。
#[tauri::command(rename = "list_dislikes")]
pub async fn cmd_list_dislikes(
    state: State<'_, AppState>,
) -> Result<Vec<crate::db::store::DislikeRule>, String> {
    let Some(db) = state.db.clone() else {
        return Ok(Vec::new());
    };
    tauri::async_runtime::spawn_blocking(move || db.with(crate::db::store::list_dislikes))
        .await
        .map_err(|e| format!("读取屏蔽列表失败: {e}"))?
}

/// 屏蔽一首歌。返回规则 id（设置页逐条删除要用）。
///
/// 写完后推一条 `ReloadDislikes` 给引擎：它在「下一首」里要绕开这首。
#[tauri::command(rename = "add_dislike_song")]
pub async fn cmd_add_dislike_song(state: State<'_, AppState>, track: Track) -> Result<i64, String> {
    let Some(db) = state.db.clone() else {
        return Ok(0);
    };
    let id = tauri::async_runtime::spawn_blocking(move || {
        db.with(|conn| crate::db::store::add_dislike_song(conn, &track))
    })
    .await
    .map_err(|e| format!("屏蔽歌曲失败: {e}"))??;
    state.engine.send(AudioCmd::ReloadDislikes);
    Ok(id)
}

/// 屏蔽某位歌手（传进来的整串会按分隔符拆开，逐词各建一条规则）。
/// 返回新建/命中的**全部**规则 id —— 前端要能一次撤销这一整串歌手。
#[tauri::command(rename = "add_dislike_singer")]
pub async fn cmd_add_dislike_singer(
    state: State<'_, AppState>,
    singer: String,
) -> Result<Vec<i64>, String> {
    let Some(db) = state.db.clone() else {
        return Ok(Vec::new());
    };
    let ids = tauri::async_runtime::spawn_blocking(move || {
        db.with(|conn| crate::db::store::add_dislike_singer(conn, &singer))
    })
    .await
    .map_err(|e| format!("屏蔽歌手失败: {e}"))??;
    state.engine.send(AudioCmd::ReloadDislikes);
    Ok(ids)
}

/// 取消屏蔽某位歌手（按整串拆词逐条删）。返回删掉了几条。
///
/// 与 `add_dislike_singer` 严格互逆：两边都用同一套 split_singers，
/// 所以「屏蔽 A/B/C」之后一次撤销能干净地撤掉三条，不留孤儿规则。
#[tauri::command(rename = "remove_dislike_singer")]
pub async fn cmd_remove_dislike_singer(
    state: State<'_, AppState>,
    singer: String,
) -> Result<usize, String> {
    let Some(db) = state.db.clone() else {
        return Ok(0);
    };
    let removed = tauri::async_runtime::spawn_blocking(move || {
        db.with(|conn| crate::db::store::remove_dislike_singer(conn, &singer))
    })
    .await
    .map_err(|e| format!("取消屏蔽歌手失败: {e}"))??;
    if removed > 0 {
        state.engine.send(AudioCmd::ReloadDislikes);
    }
    Ok(removed)
}

/// 取消屏蔽（按规则 id 逐条删除 —— LX 的 dislike_list 做不到这件事）。
#[tauri::command(rename = "remove_dislike_rule")]
pub async fn cmd_remove_dislike_rule(state: State<'_, AppState>, id: i64) -> Result<bool, String> {
    let Some(db) = state.db.clone() else {
        return Ok(false);
    };
    let removed = tauri::async_runtime::spawn_blocking(move || {
        db.with(|conn| crate::db::store::remove_dislike_rule(conn, id))
    })
    .await
    .map_err(|e| format!("取消屏蔽失败: {e}"))??;
    state.engine.send(AudioCmd::ReloadDislikes);
    Ok(removed)
}

/// 清空全部屏蔽规则。
#[tauri::command(rename = "clear_dislikes")]
pub async fn cmd_clear_dislikes(state: State<'_, AppState>) -> Result<(), String> {
    let Some(db) = state.db.clone() else {
        return Ok(());
    };
    tauri::async_runtime::spawn_blocking(move || {
        db.with(|conn| crate::db::store::clear_dislikes(conn).map(|_| ()))
    })
    .await
    .map_err(|e| format!("清空屏蔽列表失败: {e}"))??;
    state.engine.send(AudioCmd::ReloadDislikes);
    Ok(())
}

/// 批量判定：返回与入参等长的布尔向量，true = 这首被屏蔽了。
///
/// 列表一屏就是上百首，逐行查会把 IPC 通道打满，所以一次传整列表回来。
#[tauri::command(rename = "check_disliked")]
pub async fn cmd_check_disliked(
    state: State<'_, AppState>,
    tracks: Vec<Track>,
) -> Result<Vec<bool>, String> {
    let Some(db) = state.db.clone() else {
        return Ok(vec![false; tracks.len()]);
    };
    tauri::async_runtime::spawn_blocking(move || {
        db.with(|conn| crate::db::store::filter_disliked_flags(conn, &tracks))
    })
    .await
    .map_err(|e| format!("判定屏蔽状态失败: {e}"))?
}

// ---------- 本地音乐库（DESIGN §13） ----------
//
// 约定：本地曲目 `Track.id` = 音频文件绝对路径，`platform = SourceId::Local`。
// 数据库不可用（state.db == None）时一律返回空结果，不 panic。

/// 扫描目录 → 读元数据 → 入库，返回库内全部本地曲目（DESIGN §13.1 / §13.2）。
///
/// 命令层只负责 IPC 参数与事件桥接；目录校验、扫描、分段事务及缺失标记由
/// `library_scan::scan_and_persist` 编排，因此核心逻辑可脱离 Tauri 单测。
#[tauri::command(rename = "scan_library")]
pub async fn cmd_scan_library(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    request: crate::library_scan::ScanLibraryRequest,
) -> Result<Vec<Track>, String> {
    let Some(db) = state.db.clone() else {
        return Err("数据库不可用，无法扫描本地音乐库".to_string());
    };
    tauri::async_runtime::spawn_blocking(move || {
        let result = crate::library_scan::scan_and_persist(&db, &request, |progress| {
            let _ = app.emit(crate::local::EVENT_LIBRARY_SCAN_PROGRESS, progress);
        });
        // 扫描会写入新的 ReplayGain 列：入库后立刻重载内存表，
        // 否则新扫到的增益要等下次启动才生效（A1）。
        if result.is_ok() {
            match db.with(crate::audio::replay_gain::reload) {
                Ok(total) => log::debug!("[fx] 扫描后 ReplayGain 表已刷新：{total} 首"),
                Err(e) => log::warn!("[fx] 扫描后 ReplayGain 表刷新失败: {e}"),
            }
        }
        result
    })
    .await
    .map_err(|error| format!("扫描任务失败: {error}"))?
}

/// 可扫描的盘符根目录（如 `C:\`、`D:\`），供本地曲库「扫描整个磁盘」用。
#[tauri::command(rename = "list_drives")]
pub async fn cmd_list_drives() -> Result<Vec<String>, String> {
    Ok(crate::local::list_drives())
}

/// 读库内已有本地曲目（不扫磁盘）。
#[tauri::command(rename = "get_local_tracks")]
pub async fn cmd_get_local_tracks(state: State<'_, AppState>) -> Result<Vec<Track>, String> {
    let Some(db) = state.db.clone() else {
        return Ok(Vec::new());
    };
    tauri::async_runtime::spawn_blocking(move || db.with(crate::db::store::query_local_tracks))
        .await
        .map_err(|e| format!("读取本地曲目失败: {e}"))?
}

#[tauri::command(rename = "recent_local_tracks")]
pub async fn cmd_recent_local_tracks(state: State<'_, AppState>) -> Result<Vec<Track>, String> {
    let Some(db) = state.db.clone() else {
        return Ok(Vec::new());
    };
    tauri::async_runtime::spawn_blocking(move || db.with(crate::db::store::local::recent_local_tracks))
        .await
        .map_err(|error| format!("读取最近添加失败: {error}"))?
}

#[tauri::command(rename = "current_local_audio_info")]
pub async fn cmd_current_local_audio_info(
    state: State<'_, AppState>,
    id: String,
) -> Result<serde_json::Value, String> {
    use lofty::file::AudioFile;
    let track = state.engine.snapshot().track
        .filter(|track| track.platform.is_local() && track.id == id)
        .ok_or("当前曲目已改变")?;
    tauri::async_runtime::spawn_blocking(move || {
        let path = crate::cue::strip_cue_suffix(&track.id);
        let audio = lofty::probe::Probe::open(path)
            .and_then(|probe| probe.read())
            .map_err(|error| format!("读取音频参数失败: {error}"))?;
        let properties = audio.properties();
        Ok(serde_json::json!({
            "sampleRate": properties.sample_rate(),
            "bitDepth": properties.bit_depth(),
            "channels": properties.channels(),
            "bitrate": properties.audio_bitrate(),
        }))
    }).await.map_err(|error| format!("读取音频参数失败: {error}"))?
}

/// 读本地曲目的文件大小 / 修改时间（供按大小、修改时间排序）。
#[tauri::command(rename = "get_local_track_files")]
pub async fn cmd_get_local_track_files(
    state: State<'_, AppState>,
) -> Result<Vec<crate::db::store::LocalTrackFileMeta>, String> {
    let Some(db) = state.db.clone() else {
        return Ok(Vec::new());
    };
    tauri::async_runtime::spawn_blocking(move || db.with(crate::db::store::query_local_track_files))
        .await
        .map_err(|e| format!("读取本地曲目文件属性失败: {e}"))?
}

#[tauri::command(rename = "relink_missing_file")]
pub async fn cmd_relink_missing_file(
    state: State<'_, AppState>,
    from: String,
    to: String,
    allow_legacy: Option<bool>,
) -> Result<bool, String> {
    let db = state.db.clone().ok_or("曲库不可用")?;
    tauri::async_runtime::spawn_blocking(move || {
        let path = std::path::Path::new(&to);
        let physical = crate::cue::strip_cue_suffix(&from);
        let original = std::path::Path::new(physical);
        let cue = physical != from;
        if !path.is_absolute() || !path.is_file() || cue != crate::cue::is_cue_file(path)
            || (!cue && !crate::local::is_audio_file(path)) {
            return Err("请选择对应的原音频或 CUE 文件".to_string());
        }
        if original.try_exists().map_err(|error| format!("无法检查原文件: {error}"))? {
            return Err("原音频仍存在，请重新扫描".to_string());
        }
        let (mut rows, _) = crate::local::scan_files(&[to]);
        let extension = original.extension().and_then(|value| value.to_str()).unwrap_or_default();
        rows.retain(|row| row.format.eq_ignore_ascii_case(extension));
        db.with(|conn| crate::db::store::local::relink_missing_file(conn, &from, &rows, allow_legacy.unwrap_or(false)))?
            .ok_or_else(|| "目标已入库、音频指纹或分轨信息不匹配，未修改曲库".to_string())
    }).await.map_err(|error| format!("重新定位失败: {error}"))?
}

/// 读缺失的本地曲目（扫描后文件已不在的记录），供本地曲库「体检」用。
#[tauri::command(rename = "get_missing_local_tracks")]
pub async fn cmd_get_missing_local_tracks(
    state: State<'_, AppState>,
) -> Result<Vec<Track>, String> {
    let Some(db) = state.db.clone() else {
        return Ok(Vec::new());
    };
    tauri::async_runtime::spawn_blocking(move || {
        db.with(crate::db::store::query_missing_local_tracks)
    })
    .await
    .map_err(|e| format!("读取缺失曲目失败: {e}"))?
}

/// 清理所有缺失的本地记录（连带级联删除关联行），返回删除条数。
#[tauri::command(rename = "purge_missing_local_tracks")]
pub async fn cmd_purge_missing_local_tracks(state: State<'_, AppState>) -> Result<usize, String> {
    let Some(db) = state.db.clone() else {
        return Ok(0);
    };
    tauri::async_runtime::spawn_blocking(move || {
        db.with(crate::db::store::purge_missing_local_tracks)
    })
    .await
    .map_err(|e| format!("清理缺失曲目失败: {e}"))?
}

/// 读本地音频的内嵌封面，返回 data URL（没有封面返回 None）。
#[tauri::command(rename = "get_local_cover")]
pub async fn cmd_get_local_cover(path: String) -> Result<Option<String>, String> {
    use base64::Engine as _;
    tauri::async_runtime::spawn_blocking(move || {
        crate::local::read_cover(std::path::Path::new(crate::cue::strip_cue_suffix(&path))).map(
            |(mime, bytes)| {
                format!(
                    "data:{mime};base64,{}",
                    base64::engine::general_purpose::STANDARD.encode(bytes)
                )
            },
        )
    })
    .await
    .map_err(|e| format!("读取封面失败: {e}"))
}

/// 本地歌词的 IPC 形状（前端 `LocalLyric`）。
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalLyricDto {
    pub lrc: String,
    /// `local-lrc`（同名 .lrc 旁挂文件）/ `local-tag`（内嵌标签）
    pub source: String,
    /// `.lrc` 文件路径；内嵌歌词为 None
    pub path: Option<String>,
}

/// 读本地音频自带的歌词：同名 `.lrc` 优先，其次内嵌标签（没有则返回 None）。
///
/// 扫描时已经落过一次库（`library_scan::persist_local_lyrics`），这条命令服务扫描之外的
/// 三种情况：拖进来还没入库的文件、扫描之后才放进来的 `.lrc`、以及用户改了 `.lrc` 内容。
/// 与 `get_local_cover` 同一套路：纯读盘，不碰数据库。
#[tauri::command(rename = "read_local_lyric")]
pub async fn cmd_read_local_lyric(
    window: tauri::WebviewWindow,
    state: State<'_, AppState>,
    path: String,
) -> Result<Option<LocalLyricDto>, String> {
    // 子轨时间轴从零开始；整轨旁挂/内嵌歌词尚未分割，不能直接复用。
    if crate::cue::strip_cue_suffix(&path) != path {
        return Ok(None);
    }
    let trusted = if window.label() == crate::lyric_window::LYRIC_WINDOW_LABEL {
        let track = state
            .engine
            .snapshot()
            .track
            .ok_or_else(|| crate::lyric_access::LyricAccessError::NoCurrentTrack.to_string())?;
        if crate::cue::strip_cue_suffix(&track.id) != track.id {
            return Ok(None);
        }
        let hit = resolve_track_local_file(&state, &track)
            .await
            .ok_or_else(|| {
                crate::lyric_access::LyricAccessError::TrustedAudioUnavailable.to_string()
            })?;
        crate::lyric_access::authorized_track(state.engine.snapshot().track.as_ref(), &track)
            .map_err(|error| error.to_string())?;
        Some(hit.path)
    } else {
        None
    };
    tauri::async_runtime::spawn_blocking(move || {
        let found = match trusted {
            Some(trusted) => {
                let audio = crate::lyric_access::authorized_audio(
                    std::path::Path::new(&trusted),
                    std::path::Path::new(&path),
                )
                .map_err(|error| error.to_string())?;
                let sidecar = crate::local::find_lrc_sidecar(&audio)
                    .map(|sidecar| crate::lyric_access::authorized_sidecar(&audio, &sidecar))
                    .transpose()
                    .map_err(|error| error.to_string())?;
                // 只读取已检查的实际侧挂路径，不能再次 find 选出另一个文件。
                crate::local::read_authorized_sidecar(&audio, sidecar.as_deref())
            }
            None => crate::local::read_local_lyric(std::path::Path::new(&path)),
        };
        Ok::<_, String>(found.map(|found| LocalLyricDto {
            lrc: found.text,
            source: found.source.to_owned(),
            path: found.path,
        }))
    })
    .await
    .map_err(|e| format!("读取本地歌词失败: {e}"))?
}

/// 「外部打开」的结果：可直接入队播放的曲目 + 没能打开的入参。
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenedLocalPaths {
    pub tracks: Vec<Track>,
    /// 被跳过的入参（不存在 / 扩展名不支持 / 文件夹里没有音频），供前端提示
    pub skipped: Vec<String>,
}

/// 打开外部传入的本地文件与文件夹：拖拽入窗、命令行参数、第二实例转发三条路径共用。
///
/// 为什么顺手入库（而不是造一条「临时播放」链路）：本地曲目的歌词、封面、播放进度、
/// 播放历史、统计都以 `tracks` 行为锚点（`id = local:<路径>`）。不入库的话，拖进来的
/// 那首歌会出现「没有封面、歌词、听完不进历史」的怪状态，而它明明和库里那首是同一个
/// 文件。入库走的是与扫描完全相同的一段代码，所以重复拖入只是更新同一行。
///
/// 注意这里**不碰** `scan_dirs`：用户拖一个文件不等于「把这个文件夹纳入音乐库」，
/// 那是扫描目录页的动作。因此该曲目会出现在本地曲库里，但不会被后续扫描标成缺失。
#[tauri::command(rename = "open_local_paths")]
pub async fn cmd_open_local_paths(
    state: State<'_, AppState>,
    paths: Vec<String>,
) -> Result<OpenedLocalPaths, String> {
    if paths.is_empty() {
        return Ok(OpenedLocalPaths {
            tracks: Vec::new(),
            skipped: Vec::new(),
        });
    }
    // 扫描要读标签 / 试解码，放 blocking 线程；与 cmd_scan_library 同一取舍
    let (rows, skipped) =
        tauri::async_runtime::spawn_blocking(move || crate::local::scan_files(&paths))
            .await
            .map_err(|e| format!("打开本地文件失败: {e}"))?;

    let tracks: Vec<Track> = rows
        .iter()
        .map(|row| Track {
            id: row.id.clone(),
            platform: crate::provider::types::SourceId::local(),
            title: row.title.clone(),
            singer: row.singer.clone(),
            album: row.album.clone(),
            pic_url: String::new(),
            duration: row.duration_ms as f64 / 1000.0,
            recording: Default::default(),
            music_id: None,
            start_ms: row.start_ms,
            end_ms: row.end_ms,
        })
        .collect();

    if let (Some(db), false) = (state.db.clone(), rows.is_empty()) {
        // 入库失败不该让「拖进去播不了」——用户要的动作是播放，入库只是附带
        let result = tauri::async_runtime::spawn_blocking(move || {
            let lyrics = crate::library_scan::collect_local_lyrics(&rows, &mut crate::local::ScanLyrics::default());
            db.with(|conn| {
                crate::db::store::upsert_local_tracks(conn, &rows)?;
                crate::db::store::reconcile_local_cue_tracks(conn, &rows)?;
                let written = crate::library_scan::persist_local_lyrics(conn, &lyrics);
                if written > 0 {
                    log::info!("[local] 外部打开：本地歌词入库 {written} 条");
                }
                Ok::<(), rusqlite::Error>(())
            })
        })
        .await;
        if let Ok(Err(err)) = result {
            log::warn!("[local] 外部打开入库失败（仍继续播放）: {err}");
        }
    }

    Ok(OpenedLocalPaths { tracks, skipped })
}

/// 取走「外部打开」待处理队列（命令行参数 / 第二实例转发攒下的路径）。
///
/// 前端在收到 `open-local-paths` 事件时、以及主窗口挂载时各取一次；取空是原子的，
/// 所以两条触发路径不会把同一批文件播两遍（见 `crate::external_open` 模块注释）。
#[tauri::command(rename = "take_pending_open_paths")]
pub fn cmd_take_pending_open_paths() -> Vec<String> {
    crate::external_open::take()
}

/// 扫描目录清单（scan_dirs 表）。
#[tauri::command(rename = "get_scan_dirs")]
pub async fn cmd_get_scan_dirs(state: State<'_, AppState>) -> Result<Vec<String>, String> {
    let Some(db) = state.db.clone() else {
        return Ok(Vec::new());
    };
    tauri::async_runtime::spawn_blocking(move || db.with(crate::db::store::list_scan_dirs))
        .await
        .map_err(|e| format!("读取扫描目录失败: {e}"))?
}

/// 添加扫描目录（已存在则幂等刷新 last_scan_at）。
#[tauri::command(rename = "add_scan_dir")]
pub async fn cmd_add_scan_dir(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    path: String,
) -> Result<(), String> {
    if !std::path::Path::new(&path).exists() {
        return Err(format!("目录不存在: {path}"));
    }
    let Some(db) = state.db.clone() else {
        return Ok(());
    };
    tauri::async_runtime::spawn_blocking(move || {
        db.with(|conn| crate::db::store::add_scan_dir(conn, &path))
    })
    .await
    .map_err(|e| format!("添加扫描目录失败: {e}"))??;
    // 目录清单变了，监听要跟着重建（A3）：新增的目录立刻纳入监听范围
    crate::library_watch::restart_from_db(&app);
    Ok(())
}

/// 移除扫描目录（只删清单条目，不动已入库曲目）。
#[tauri::command(rename = "remove_scan_dir")]
pub async fn cmd_remove_scan_dir(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    path: String,
) -> Result<(), String> {
    let Some(db) = state.db.clone() else {
        return Ok(());
    };
    tauri::async_runtime::spawn_blocking(move || {
        db.with(|conn| crate::db::store::remove_scan_dir(conn, &path))
    })
    .await
    .map_err(|e| format!("移除扫描目录失败: {e}"))??;
    crate::library_watch::restart_from_db(&app);
    Ok(())
}

/// 文件夹监听（A3）是否开启。缺省开启；这里返回的是**开关**，不是"此刻真的
/// 有目录在被监听"（没配置扫描目录时开着也不会监听）。
#[tauri::command(rename = "get_library_watch")]
pub async fn cmd_get_library_watch(state: State<'_, AppState>) -> Result<bool, String> {
    let Some(db) = state.db.clone() else {
        return Ok(false);
    };
    let raw = tauri::async_runtime::spawn_blocking(move || {
        db.with(|conn| {
            crate::db::store::get_setting(conn, crate::library_watch::SETTING_LIBRARY_WATCH)
        })
    })
    .await
    .map_err(|e| format!("读取监听设置失败: {e}"))?
    .map_err(|e| format!("读取监听设置失败: {e}"))?;
    Ok(raw.map(|v| v.trim() != "false").unwrap_or(true))
}

/// 开关文件夹监听（A3）。写完立刻按新状态重建监听，不用重启应用。
#[tauri::command(rename = "set_library_watch")]
pub async fn cmd_set_library_watch(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    enabled: bool,
) -> Result<(), String> {
    let Some(db) = state.db.clone() else {
        return Err("数据库未就绪，无法保存监听开关".to_string());
    };
    tauri::async_runtime::spawn_blocking(move || {
        db.with(|conn| {
            crate::db::store::set_setting(
                conn,
                crate::library_watch::SETTING_LIBRARY_WATCH,
                if enabled { "true" } else { "false" },
            )
        })
    })
    .await
    .map_err(|e| format!("保存监听开关失败: {e}"))??;
    crate::library_watch::restart_from_db(&app);
    Ok(())
}

/// 在资源管理器中定位本地曲目文件（本地 Track.id 即文件绝对路径）。
#[tauri::command(rename = "reveal_local_track")]
pub async fn cmd_reveal_local_track(path: String) -> Result<(), String> {
    reveal_in_file_manager(&path).await
}

/// 删除本地曲目。`delete_file = true` 时先删磁盘文件，再删库内记录
/// （记录删除会级联清掉歌单归属 / 收藏 / 历史等关联行）；
/// `delete_file = false` 只删记录，文件留在磁盘上。
/// 文件删不掉（占用 / 权限）时报错并保留记录，用户可稍后重试。
#[tauri::command(rename = "delete_local_track")]
pub async fn cmd_delete_local_track(
    state: State<'_, AppState>,
    path: String,
    delete_file: bool,
) -> Result<(), String> {
    if path.trim().is_empty() {
        return Err("曲目路径为空".to_string());
    }
    let Some(db) = state.db.clone() else {
        // 库不可用：只删文件的请求仍然照做，避免留下清理不掉的孤儿文件
        return if delete_file {
            remove_local_file(&path).map(|_| ())
        } else {
            Ok(())
        };
    };
    tauri::async_runtime::spawn_blocking(move || {
        if delete_file {
            remove_local_file(&path)?;
        }
        db.with(|conn| crate::db::store::delete_local_track(conn, &path))?;
        Ok::<_, String>(())
    })
    .await
    .map_err(|e| format!("删除本地曲目失败: {e}"))?
}

/// 批量删除本地曲目（多选后用）。语义同 `cmd_delete_local_track`：
/// `delete_file = true` 时先把磁盘文件都删掉，再在一个事务里删记录。
/// 返回删除的记录条数。中途有文件删不掉会直接报错，已处理的部分不回滚，
/// 用户看到错误后可重试剩余项。
#[tauri::command(rename = "delete_local_tracks")]
pub async fn cmd_delete_local_tracks(
    state: State<'_, AppState>,
    paths: Vec<String>,
    delete_file: bool,
) -> Result<usize, String> {
    let paths: Vec<String> = paths.into_iter().filter(|p| !p.trim().is_empty()).collect();
    if paths.is_empty() {
        return Ok(0);
    }
    let Some(db) = state.db.clone() else {
        return if delete_file {
            Ok(paths
                .iter()
                .filter(|p| remove_local_file(p).unwrap_or(false))
                .count())
        } else {
            Ok(0)
        };
    };
    tauri::async_runtime::spawn_blocking(move || {
        if delete_file {
            for p in &paths {
                remove_local_file(p)?;
            }
        }
        db.with(|conn| crate::db::store::delete_local_tracks(conn, &paths))
    })
    .await
    .map_err(|e| format!("批量删除本地曲目失败: {e}"))?
}

// ---------- 收藏 / 播放历史（DESIGN §5.3） ----------
// 播放历史由引擎在播放开始时自动写入（见 audio/engine.rs 的 spawn_resolve_and_load），
// 这里只提供读取与清空；收藏的写入走 add_favorite。

/// 收藏一首歌（幂等，重复收藏不报错）。
///
/// `pid` 指定归属歌单（歌单的永久全局唯一标识，创建后不变），**必传**：
/// 无默认歌单（v5 起无归属不加载），没传 pid 直接报参数错误。
/// 推送云端并上送 pid，云端 (uid, sid, platform) 唯一、pid 随之更新。
#[tauri::command(rename = "add_favorite")]
pub async fn cmd_add_favorite(
    state: State<'_, AppState>,
    track: Track,
    pid: Option<String>,
) -> Result<(), String> {
    let Some(pid) = pid.filter(|p| !p.is_empty()) else {
        return Err("收藏必须指定歌单（pid）".into());
    };
    let Some(db) = state.db.clone() else {
        return Ok(());
    };
    let epoch = state.astral.session_epoch();
    // 闭包要 move 走一份，推送还得用原值
    let for_db = track.clone();
    let target = pid.clone();
    let guard = state.astral.clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        guard.with_session_epoch(epoch, || {
            db.with(|conn| {
                crate::db::store::add_tracks_to_playlist(
                    conn,
                    &target,
                    std::slice::from_ref(&for_db),
                )
            })
        })
    })
    .await
    .map_err(|e| format!("收藏失败: {e}"))?;
    result.map_err(|e| format!("收藏失败: {e}"))?;
    push_like_song(&state, epoch, &track, "add", Some(&pid)).await;
    Ok(())
}

/// 取消收藏，语义与 `add_favorite` 对称。云端 remove 不涉及 pid。
///
/// 多归属下的云端策略：摘的是主归属且还有其他归属 → push add(新主归属)，
/// 云端跟着切；摘光/整首取消 → push remove；只摘非主归属 → 云端无感。
#[tauri::command(rename = "remove_favorite")]
pub async fn cmd_remove_favorite(
    state: State<'_, AppState>,
    track: Track,
    pid: Option<String>,
) -> Result<(), String> {
    let Some(db) = state.db.clone() else {
        return Ok(());
    };
    let epoch = state.astral.session_epoch();
    let for_db = track.clone();
    let target = pid.clone();
    let guard = state.astral.clone();
    let outcome = tauri::async_runtime::spawn_blocking(move || {
        guard.with_session_epoch(epoch, || {
            db.with(|conn| crate::db::store::remove_liked_song(conn, &for_db, target.as_deref()))
        })
    })
    .await
    .map_err(|e| format!("取消收藏失败: {e}"))?
    .map_err(|e| format!("取消收藏失败: {e}"))?;
    match outcome {
        crate::db::store::LikeRemoveOutcome::RemovedAll => {
            push_like_song(&state, epoch, &track, "remove", None).await;
        }
        crate::db::store::LikeRemoveOutcome::Rebound(next) => {
            push_like_song(&state, epoch, &track, "add", Some(&next)).await;
        }
        crate::db::store::LikeRemoveOutcome::DetachedOnly => {}
    }
    Ok(())
}

/// 这首歌挂在哪些歌单下（pid 列表），收藏选择器据此打勾。
#[tauri::command(rename = "list_track_playlists")]
pub async fn cmd_list_track_playlists(
    state: State<'_, AppState>,
    track: Track,
) -> Result<Vec<String>, String> {
    let Some(db) = state.db.clone() else {
        return Ok(Vec::new());
    };
    tauri::async_runtime::spawn_blocking(move || {
        db.with(|conn| crate::db::store::list_track_playlists(conn, &track))
    })
    .await
    .map_err(|e| format!("读取收藏归属失败: {e}"))?
}

/// musicId 主段：kg 打包形态 "主hash|320hash|sqhash"（v15 官方线路取档载体），
/// 收藏直连只用主 hash；无 "|" 即旧形态整串。
fn primary_music_id(music_id: Option<&str>) -> Option<&str> {
    music_id
        .map(|v| v.split('|').next().unwrap_or(v))
        .filter(|v| !v.is_empty())
}

/// 本地收藏写库成功后推一份到云端。
/// 未登录**静默跳过**；推送失败（断网 / 后端不可达）入 pending_like_ops
/// 离线队列，启动和网络恢复时 flush_pending_like_ops 按序重放（LIKE_SYNC_DESIGN.md §3）。
/// 本地仍是权威：同步失败不影响收藏本身。
///
/// `pid` = 歌曲在本地归属的歌单 id，add 时上送云端落库（后端 like/song 新增可选字段）。
async fn push_like_song(
    state: &State<'_, AppState>,
    epoch: u64,
    track: &Track,
    action: &str,
    pid: Option<&str>,
) {
    let _write_guard = state.astral.lock_like_writes().await;
    if !state.astral.has_token() {
        return;
    }
    let platform = track.platform.to_string();
    let payload = crate::astral::LikeSongPayload {
        action,
        sid: &track.id,
        platform: &platform,
        name: &track.title,
        singer: &track.singer,
        album: &track.album,
        hash: primary_music_id(track.music_id.as_deref()),
        pid,
        // 收藏时带上封面 URL 快照（LIKE_SONG_PIC_SYNC_DESIGN §8.3）；
        // 为空时 like_song 不会上送，服务端保留已有图片
        pic_url: Some(track.pic_url.as_str()),
    };
    // 请求体先序列化好再上送：失败时离线队列存的就是它（与上送内容一字不差）
    let queued_body = crate::astral::like_song_body_for_queue(&payload);
    if let Err(e) = state.astral.like_song_for_epoch(epoch, payload).await {
        // 失败入队：同目标键只留最新操作，断网重放后即最终状态
        enqueue_like_op_on_error(
            state,
            epoch,
            "song",
            action,
            &platform,
            &track.id,
            move || queued_body,
        );
        log::warn!("[like] 推送收藏({action})失败，已入离线队列: {e}");
    }
}

/// 批量推送的单批上限（与后端 /like/batch 的 200 对齐）
const LIKE_BATCH_LIMIT: usize = 200;

/// 批量推送歌曲收藏操作（分批走 /like/batch，每批 ≤ LIKE_BATCH_LIMIT）。
/// items 为 (track, action, 归属 pid)；某批失败 → 整批入离线队列
/// （同目标键只留最新，断网重放后即最终状态），与单曲推送失败同款兜底。
/// 本地仍是权威：同步失败不影响收藏本身。
async fn push_like_songs_batch(
    state: &State<'_, AppState>,
    epoch: u64,
    items: Vec<(Track, String, Option<String>)>,
) {
    let _write_guard = state.astral.lock_like_writes().await;
    if items.is_empty() || !state.astral.has_token() {
        return;
    }
    for chunk in items.chunks(LIKE_BATCH_LIMIT) {
        // 一次构建批内 op 与失败兜底要入队的单条请求体（同源 payload，字段一字不差）
        let mut ops = Vec::with_capacity(chunk.len());
        let mut queued: Vec<(String, String, String, String)> = Vec::with_capacity(chunk.len());
        for (track, action, pid) in chunk {
            let platform = track.platform.to_string();
            let payload = crate::astral::LikeSongPayload {
                action: action.as_str(),
                sid: &track.id,
                platform: &platform,
                name: &track.title,
                singer: &track.singer,
                album: &track.album,
                hash: primary_music_id(track.music_id.as_deref()),
                pid: pid.as_deref(),
                pic_url: Some(track.pic_url.as_str()),
            };
            ops.push(crate::astral::like_song_op_for_batch(&payload));
            queued.push((
                action.clone(),
                platform.clone(),
                track.id.clone(),
                crate::astral::like_song_body_for_queue(&payload),
            ));
        }
        if let Err(e) = state.astral.like_batch_for_epoch(epoch, ops).await {
            log::warn!(
                "[like] 批量推送收藏失败 {} 条，整批入离线队列: {e}",
                queued.len()
            );
            for (action, platform, sid, body) in queued {
                enqueue_like_op_on_error(
                    state,
                    epoch,
                    "song",
                    &action,
                    &platform,
                    &sid,
                    move || body,
                );
            }
        }
    }
}

/// 推送失败时的统一入队：写库失败本身只打日志（本地收藏不能被同步问题阻塞）。
fn enqueue_like_op_on_error(
    state: &State<'_, AppState>,
    epoch: u64,
    kind: &str,
    action: &str,
    platform: &str,
    target_id: &str,
    build_payload: impl FnOnce() -> String,
) {
    let Some(db) = state.db.clone() else {
        return;
    };
    let target_key = format!("{kind}:{platform}:{target_id}");
    let payload_json = build_payload();
    let (k, a) = (kind.to_string(), action.to_string());
    if let Err(e) = state.astral.with_like_session_epoch(epoch, || {
        db.with(move |conn| {
            crate::db::store::enqueue_pending_like_op(conn, &k, &a, &target_key, &payload_json)
        })
        .map_err(|e| format!("离线队列入队失败: {e}"))
    }) {
        log::warn!("[like] 离线队列入队失败: {e}");
    }
}

/// 收藏在线歌单（幂等）。只存元信息，曲目点开时再向音源取。
#[tauri::command(rename = "favorite_playlist")]
pub async fn cmd_favorite_playlist(
    state: State<'_, AppState>,
    platform: String,
    id: String,
    name: String,
    pic_url: Option<String>,
    play_count: Option<String>,
) -> Result<(), String> {
    let Some(db) = state.db.clone() else {
        return Ok(());
    };
    let epoch = state.astral.session_epoch();
    let pic = pic_url.clone();
    let count = play_count.unwrap_or_default();
    let (p, pid, title) = (platform.clone(), id.clone(), name.clone());
    let guard = state.astral.clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        guard.with_session_epoch(epoch, || {
            db.with(|conn| {
                crate::playlist_cloud::prepare_playlist_metadata(conn, &p, &pid, |conn| {
                    crate::db::store::add_liked_playlist(
                        conn,
                        &p,
                        &pid,
                        &title,
                        pic.as_deref(),
                        &count,
                    )
                })
            })
        })
    })
    .await
    .map_err(|e| format!("收藏歌单失败: {e}"))?;
    let (_, permit) = result.map_err(|e| format!("收藏歌单失败: {e}"))?;
    push_like_playlist(
        &state,
        epoch,
        &platform,
        &id,
        PlaylistPushMetadata {
            name: &name,
            pic: pic_url.as_deref(),
        },
        "add",
        permit,
    )
    .await;
    Ok(())
}

/// 取消收藏歌单。
#[tauri::command(rename = "unfavorite_playlist")]
pub async fn cmd_unfavorite_playlist(
    state: State<'_, AppState>,
    platform: String,
    id: String,
    name: String,
    pic_url: Option<String>,
) -> Result<(), String> {
    let Some(db) = state.db.clone() else {
        return Ok(());
    };
    let epoch = state.astral.session_epoch();
    let (p, pid) = (platform.clone(), id.clone());
    let guard = state.astral.clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        guard.with_session_epoch(epoch, || {
            db.with(|conn| {
                crate::playlist_cloud::prepare_playlist_metadata(conn, &p, &pid, |conn| {
                    crate::db::store::remove_liked_playlist(conn, &p, &pid)
                })
            })
        })
    })
    .await
    .map_err(|e| format!("取消收藏歌单失败: {e}"))?;
    let (_, permit) = result.map_err(|e| format!("取消收藏歌单失败: {e}"))?;
    push_like_playlist(
        &state,
        epoch,
        &platform,
        &id,
        PlaylistPushMetadata {
            name: &name,
            pic: pic_url.as_deref(),
        },
        "remove",
        permit,
    )
    .await;
    Ok(())
}

/// 收藏的在线歌单（按收藏时间倒序）
#[tauri::command(rename = "list_favorite_playlists")]
pub async fn cmd_list_favorite_playlists(
    state: State<'_, AppState>,
) -> Result<Vec<crate::db::store::LikedPlaylist>, String> {
    let Some(db) = state.db.clone() else {
        return Ok(Vec::new());
    };
    tauri::async_runtime::spawn_blocking(move || db.with(crate::db::store::list_liked_playlists))
        .await
        .map_err(|e| format!("读取收藏歌单失败: {e}"))?
}

#[tauri::command(rename = "is_playlist_favorited")]
pub async fn cmd_is_playlist_favorited(
    state: State<'_, AppState>,
    platform: String,
    id: String,
) -> Result<bool, String> {
    let Some(db) = state.db.clone() else {
        return Ok(false);
    };
    tauri::async_runtime::spawn_blocking(move || {
        db.with(|conn| crate::db::store::is_liked_playlist(conn, &platform, &id))
    })
    .await
    .map_err(|e| format!("读取收藏状态失败: {e}"))?
}

struct PlaylistPushMetadata<'a> {
    name: &'a str,
    pic: Option<&'a str>,
}

/// 与 push_like_song 同款：未登录或推送失败都静默，本地收藏不受影响。
/// 自建歌单（platform=local）add 成功后把服务器 seq 记为云端确认点
///（cloud_seq），对账据此识别「他端已删除」（机制 B，v8）。
async fn push_like_playlist(
    state: &State<'_, AppState>,
    epoch: u64,
    platform: &str,
    pid: &str,
    metadata: PlaylistPushMetadata<'_>,
    action: &str,
    permit: Option<crate::playlist_cloud::PlaylistSyncPermit>,
) {
    let PlaylistPushMetadata { name, pic } = metadata;
    if !state.astral.has_token() {
        return;
    }
    let Some(db) = state.db.as_ref() else {
        return;
    };
    let permit = match crate::playlist_cloud::resolve_playlist_permit(permit, || {
        state.astral.with_session_epoch(epoch, || {
            db.with(|conn| crate::playlist_cloud::capture_playlist_permit(conn, platform, pid))
        })
    }) {
        Ok(permit) => permit,
        Err(error) => {
            log::warn!("[like] 歌单同步资格无法确认，已暂停推送: {error}");
            return;
        }
    };
    // Construct cloud futures only inside the captured-permission gate.
    let Some(push) = crate::playlist_cloud::run_if_allowed(permit, || {
        state
            .astral
            .like_playlist_for_epoch(epoch, action, pid, platform, name, pic)
    }) else {
        return;
    };
    match push.await {
        Ok(seq) => {
            if action == "add" && platform == crate::db::store::LOCAL_PLATFORM
                && let Some(db) = state.db.clone()
            {
                let p = pid.to_string();
                let guard = state.astral.clone();
                if let Err(e) = tauri::async_runtime::spawn_blocking(move || {
                    guard.with_like_session_epoch(epoch, || {
                        db.with(|conn| crate::db::store::mark_playlist_cloud_seq(conn, &p, seq))
                            .map_err(|e| format!("记录歌单云端确认点失败: {e}"))
                    })
                })
                .await
                {
                    log::warn!("[like] 记录歌单云端确认点失败: {e}");
                }
            }
        }
        Err(e) => {
            // picUrl 空不上送（后端 COALESCE 保护云端已有封面），与 like_playlist 一致
            let mut body = serde_json::json!({
                "action": action,
                "pid": pid,
                "platform": platform,
                "name": name,
            });
            if let Some(p) = pic.filter(|s| !s.is_empty()) {
                body["picUrl"] = serde_json::json!(p);
            }
            let body_str = body.to_string();
            enqueue_like_op_on_error(state, epoch, "playlist", action, platform, pid, move || {
                body_str
            });
            log::warn!("[like] 推送歌单收藏({action})失败，已入离线队列: {e}");
        }
    }
}

/// 收藏列表（按收藏时间倒序）。`pid` 为 Some 时只取该歌单的曲目。
#[tauri::command(rename = "list_favorites")]
pub async fn cmd_list_favorites(
    state: State<'_, AppState>,
    pid: Option<String>,
) -> Result<Vec<Track>, String> {
    let Some(db) = state.db.clone() else {
        return Ok(Vec::new());
    };
    tauri::async_runtime::spawn_blocking(move || {
        db.with(|conn| crate::db::store::list_liked_songs(conn, pid.as_deref()))
    })
    .await
    .map_err(|e| format!("读取收藏失败: {e}"))?
}

/// 单曲是否已收藏（播放页收藏按钮态）。
#[tauri::command(rename = "is_favorite")]
pub async fn cmd_is_favorite(state: State<'_, AppState>, track: Track) -> Result<bool, String> {
    let Some(db) = state.db.clone() else {
        return Ok(false);
    };
    tauri::async_runtime::spawn_blocking(move || {
        db.with(|conn| crate::db::store::is_liked_song(conn, &track))
    })
    .await
    .map_err(|e| format!("读取收藏状态失败: {e}"))?
}

/// 批量判定：返回与入参等长的布尔向量，true = 这首已收藏。
///
/// 与 `check_disliked` 同形：列表行的红心要一次点亮整屏，逐行调 `is_favorite`
/// 会把 IPC 通道打满。判定口径与 `is_liked_song` 一致（见 store::likes）。
#[tauri::command(rename = "check_favorite_flags")]
pub async fn cmd_check_favorite_flags(
    state: State<'_, AppState>,
    tracks: Vec<Track>,
) -> Result<Vec<bool>, String> {
    let Some(db) = state.db.clone() else {
        return Ok(vec![false; tracks.len()]);
    };
    tauri::async_runtime::spawn_blocking(move || {
        db.with(|conn| crate::db::store::is_liked_songs_flags(conn, &tracks))
    })
    .await
    .map_err(|e| format!("判定收藏状态失败: {e}"))?
}

/// 最近播放（去重、按时间倒序）。`limit = 0` 时取默认 100 条。
#[tauri::command(rename = "list_history")]
pub async fn cmd_list_history(
    state: State<'_, AppState>,
    limit: u32,
    offset: Option<u32>,
) -> Result<Vec<HistoryItem>, String> {
    let Some(db) = state.db.clone() else {
        return Ok(Vec::new());
    };
    tauri::async_runtime::spawn_blocking(move || match offset {
        Some(start) => db.with(|conn| crate::db::store::play_history_page(conn, limit, start)),
        None => db.play_history(limit),
    })
        .await
        .map_err(|e| format!("读取播放历史失败: {e}"))?
}

/// 清空播放历史。
#[tauri::command(rename = "clear_history")]
pub async fn cmd_clear_history(state: State<'_, AppState>) -> Result<(), String> {
    let Some(db) = state.db.clone() else {
        return Ok(());
    };
    tauri::async_runtime::spawn_blocking(move || db.with(crate::db::store::clear_play_history))
        .await
        .map_err(|e| format!("清空播放历史失败: {e}"))?
}

/// 播放记录的定位键。
///
/// tracks 主键口径是 `platform:原始id`，而前端手里只有 `Track` 的 platform / id
/// 两个字段 —— 拼接放在后端做，免得两边口径漂移（本地曲目的 id 是文件路径，
/// 里面本身带冒号，前端拼串最容易在这里出错）。
#[derive(serde::Deserialize)]
pub struct HistoryKey {
    pub platform: String,
    pub id: String,
}

impl HistoryKey {
    fn db_id(&self) -> String {
        format!("{}:{}", self.platform, self.id)
    }
}

/// 删除一首歌的播放记录。
#[tauri::command(rename = "remove_history")]
pub async fn cmd_remove_history(
    state: State<'_, AppState>,
    platform: String,
    id: String,
) -> Result<bool, String> {
    let Some(db) = state.db.clone() else {
        return Ok(false);
    };
    let key = HistoryKey { platform, id };
    tauri::async_runtime::spawn_blocking(move || {
        db.with(|conn| crate::db::store::remove_play_history(conn, &key.db_id()))
    })
    .await
    .map_err(|e| format!("删除播放记录失败: {e}"))?
}

/// 批量删除播放记录（历史页多选），返回真正删掉的条数。
#[tauri::command(rename = "remove_history_many")]
pub async fn cmd_remove_history_many(
    state: State<'_, AppState>,
    items: Vec<HistoryKey>,
) -> Result<usize, String> {
    let Some(db) = state.db.clone() else {
        return Ok(0);
    };
    tauri::async_runtime::spawn_blocking(move || {
        let ids: Vec<String> = items.iter().map(HistoryKey::db_id).collect();
        db.with(|conn| crate::db::store::remove_play_history_many(conn, &ids))
    })
    .await
    .map_err(|e| format!("批量删除播放记录失败: {e}"))?
}

/// 统计指向已丢失文件的播放记录条数（列表里看不见的那部分）。
#[tauri::command(rename = "count_missing_history")]
pub async fn cmd_count_missing_history(state: State<'_, AppState>) -> Result<i64, String> {
    let Some(db) = state.db.clone() else {
        return Ok(0);
    };
    tauri::async_runtime::spawn_blocking(move || {
        db.with(crate::db::store::count_missing_play_history)
    })
    .await
    .map_err(|e| format!("统计丢失记录失败: {e}"))?
}

/// 清掉指向已丢失文件的播放记录，返回条数。
#[tauri::command(rename = "purge_missing_history")]
pub async fn cmd_purge_missing_history(state: State<'_, AppState>) -> Result<usize, String> {
    let Some(db) = state.db.clone() else {
        return Ok(0);
    };
    tauri::async_runtime::spawn_blocking(move || {
        db.with(crate::db::store::purge_missing_play_history)
    })
    .await
    .map_err(|e| format!("清理丢失记录失败: {e}"))?
}

// ---------- 我的歌单（DESIGN §5.3） ----------
// 本地自建歌单（区别于音源侧的在线歌单），曲目通过 add_tracks_to_playlist 加入。
// 歌单对外一律用 pid（UUID，创建后永不变）：新建时生成并上送云端登记，
// 收藏歌曲 / 查询歌单 / 删除歌单都按 pid 走。

/// 新建歌单，返回歌单 pid（本地已落库；已登录时顺带登记到云端，失败静默）。
#[tauri::command(rename = "create_playlist")]
pub async fn cmd_create_playlist(
    state: State<'_, AppState>,
    name: String,
    session_epoch: Option<u64>,
) -> Result<String, String> {
    let Some(db) = state.db.clone() else {
        return Err("数据库不可用".to_string());
    };
    let epoch = session_epoch.unwrap_or_else(|| state.astral.session_epoch());
    let reg_name = name.clone();
    let guard = state.astral.clone();
    let (pid, permit) = tauri::async_runtime::spawn_blocking(move || {
        guard.with_session_epoch(epoch, || {
            db.with(|conn| {
                let pid = crate::db::store::create_playlist(conn, &reg_name)?;
                // 新行的 pid 只在 create 后确定；仍在原 State→DB 锁内捕获。
                let permit = crate::playlist_cloud::capture_playlist_permit(
                    conn,
                    crate::db::store::LOCAL_PLATFORM,
                    &pid,
                )?;
                Ok::<_, rusqlite::Error>((pid, permit))
            })
        })
    })
    .await
    .map_err(|e| format!("新建歌单失败: {e}"))??;
    // 登记：歌单元数据（名字）只有这里能上送，云端 qt_like_playlist 有
    // (uid, platform, pid) 唯一键，upsert 幂等；失败不阻塞本地建单
    push_like_playlist(
        &state,
        epoch,
        "local",
        &pid,
        PlaylistPushMetadata {
            name: &name,
            pic: None,
        },
        "add",
        Some(permit),
    )
    .await;
    Ok(pid)
}

// ---------- 智能歌单（A5，对照分析文档 §4.5） ----------
#[tauri::command(rename = "apply_playlist_follow")]
pub async fn cmd_apply_playlist_follow(
    state: State<'_, AppState>,
    input: crate::playlist_follow::FollowCommit,
    session_epoch: u64,
) -> Result<(), String> {
    let db = state.db.clone().ok_or("数据库不可用")?;
    let guard = state.astral.clone();
    tauri::async_runtime::spawn_blocking(move || {
        guard.with_session_epoch(session_epoch, || {
            db.with(|conn| crate::playlist_follow::commit(conn, &input))
        })
    })
    .await
    .map_err(|e| e.to_string())??;
    if state.astral.has_token()
        && let Err(error) = cmd_like_flush_pending(state, Some(session_epoch)).await
    {
        log::warn!("[follow] 已保存，等待同步: {error}");
    }
    Ok(())
}

// 规则存 smart_playlists，曲目每次按规则现算（get_playlist_tracks 内部自动分流），
// 所以这里只需要维护「规则 + 限制 + 排序」三样东西。
// 不上送云端：其他端还不认识智能歌单，推过去只会多出一张没有曲目的空卡片。

/// 新建智能歌单，返回 pid。
#[tauri::command(rename = "create_smart_playlist")]
pub async fn cmd_create_smart_playlist(
    state: State<'_, AppState>,
    name: String,
    rules: crate::smart_playlist::SmartRules,
    limit: Option<i64>,
    sort: Option<String>,
) -> Result<String, String> {
    let Some(db) = state.db.clone() else {
        return Err("数据库不可用".to_string());
    };
    let sort = sort.unwrap_or_else(|| "added_desc".to_string());
    tauri::async_runtime::spawn_blocking(move || {
        db.with(|conn| {
            crate::smart_playlist::create_smart_playlist(conn, &name, &rules, limit, &sort)
        })
    })
    .await
    .map_err(|e| format!("新建智能歌单失败: {e}"))?
    .map_err(|e| format!("新建智能歌单失败: {e}"))
}

/// 改规则 / 限制 / 排序（改完下次打开即生效，无需刷新成员）。
#[tauri::command(rename = "update_smart_playlist")]
pub async fn cmd_update_smart_playlist(
    state: State<'_, AppState>,
    pid: String,
    rules: crate::smart_playlist::SmartRules,
    limit: Option<i64>,
    sort: Option<String>,
) -> Result<(), String> {
    let Some(db) = state.db.clone() else {
        return Ok(());
    };
    let sort = sort.unwrap_or_else(|| "added_desc".to_string());
    tauri::async_runtime::spawn_blocking(move || {
        db.with(|conn| {
            crate::smart_playlist::update_smart_playlist(conn, &pid, &rules, limit, &sort)
        })
    })
    .await
    .map_err(|e| format!("保存智能歌单失败: {e}"))?
    .map_err(|e| format!("保存智能歌单失败: {e}"))?;
    Ok(())
}

/// 读智能歌单的规则（打开详情页/编辑器时用）。非智能歌单返回 null。
#[tauri::command(rename = "get_smart_playlist")]
pub async fn cmd_get_smart_playlist(
    state: State<'_, AppState>,
    pid: String,
) -> Result<Option<crate::smart_playlist::SmartPlaylistMeta>, String> {
    let Some(db) = state.db.clone() else {
        return Ok(None);
    };
    tauri::async_runtime::spawn_blocking(move || {
        db.with(|conn| crate::smart_playlist::smart_playlist(conn, &pid))
    })
    .await
    .map_err(|e| format!("读取智能歌单失败: {e}"))?
    .map_err(|e| format!("读取智能歌单失败: {e}"))
}

/// 另存为静态歌单：把此刻现算的结果固化成一张普通歌单，返回新 pid。
#[tauri::command(rename = "save_smart_playlist_as_static")]
pub async fn cmd_save_smart_playlist_as_static(
    state: State<'_, AppState>,
    pid: String,
    name: String,
) -> Result<String, String> {
    let Some(db) = state.db.clone() else {
        return Err("数据库不可用".to_string());
    };
    tauri::async_runtime::spawn_blocking(move || {
        db.with(|conn| crate::smart_playlist::save_as_static(conn, &pid, &name))
    })
    .await
    .map_err(|e| format!("另存为歌单失败: {e}"))?
    .map_err(|e| format!("另存为歌单失败: {e}"))?
    .ok_or_else(|| "这张歌单不是智能歌单，无需另存".to_string())
}

#[tauri::command(rename = "rename_playlist")]
pub async fn cmd_rename_playlist(
    state: State<'_, AppState>,
    id: String,
    name: String,
) -> Result<(), String> {
    let Some(db) = state.db.clone() else {
        return Ok(());
    };
    let epoch = state.astral.session_epoch();
    let (for_db, id) = (id.clone(), id);
    let value = name.clone();
    let guard = state.astral.clone();
    let (touched, permit) = tauri::async_runtime::spawn_blocking(move || {
        guard.with_session_epoch(epoch, || {
            db.with(|conn| {
                crate::playlist_cloud::prepare_playlist_metadata(
                    conn,
                    crate::db::store::LOCAL_PLATFORM,
                    &for_db,
                    |conn| {
                        // 远程同步来的本地歌单（云端卡片、无本地行）：先认领成自建行，
                        // 改名才有落处；在线歌单 / 不存在的 pid 认领返回 0，下面统一报错
                        if crate::db::store::adopt_card_playlist(conn, &for_db)? == 0 {
                            return Ok(0usize);
                        }
                        crate::db::store::rename_playlist(conn, &for_db, &value)
                    },
                )
            })
        })
    })
    .await
    .map_err(|e| format!("重命名歌单失败: {e}"))?
    .map_err(|e| format!("重命名歌单失败: {e}"))?;
    if touched == 0 {
        return Err("歌单不存在".to_string());
    }
    // 歌单名是云端 qt_like_playlist 的元数据，改名要上送（后端按 pid upsert、
    // 非空覆盖）；不推的话其他端永远显示旧名 —— uniappx 没有改名功能，
    // 这是设计文档 §2 操作表里缺失的一行
    push_like_playlist(
        &state,
        epoch,
        "local",
        &id,
        PlaylistPushMetadata {
            name: &name,
            pic: None,
        },
        "add",
        permit,
    )
    .await;
    Ok(())
}

/// set_playlist_cover 的回执：登录态下先上云、成功才落本机（与头像上传同
/// 口径，2026-11-14 用户口径：远程上传失败前台不得更新）。failed 时本机未
/// 更新、path 为空，message 带后端原文——封面上传有每日配额（2 次/用户，
/// 全部歌单合计）且限 1 MB，超限是常态而非异常，原因必须亮给前端。
#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlaylistCoverSetResult {
    /// 本地封面文件路径（云端失败时为空——本机未更新）
    pub path: String,
    /// 云端同步结果：synced=已上送并推卡片；offline=未登录/无云同步资格只落本机；failed=失败（本机未更新，见 message）
    pub cloud: String,
    /// failed 时的原因（后端原文，如「今日上传次数已达上限」）
    pub message: Option<String>,
}

/// 设置本地自建歌单封面：登录态下先把选中的图片上送云端
/// （qt_like_playlist.pic_url）、成功才复制进应用数据目录并登记
/// （playlist-covers/{pid}.{ext}，覆盖式；扩展名变化时清掉旧文件避免残留）。
/// 云端失败本机不更新，原因通过回执带回前端提示。远程同步来的卡片歌单会先
/// 认领成本地行（adopt_card_playlist）；在线歌单没有本地封面字段，会拒绝。
#[tauri::command(rename = "set_playlist_cover")]
pub async fn cmd_set_playlist_cover(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    pid: String,
    file_path: String,
) -> Result<PlaylistCoverSetResult, String> {
    // pid 直接拼文件名，先收紧字符集防路径穿越（本地 pid 本就是 [A-Za-z0-9_-]）
    if pid.is_empty()
        || pid.len() > 128
        || !pid
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
    {
        return Err("歌单标识非法".to_string());
    }
    // 只认 png/jpg/webp（与选择对话框的过滤一致）
    let ext = std::path::Path::new(&file_path)
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_ascii_lowercase())
        .unwrap_or_default();
    let mime_ext = match ext.as_str() {
        "png" => "png",
        "jpg" | "jpeg" => "jpg",
        "webp" => "webp",
        other => {
            return Err(format!(
                "暂不支持的图片格式 .{other}，仅支持 png / jpg / webp"
            ))
        }
    };
    let covers_dir = crate::app_paths::data_root(&app).join("playlist-covers");
    let epoch = state.astral.session_epoch();

    let Some(db) = state.db.clone() else {
        return Err("数据库不可用".to_string());
    };
    // 先认领再复制文件：远程同步来的本地歌单（云端卡片、无本地行）在这里
    // 补上本地行，封面登记才不会落空（用户 2026-11-02：换封面要覆盖
    // 远程同步来的本地歌单）；连卡片都没有（在线歌单 / pid 不存在）直接
    // 拒绝，免得白复制一个文件再删
    let pid_for_adopt = pid.clone();
    let db_for_adopt = db.clone();
    let guard_adopt = state.astral.clone();
    let adopted = tauri::async_runtime::spawn_blocking(move || {
        guard_adopt.with_session_epoch(epoch, || {
            db_for_adopt.with(|conn| crate::db::store::adopt_card_playlist(conn, &pid_for_adopt))
        })
    })
    .await
    .map_err(|e| format!("登记封面失败: {e}"))?
    .map_err(|e| format!("登记封面失败: {e}"))?;
    if adopted == 0 {
        return Err("歌单不存在".to_string());
    }

    let db_for_permit = db.clone();
    // Capture cloud permission before local cover mutation.
    let pid_for_permit = pid.clone();
    let guard_permit = state.astral.clone();
    let permit = tauri::async_runtime::spawn_blocking(move || {
        guard_permit.with_session_epoch(epoch, || {
            db_for_permit.with(|conn| {
                crate::playlist_cloud::capture_playlist_permit(conn, "local", &pid_for_permit)
            })
        })
    })
    .await
    .map_err(|e| format!("确认歌单同步资格失败: {e}"))?
    .map_err(|e| format!("确认歌单同步资格失败: {e}"))?;

    // 封面先上云（UPDATE_DESIGN.md §5.3 + 2026-11-14 用户口径：远程上传失败
    // 前台不得更新，参考头像上传的「先传云端、成功才改本地」）：登录且该
    // 歌单有云同步资格时，先上传选中的图片；失败直接回执 failed，本机保持
    // 原封面不动。上传有每日配额（每用户 2 次、全部歌单合计）且限 1 MB，
    // 超限/超大小是常态而非异常，原因必须带回前端（用户实测踩中「文件
    // 大小超过上限」后本地却已生效，观感与云端不一致）。
    let mut uploaded_url: Option<String> = None;
    if state.astral.has_token() {
        let pid_for_upload = pid.clone();
        let source_for_upload = file_path.clone();
        let upload = crate::playlist_cloud::run_if_allowed(permit, || {
            state.astral.upload_cover_file_for_epoch(
                epoch,
                &pid_for_upload,
                "local",
                &source_for_upload,
            )
        });
        if let Some(upload) = upload {
            match upload.await {
                Ok(url) => uploaded_url = Some(url),
                Err(e) => {
                    log::warn!("[like] 歌单封面上送云端失败，本机封面保持不变: {e}");
                    return Ok(PlaylistCoverSetResult {
                        path: String::new(),
                        cloud: String::from("failed"),
                        message: Some(e),
                    });
                }
            }
        }
    }

    let (pid_copy, file_path_copy) = (pid.clone(), file_path.clone());
    let guard_cover = state.astral.clone();
    let replacement = tauri::async_runtime::spawn_blocking(move || {
        guard_cover.with_session_epoch(epoch, || {
            crate::playlist_cover::replace_playlist_cover(
                &covers_dir,
                &pid_copy,
                std::path::Path::new(&file_path_copy),
                mime_ext,
                |path| {
                    let path = path.to_string_lossy().into_owned();
                    let updated = db.with(|conn| {
                        crate::db::store::set_playlist_cover_path(conn, &pid_copy, &path)
                    })?;
                    if updated == 0 {
                        return Err(String::from("只有本地自建歌单可以更换封面"));
                    }
                    Ok(())
                },
            )
        })
    })
    .await
    .map_err(|e| format!("更换封面失败: {e}"))??;
    for warning in &replacement.cleanup_warnings {
        log::warn!("[playlist-cover] {warning}");
    }
    let dest = replacement.path;
    // 云端已上传成功（uploaded_url 有值）：推封面要带着当前名字一起推
    // （like_playlist 元数据 upsert 语义），其他端才能跟着换。未登录 / 无云
    // 同步资格时只落本机（offline，与旧口径一致）。
    let mut cloud = "offline".to_string();
    if let Some(url) = uploaded_url.as_deref() {
        let pid_for_name = pid.clone();
        let display_name = match state.db.clone() {
            Some(db2) => tauri::async_runtime::spawn_blocking(move || {
                db2.with(|conn| playlist_name_by_pid(conn, &pid_for_name))
            })
            .await
            .map_err(|e| format!("登记封面失败: {e}"))?
            .unwrap_or_default(),
            None => String::new(),
        };
        push_like_playlist(
            &state,
            epoch,
            "local",
            &pid,
            PlaylistPushMetadata {
                name: &display_name,
                pic: Some(url),
            },
            "add",
            Some(permit),
        )
        .await;
        cloud = "synced".to_string();
    }
    Ok(PlaylistCoverSetResult {
        path: dest.to_string_lossy().into_owned(),
        cloud,
        message: None,
    })
}

/// 清除本地歌单封面（回到默认封面链）：清 playlists.cover_path + 删封面
/// 文件；登录时先清云端封面（DELETE qt_like_playlist 封面，其他端也回
/// 默认）、成功才清本机——云端失败本机不更新（2026-11-14 用户口径：远程
/// 失败前台不得更新，与 set_playlist_cover 同口径）。对远程同步来的本地
/// 歌单（云端卡片）同样生效：它没有本地封面文件，本地只是回退链变化。
#[tauri::command(rename = "clear_playlist_cover")]
pub async fn cmd_clear_playlist_cover(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    pid: String,
    session_epoch: Option<u64>,
) -> Result<PlaylistCoverClearResult, String> {
    let epoch = session_epoch.unwrap_or_else(|| state.astral.session_epoch());
    // pid 校验与 set_playlist_cover 同款（这里不拼文件名，但口径保持一致）
    if pid.is_empty()
        || pid.len() > 128
        || !pid
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
    {
        return Err("歌单标识非法".to_string());
    }
    let Some(db) = state.db.clone() else {
        return Err("数据库不可用".to_string());
    };
    let db_for_permit = db.clone();
    // Capture cloud permission before local cover mutation.
    let pid_for_permit = pid.clone();
    let guard_permit = state.astral.clone();
    let permit = tauri::async_runtime::spawn_blocking(move || {
        guard_permit.with_session_epoch(epoch, || {
            db_for_permit.with(|conn| {
                crate::playlist_cloud::capture_playlist_permit(conn, "local", &pid_for_permit)
            })
        })
    })
    .await
    .map_err(|e| format!("确认歌单同步资格失败: {e}"))?
    .map_err(|e| format!("确认歌单同步资格失败: {e}"))?;

    let pid_for_db = pid.clone();
    let db_for_exists = db.clone();
    let guard = state.astral.clone();
    let exists = tauri::async_runtime::spawn_blocking(move || {
        guard.with_session_epoch(epoch, || {
            db_for_exists.with(|conn| crate::db::store::playlist_pid_exists(conn, &pid_for_db))
        })
    })
    .await
    .map_err(|e| format!("清除封面失败: {e}"))?
    .map_err(|e| format!("清除封面失败: {e}"))?;
    if !exists {
        return Err("歌单不存在".to_string());
    }
    // 先清云端（登录且该歌单有云同步资格时）：云端失败本机不动，直接回执
    // failed 带原因；成功才继续清本机（与 set_playlist_cover 同口径）。
    let mut cloud = "offline".to_string();
    let mut cloud_message: Option<String> = None;
    if state.astral.has_token() {
        let clear = crate::playlist_cloud::run_if_allowed(permit, || {
            crate::playlist_cloud::clear_cloud_cover(
                || state.astral.cover_clear_for_epoch(epoch, &pid, "local"),
                || {
                    // 云请求期间可能完成恢复/换号；重取句柄并验证会话后才清卡片缓存。
                    let db = state
                        .db
                        .as_ref()
                        .ok_or_else(|| String::from("数据库不可用"))?;
                    state.astral.with_session_epoch(epoch, || {
                        db.with(|conn| {
                            crate::db::store::set_liked_playlist_pic(conn, "local", &pid, "")
                        })
                        .map(|_| ())
                    })
                },
            )
        });
        if let Some(clear) = clear {
            match clear.await {
                Ok(result) => {
                    cloud = String::from("synced");
                    if let Some(error) = result.cache_error {
                        log::warn!("[like] 云封面已清除，但本地卡片缓存更新失败: {error}");
                        cloud_message = Some(format!("云封面已清除，但本地缓存更新失败: {error}"));
                    }
                }
                Err(e) => {
                    log::warn!("[like] 清除云端歌单封面失败，本机封面保持不变: {e}");
                    return Ok(PlaylistCoverClearResult {
                        cloud: String::from("failed"),
                        message: Some(e),
                    });
                }
            }
        }
    }
    // 云端已清（或本就离线）：清本机登记。检查与清除之间歌单若被并发删除，
    // 这里清 0 行也无妨，下面的文件清扫照旧兜「文件在、登记丢」的账。
    let pid_for_clear = pid.clone();
    let guard_clear = state.astral.clone();
    tauri::async_runtime::spawn_blocking(move || {
        guard_clear.with_session_epoch(epoch, || {
            db.with(|conn| crate::db::store::clear_playlist_cover_path(conn, &pid_for_clear))
                .map(|_| ())
        })
    })
    .await
    .map_err(|e| format!("清除封面失败: {e}"))?
    .map_err(|e| format!("清除封面失败: {e}"))?;
    // 删封面文件：登记的是当前路径，早年换格式可能留过别的扩展名，一并扫掉。
    // 没登记过也扫一遍，兜「文件在、登记丢」的账。
    let covers_dir = crate::app_paths::data_root(&app).join("playlist-covers");
    let pid_for_rm = pid.clone();
    let guard_rm = state.astral.clone();
    let _ = tauri::async_runtime::spawn_blocking(move || {
        guard_rm.with_session_epoch(epoch, || {
            for old_ext in ["png", "jpg", "webp"] {
                let _ = std::fs::remove_file(covers_dir.join(format!("{pid_for_rm}.{old_ext}")));
            }
            Ok(())
        })
    })
    .await;
    Ok(PlaylistCoverClearResult {
        cloud,
        message: cloud_message,
    })
}

/// clear_playlist_cover 的回执（与 PlaylistCoverSetResult 同口径，只是
/// 清除动作没有本地路径要带）。
#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlaylistCoverClearResult {
    /// synced=云端也已清除；offline=未登录跳过；failed=失败（见 message）
    pub cloud: String,
    /// failed 时的原因（后端原文）
    pub message: Option<String>,
}

/// 读本地歌单封面（playlists.cover_path 指向的图片），转 data URL 返回。
/// 未设置 / 不是本地自建歌单 / 文件已不在，都返回 null（前端回退默认图）。
#[tauri::command(rename = "get_playlist_cover")]
pub async fn cmd_get_playlist_cover(
    state: State<'_, AppState>,
    pid: String,
) -> Result<Option<String>, String> {
    use base64::Engine as _;
    let Some(db) = state.db.clone() else {
        return Ok(None);
    };
    let path = tauri::async_runtime::spawn_blocking(move || {
        db.with(|conn| crate::db::store::playlist_cover_path(conn, &pid))
    })
    .await
    .map_err(|e| format!("读取封面失败: {e}"))?
    .map_err(|e| format!("读取封面失败: {e}"))?
    .filter(|p| !p.is_empty());
    let Some(path) = path else {
        return Ok(None);
    };
    tauri::async_runtime::spawn_blocking(move || {
        let bytes = std::fs::read(&path).ok()?;
        let ext = std::path::Path::new(&path)
            .extension()
            .and_then(|e| e.to_str())
            .map(|e| e.to_ascii_lowercase())
            .unwrap_or_default();
        let mime = match ext.as_str() {
            "png" => "image/png",
            "webp" => "image/webp",
            _ => "image/jpeg",
        };
        Some(format!(
            "data:{mime};base64,{}",
            base64::engine::general_purpose::STANDARD.encode(bytes)
        ))
    })
    .await
    .map_err(|e| format!("读取封面失败: {e}"))
}

/// 删除本地歌单（id 参数传歌单 pid）。已登录时上送云端 remove（失败静默）。
#[tauri::command(rename = "delete_playlist")]
pub async fn cmd_delete_playlist(state: State<'_, AppState>, id: String) -> Result<(), String> {
    let Some(db) = state.db.clone() else {
        return Ok(());
    };
    let epoch = state.astral.session_epoch();
    let push_id = id.clone();
    let guard = state.astral.clone();
    let permit = tauri::async_runtime::spawn_blocking(move || {
        guard.with_session_epoch(epoch, || {
            db.with(|conn| crate::playlist_cloud::delete_playlist_and_capture_permit(conn, &id))
        })
    })
    .await
    .map_err(|e| format!("删除歌单失败: {e}"))?
    .map_err(|e| format!("删除歌单失败: {e}"))?;
    // 删除前捕获的 permit 直接复用；此时本机行已不在，禁止 fresh query 按 missing 放行。
    push_like_playlist(
        &state,
        epoch,
        "local",
        &push_id,
        PlaylistPushMetadata {
            name: "",
            pic: None,
        },
        "remove",
        Some(permit),
    )
    .await;
    Ok(())
}

#[tauri::command(rename = "list_my_playlists")]
pub async fn cmd_list_my_playlists(
    state: State<'_, AppState>,
) -> Result<Vec<PlaylistSummary>, String> {
    let Some(db) = state.db.clone() else {
        return Ok(Vec::new());
    };
    // 合并视图：本地歌单（platform=local）+ 收藏的在线歌单
    let result =
        tauri::async_runtime::spawn_blocking(move || db.with(crate::db::store::list_my_playlists))
            .await
            .map_err(|e| format!("读取我的歌单失败: {e}"))?;
    match &result {
        Ok(v) => log::debug!(
            "[db] 我的歌单 {} 条（本地 {} / 在线 {}）",
            v.len(),
            v.iter().filter(|p| p.platform == "local").count(),
            v.iter().filter(|p| p.platform != "local").count()
        ),
        Err(e) => log::warn!("[db] 读取我的歌单失败: {e}"),
    }
    result.map_err(|e| format!("读取我的歌单失败: {e}"))
}

#[tauri::command(rename = "get_playlist_tracks")]
pub async fn cmd_get_playlist_tracks(
    state: State<'_, AppState>,
    id: String,
) -> Result<Vec<Track>, String> {
    let Some(db) = state.db.clone() else {
        return Ok(Vec::new());
    };
    tauri::async_runtime::spawn_blocking(move || {
        db.with(|conn| crate::db::store::get_playlist_tracks(conn, &id))
    })
    .await
    .map_err(|e| format!("读取歌单曲目失败: {e}"))?
}

#[tauri::command(rename = "add_tracks_to_playlist")]
pub async fn cmd_add_tracks_to_playlist(
    state: State<'_, AppState>,
    id: String,
    tracks: Vec<Track>,
    session_epoch: Option<u64>,
) -> Result<usize, String> {
    let Some(db) = state.db.clone() else {
        return Ok(0);
    };
    // id 参数 = 歌单 pid（收藏进哪个歌单，云端就记哪个 pid）
    let epoch = session_epoch.unwrap_or_else(|| state.astral.session_epoch());
    let for_db = tracks.clone();
    let push_id = id.clone();
    let guard = state.astral.clone();
    let added = tauri::async_runtime::spawn_blocking(move || {
        guard.with_session_epoch(epoch, || {
            db.with(|conn| crate::playlist_io::add_imported_tracks(conn, &id, &for_db))
        })
    })
    .await
    .map_err(|e| format!("添加歌曲到歌单失败: {e}"))?
    .map_err(|e| format!("添加歌曲到歌单失败: {e}"))?;
    let items: Vec<(Track, String, Option<String>)> = tracks
        .iter()
        .map(|t| (t.clone(), "add".to_string(), Some(push_id.clone())))
        .collect();
    push_like_songs_batch(&state, epoch, items).await;
    Ok(added)
}

#[tauri::command(rename = "remove_track_from_playlist")]
pub async fn cmd_remove_track_from_playlist(
    state: State<'_, AppState>,
    id: String,
    track: Track,
) -> Result<(), String> {
    let Some(db) = state.db.clone() else {
        return Ok(());
    };
    let epoch = state.astral.session_epoch();
    let for_db = track.clone();
    let guard = state.astral.clone();
    let outcome = tauri::async_runtime::spawn_blocking(move || {
        guard.with_session_epoch(epoch, || {
            db.with(|conn| crate::db::store::remove_track_from_playlist(conn, &id, &for_db))
        })
    })
    .await
    .map_err(|e| format!("从歌单移除歌曲失败: {e}"))?
    .map_err(|e| format!("从歌单移除歌曲失败: {e}"))?;
    // 多归属下的云端策略与 remove_favorite 一致
    match outcome {
        crate::db::store::LikeRemoveOutcome::RemovedAll => {
            push_like_song(&state, epoch, &track, "remove", None).await;
        }
        crate::db::store::LikeRemoveOutcome::Rebound(next) => {
            push_like_song(&state, epoch, &track, "add", Some(&next)).await;
        }
        crate::db::store::LikeRemoveOutcome::DetachedOnly => {}
    }
    Ok(())
}

/// 批量从歌单移除曲目（歌单批量管理）。单首失败不中断整批（逐条记日志），
/// 返回实际移除的数量；云端推送策略与单曲版一致（逐首按 outcome 推）。
#[tauri::command(rename = "remove_tracks_from_playlist")]
pub async fn cmd_remove_tracks_from_playlist(
    state: State<'_, AppState>,
    id: String,
    tracks: Vec<Track>,
    session_epoch: Option<u64>,
) -> Result<u32, String> {
    if tracks.is_empty() {
        return Ok(0);
    }
    let Some(db) = state.db.clone() else {
        return Ok(0);
    };
    let epoch = session_epoch.unwrap_or_else(|| state.astral.session_epoch());
    // playlist_tracks 关联行在 remove_track_from_playlist 里无条件删除，
    // outcome 只决定云端怎么推（与单曲版同一条代码路径）
    let guard = state.astral.clone();
    let outcomes = tauri::async_runtime::spawn_blocking(move || {
        guard.with_session_epoch(epoch, || {
            db.with(|conn| {
                let mut out: Vec<(Track, crate::db::store::LikeRemoveOutcome)> =
                    Vec::with_capacity(tracks.len());
                for t in &tracks {
                    match crate::db::store::remove_track_from_playlist(conn, &id, t) {
                        Ok(o) => out.push((t.clone(), o)),
                        Err(e) => log::warn!("[playlist] 批量移除单曲失败 {}: {e}", t.id),
                    }
                }
                Ok(out)
            })
        })
    })
    .await
    .map_err(|e| format!("从歌单批量移除歌曲失败: {e}"))?
    .map_err(|e| format!("从歌单批量移除歌曲失败: {e}"))?;
    let removed = outcomes.len() as u32;
    // outcome 决定云端怎么推（与单曲版同一条策略），整批收集后分批上送：
    // remove 与 add 混在批里也安全——后端按数组顺序执行，批内后写必胜
    let mut items: Vec<(Track, String, Option<String>)> = Vec::with_capacity(outcomes.len());
    for (track, outcome) in outcomes {
        match outcome {
            crate::db::store::LikeRemoveOutcome::RemovedAll => {
                items.push((track, "remove".to_string(), None));
            }
            crate::db::store::LikeRemoveOutcome::Rebound(next) => {
                items.push((track, "add".to_string(), Some(next)));
            }
            crate::db::store::LikeRemoveOutcome::DetachedOnly => {}
        }
    }
    push_like_songs_batch(&state, epoch, items).await;
    Ok(removed)
}

// ---------- 下载管理（DESIGN §5.3） ----------
// 取址复用播放链路（含 10 分钟内存缓存），落盘走流式写入，进度写回 download_tasks。
//
// 下载目录：settings `download.dir` 优先；未设置时默认 `<安装目录>/Download`
// （exe 所在目录，currentUser 安装无需管理员即可写）。

/// 下载目录的 settings 键
const SETTING_DOWNLOAD_DIR: &str = "download.dir";

/// 同时下载数的 settings 键。用点号风格与 `download.dir` 对齐（settings 表里
/// 既有 `download.dir` 这种点号键，也有 `downloadNameFormat` 这种驼峰键，
/// 新键统一按点号走，别再增加一种风格）。
const SETTING_DOWNLOAD_CONCURRENCY: &str = "download.maxConcurrent";

/// 下载状态变化事件名（与 download 模块保持一致）
const EVENT_DOWNLOADS_CHANGED: &str = download::EVENT_DOWNLOADS_CHANGED;

/// 默认下载目录：安装目录（exe 所在目录）/ Download
fn default_download_dir() -> Result<std::path::PathBuf, String> {
    let exe = std::env::current_exe().map_err(|e| format!("定位安装目录失败: {e}"))?;
    let dir = exe
        .parent()
        .ok_or_else(|| "定位安装目录失败".to_string())?
        .join("Download");
    Ok(dir)
}

/// 当前生效的下载目录：用户自选 > 安装目录/Download。
/// `db` 传 None（无库模式）时按默认目录。pub(crate)：本地优先启动对账
/// （lib.rs setup）也用它定位扫描的下载目录。
pub(crate) fn download_dir_for(
    db: Option<&Arc<crate::db::Database>>,
) -> Result<std::path::PathBuf, String> {
    if let Some(db) = db
        && let Ok(Some(saved)) =
            db.with(|conn| crate::db::store::get_setting(conn, SETTING_DOWNLOAD_DIR))
        && !saved.trim().is_empty()
    {
        return Ok(std::path::PathBuf::from(saved));
    }
    default_download_dir()
}

fn download_dir(state: &AppState) -> Result<std::path::PathBuf, String> {
    download_dir_for(state.db.as_ref())
}

/// 文件名安全化：去掉 Windows 非法字符与控制符，保留中文，截断 80 字符。
fn sanitize_file_name(s: &str) -> String {
    let cleaned: String = s
        .chars()
        .filter(|c| {
            !matches!(c, '\\' | '/' | ':' | '*' | '?' | '"' | '<' | '>' | '|') && !c.is_control()
        })
        .collect();
    let trimmed = cleaned.trim().to_string();
    if trimmed.is_empty() {
        String::new()
    } else {
        trimmed.chars().take(80).collect()
    }
}

/// 该档位是否按无损落盘（URL 没给可用后缀时的兜底判据）。
///
/// 只认明确以 FLAC 容器交付的档位。注意 **不能写成 `quality != "128" && … != "320"`
/// 之外的「非数字即无损」**：dolby / atmos 一类的空间音频档交付的是 mp4/m4a 容器，
/// 兜底成 `.flac` 同样是虚标。档位是插件声明的开放字符串，新增档位时改这里。
fn is_lossless_quality(quality: &str) -> bool {
    matches!(quality, "flac" | "flac24bit" | "hires" | "master")
}

/// 从取址 URL 推断音频扩展名；URL 没有可用后缀时按音质兜底。
///
/// 无损地址各源都会带明确的 `.flac`，但 kw 的 `format=flac|mp3|aac` 在无无损源时
/// 会真的回退成 mp3，所以优先信 URL，信不过再退回音质映射。
///
/// 兜底必须用 `is_lossless_quality` 而不是 `quality == "flac"`：2026-10 加了
/// `flac24bit` 档后，QQ / kw 部分直链是带 query 的裸路径（URL 侧取不到后缀），
/// 旧写法会把一个真 24bit FLAC 落盘成 `.mp3`（比 mp3 存成 flac 更离谱）。
fn audio_ext_from_url(url: &str, quality: &str) -> String {
    let path = url.split(['?', '#']).next().unwrap_or(url);
    let segment = path.rsplit('/').next().unwrap_or("");
    if let Some((_, ext)) = segment.rsplit_once('.') {
        let ext = ext.to_ascii_lowercase();
        if matches!(
            ext.as_str(),
            "flac" | "mp3" | "m4a" | "aac" | "wav" | "ogg" | "opus" | "wma" | "ape" | "mp4"
        ) {
            return ext;
        }
    }
    if is_lossless_quality(quality) {
        "flac".to_string()
    } else {
        "mp3".to_string()
    }
}

/// 下载落盘/显示用的档位：实测档位非空时用它，否则退回请求档。
///
/// 取链时请求 flac 但线路只给 320k mp3 的情况真实存在（酷我 `format=flac`
/// 无无损源时会回退 mp3），落盘名若照请求档写就是虚标。包侧的
/// `snapQualityToMeasured` 按「实测字节 ÷ 时长」重标且**只降不升**，
/// 这里只负责在它没给结果（空串）时保持旧行为。
fn effective_download_quality(requested: &str, measured: &str) -> String {
    let measured = measured.trim();
    if measured.is_empty() {
        requested.to_string()
    } else {
        measured.to_string()
    }
}

/// 落库用的实测档位：空串（这次没测出来）→ `None`，否则 `Some(档位)`。
///
/// 与 `effective_download_quality` 是同一判据的两种投影：那个是「显示/命名用什么」，
/// 这个是「库里存什么」。存 `None` 而不是空串，是为了让「没测过」和
/// 「测出来叫空字符串」在数据层不可能混淆。
fn measured_quality_opt(measured: &str) -> Option<String> {
    let measured = measured.trim();
    if measured.is_empty() {
        None
    } else {
        Some(measured.to_string())
    }
}

/// 读取「下载文件名格式」设置：artist=歌手-歌名（默认），song=歌名-歌手。
/// 仅影响设置变更后新开始的下载；已存在的任务沿用原保存路径。
///
/// 取 `&Arc<Database>` 而不是 `&AppState`：调用方（`launch_download`）跑在
/// 后台任务里，手里只有 db 句柄。
fn download_name_format(db: &Arc<crate::db::Database>) -> String {
    let v = db
        .with(|c| {
            crate::db::store::get_setting(c, crate::settings_keys::SETTING_DOWNLOAD_NAME_FORMAT)
        })
        .ok()
        .flatten();
    match v.as_deref() {
        Some("song") => "song".to_string(),
        _ => "artist".to_string(),
    }
}

/// 生成不与现有文件冲突的下载路径：`歌手 - 歌名.<ext>`（或按 name_format 反转），重名加 (2) (3)…
/// 扩展名由取址 URL 决定，避免无损内容被写成 `.mp3`。
///
/// 等某个下载任务从登记表里退场（每 50ms 一次，上限 35s > CHUNK_TIMEOUT）。
///
/// 只在「删除任务 / 重新开始任务」这类必须独占文件的操作前调用：后台任务收工前
/// 释放 `.part` 文件句柄需要时间，抢在它前面删/建文件会静默失败或产生活跃的
/// 幽灵写入（见 `cmd_delete_download` 的注释）。
async fn wait_download_inactive(downloads: &crate::download::DownloadManager, id: &str) {
    const STEP_MS: u64 = 50;
    const MAX_MS: u64 = 35_000;
    let mut waited = 0u64;
    while downloads.is_active(id) && waited < MAX_MS {
        tokio::time::sleep(std::time::Duration::from_millis(STEP_MS)).await;
        waited += STEP_MS;
    }
    if downloads.is_active(id) {
        log::warn!("[download] 任务 {id} 在 {MAX_MS}ms 内仍未退场，继续删行（文件可能残留）");
    }
}

/// `name_format == "song"` 时用 `歌名 - 歌手`，其余（默认 "artist"）用 `歌手 - 歌名`。
fn unique_download_path(
    dir: &std::path::Path,
    track: &Track,
    quality: &str,
    url: &str,
    name_format: &str,
) -> std::path::PathBuf {
    let ext = audio_ext_from_url(url, quality);
    let base = {
        let named = if name_format == "song" {
            format!(
                "{} - {}",
                sanitize_file_name(&track.title),
                sanitize_file_name(&track.singer)
            )
        } else {
            format!(
                "{} - {}",
                sanitize_file_name(&track.singer),
                sanitize_file_name(&track.title)
            )
        };
        let name = if named.trim_matches([' ', '-']).is_empty() {
            // 歌名/歌手全被过滤掉时退回老格式（platform_id_quality）
            format!(
                "{}_{}_{}",
                track.platform,
                sanitize_file_name(&track.id),
                quality
            )
        } else {
            named
        };
        dir.join(format!("{name}.{ext}"))
    };
    // 判占用要连 .part 一起看：同一首歌的 128k / 320k 是两个下载任务（去重键是
    // 「曲目 + 音质」），而文件名不含音质、扩展名又都是 .mp3 → 两条任务会算出
    // 同一个 final_path/part_path。后者看到前者留下的 .part 就当续传，尾部校验
    // 失败后从零截断，把对方进度抹掉；并发时两边各写各的 offset，成品是字节混合
    // 的坏文件（评审，2026-10-29 修）。占位判断加上 .part 就能错开成 "(2)"。
    let taken = |p: &std::path::Path| p.exists() || crate::download::part_path_for(p).exists();
    if !taken(&base) {
        return base;
    }
    for n in 2..=99 {
        let stem = base.file_stem().and_then(|s| s.to_str()).unwrap_or("track");
        let candidate = dir.join(format!("{stem} ({n}).{ext}"));
        if !taken(&candidate) {
            return candidate;
        }
    }
    base
}

#[tauri::command(rename = "get_download_dir")]
pub async fn cmd_get_download_dir(state: State<'_, AppState>) -> Result<String, String> {
    download_dir(&state).map(|p| p.to_string_lossy().to_string())
}

/// 弹出系统文件夹选择框，选中后保存为下载目录并返回新路径（取消返回 None）。
#[tauri::command(rename = "choose_download_dir")]
pub async fn cmd_choose_download_dir(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
) -> Result<Option<String>, String> {
    use tauri_plugin_dialog::DialogExt;

    let picked = tauri::async_runtime::spawn_blocking(move || {
        app.dialog()
            .file()
            .set_title("选择下载保存位置")
            .blocking_pick_folder()
    })
    .await
    .map_err(|e| format!("打开文件夹选择框失败: {e}"))?;

    let Some(picked) = picked else {
        return Ok(None); // 用户取消
    };
    let path = match picked.into_path() {
        Ok(p) => p,
        Err(e) => return Err(format!("无效的文件夹路径: {e:?}")),
    };
    let path_str = path.to_string_lossy().to_string();
    if let Some(db) = &state.db {
        db.with(|conn| crate::db::store::set_setting(conn, SETTING_DOWNLOAD_DIR, &path_str))
            .map_err(|e| e.to_string())?;
    }
    Ok(Some(path_str))
}

/// 重置下载目录为默认（安装目录/Download），返回重置后的路径。
#[tauri::command(rename = "reset_download_dir")]
pub async fn cmd_reset_download_dir(state: State<'_, AppState>) -> Result<String, String> {
    if let Some(db) = &state.db {
        db.with(|conn| crate::db::store::set_setting(conn, SETTING_DOWNLOAD_DIR, ""))
            .map_err(|e| e.to_string())?;
    }
    let dir = download_dir(&state)?;
    Ok(dir.to_string_lossy().to_string())
}

/// 读取「同时下载数」。
///
/// 内存里的闸门是**权威值**：命令会立刻改它，所以用户刚点完设置就再打开设置页，
/// 不该被库里那条还没写完（或写失败）的记录盖回去。数据库只是持久化副本。
/// 启动时由 `lib.rs` 从库里读一次喂给闸门（`load_download_concurrency`）。
/// 设置「本窗口」WebView2 的内存目标档位（Windows）。
///
/// 前端在 `document.hidden` 变 true 时传 low=true，恢复可见传 false
/// （src/entries/boot.ts 的 installHiddenPause）。降档期间浏览器会主动
/// 回收可丢弃的缓存，代价是恢复后头一两帧重绘；这是拿一点延迟换后台内存。
///
/// 失败一律吞掉：`with_webview` 在窗口销毁竞态里会返回 Err，老运行时
/// （< 1.0.2210）没有 ICoreWebView2_19，cast 也会失败。档位只是顺手省点
/// 内存，不该让前端看到报错。
#[tauri::command(rename = "set_webview_memory_low")]
pub fn cmd_set_webview_memory_low(window: tauri::WebviewWindow, low: bool) {
    crate::webview_mem::set_low(&window, low);
}

#[tauri::command(rename = "get_download_concurrency")]
pub async fn cmd_get_download_concurrency(state: State<'_, AppState>) -> Result<usize, String> {
    Ok(state.downloads.concurrency())
}

/// 设置「同时下载数」（1–6，越界夹紧）。
///
/// 三件事必须一起做，少一件都会出现「设置了不生效」：
/// 1. 改内存闸门 —— 立刻影响正在排队的任务（提高上限会当场叫醒排队者）；
/// 2. 写 settings 表 —— 下次启动还在（写失败只记日志，不打断用户）；
/// 3. 广播 `downloads-changed` —— 下载页要按新并发数刷新「排队中」的展示。
#[tauri::command(rename = "set_download_concurrency")]
pub async fn cmd_set_download_concurrency(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    n: usize,
) -> Result<usize, String> {
    let n = download::clamp_concurrency(n);
    state.downloads.set_concurrency(n);

    if let Some(db) = state.db.clone() {
        let value = n.to_string();
        // 写库失败不影响本次设置生效（内存已改），只记日志提示
        let saved = tauri::async_runtime::spawn_blocking(move || {
            db.with(|conn| {
                crate::db::store::set_setting(conn, SETTING_DOWNLOAD_CONCURRENCY, &value)
            })
        })
        .await
        .map_err(|e| format!("保存同时下载数失败: {e}"))?;
        if let Err(e) = saved {
            log::warn!("[download] 同时下载数写入设置失败: {e}");
        }
    }

    let _ = app.emit(EVENT_DOWNLOADS_CHANGED, ());
    Ok(n)
}

/// 启动时把库里存的同时下载数读出来喂给闸门。
///
/// 返回 `None` = 库里没存过（沿用默认值 3）或存的不是合法数字。
pub fn load_download_concurrency(db: &crate::db::Database) -> Result<Option<usize>, String> {
    let raw = db
        .with(|conn| crate::db::store::get_setting(conn, SETTING_DOWNLOAD_CONCURRENCY))
        .map_err(|e| e.to_string())?;
    Ok(raw.and_then(|s| s.trim().parse::<usize>().ok()))
}

#[tauri::command(rename = "list_downloads")]
pub async fn cmd_list_downloads(state: State<'_, AppState>) -> Result<Vec<DownloadTask>, String> {
    let Some(db) = state.db.clone() else {
        return Ok(Vec::new());
    };
    tauri::async_runtime::spawn_blocking(move || db.with(crate::db::store::list_download_tasks))
        .await
        .map_err(|e| format!("读取下载列表失败: {e}"))?
}

/// 删除下载任务。`delete_file = true` 时连同成品文件与未写完的 `.part` 一起删。
/// 任务仍在下载中时先请求取消，避免删了记录后台还在写文件。
#[tauri::command(rename = "delete_download")]
pub async fn cmd_delete_download(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    id: String,
    delete_file: bool,
) -> Result<(), String> {
    let Some(db) = state.db.clone() else {
        return Ok(());
    };
    state.downloads.request_stop(&id);
    // 等后台任务真的退场：request_stop 只置旗标（download.rs），任务要等到下一个
    // chunk 边界才收工（卡在网络读上最长 CHUNK_TIMEOUT=30s）。以前这里抢在任务
    // 仍在飞的时候删行 + 删文件：Windows 上 .part 还被 writer 持有（无
    // FILE_SHARE_DELETE），remove_file 静默失败 → .part 变永久垃圾；若删除发生在
    // 成品 rename 之前，成品随后又被创建回来，而账本还回填成「已下载」
    // （评审，2026-10-29 修）。
    wait_download_inactive(&state.downloads, &id).await;

    let (path, part) = tauri::async_runtime::spawn_blocking({
        let id = id.clone();
        let db = Arc::clone(&db);
        move || {
            db.with(|conn| {
                let task = crate::db::store::download_task_by_id(conn, &id)?;
                let part = task.as_ref().and_then(|t| t.part_path.clone());
                let removed = crate::db::store::delete_download_task(conn, &id)?;
                Ok::<_, rusqlite::Error>((removed, part))
            })
        }
    })
    .await
    .map_err(|e| format!("删除下载任务失败: {e}"))??;

    if delete_file
        && let Some(p) = path
    {
        // 文件真删掉了才同步删账本（本地优先 §7.13）：删失败说明文件还在
        //（被占用/权限），账本留着它就还能离线播；文件不在账本里时这条
        // 删除是空操作（下载目录外的手动文件）
        if std::fs::remove_file(&p).is_ok() {
            let _ = db.with(|c| crate::db::store::remove_download_file_by_path(c, &p));
        }
    }
    // 无论是否删成品，临时文件都该清掉：任务已经不存在了，留着只是垃圾
    if let Some(p) = part {
        let _ = std::fs::remove_file(&p);
    }
    let _ = app.emit(EVENT_DOWNLOADS_CHANGED, ());
    Ok(())
}

/// 批量删除下载任务（多选后用）。语义同 `cmd_delete_download`：
/// `delete_file = true` 时连成品文件一起删，`.part` 临时文件一律清掉。
/// 返回删除的记录条数（已在列表里不存在的 id 不计入）。
#[tauri::command(rename = "delete_downloads")]
pub async fn cmd_delete_downloads(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    ids: Vec<String>,
    delete_file: bool,
) -> Result<usize, String> {
    let ids: Vec<String> = ids.into_iter().filter(|s| !s.trim().is_empty()).collect();
    if ids.is_empty() {
        return Ok(0);
    }
    // 下载中的先请求取消，避免删了记录后台还在写文件
    for id in &ids {
        state.downloads.request_stop(id);
    }
    let Some(db) = state.db.clone() else {
        return Ok(0);
    };

    let files = tauri::async_runtime::spawn_blocking({
        let ids = ids.clone();
        let db = Arc::clone(&db);
        move || db.with(|conn| crate::db::store::delete_download_tasks(conn, &ids))
    })
    .await
    .map_err(|e| format!("批量删除下载任务失败: {e}"))??;

    for (path, part) in &files {
        if delete_file
            && let Some(p) = path
        {
            // 文件真删掉了才同步删账本（本地优先 §7.13，同单删语义）
            if std::fs::remove_file(p).is_ok() {
                let _ = db.with(|c| crate::db::store::remove_download_file_by_path(c, p));
            }
        }
        if let Some(p) = part {
            let _ = std::fs::remove_file(p);
        }
    }
    let _ = app.emit(EVENT_DOWNLOADS_CHANGED, ());
    Ok(files.len())
}

/// 已下载完成的曲目 db 主键集合（形如 `wyy:123`），前端据此给列表打「已下载」标。
#[tauri::command(rename = "list_downloaded_track_ids")]
pub async fn cmd_list_downloaded_track_ids(
    state: State<'_, AppState>,
) -> Result<Vec<String>, String> {
    let Some(db) = state.db.clone() else {
        return Ok(Vec::new());
    };
    tauri::async_runtime::spawn_blocking(move || db.with(crate::db::store::downloaded_track_ids))
        .await
        .map_err(|e| format!("读取已下载列表失败: {e}"))?
}

/// 开始下载一首歌，返回任务 id。**只入队，不取址**。
///
/// 播放地址是音源侧限时签发的：入队时就取好，排在队尾等轮到再下，八成
/// 已过期；批量点下载还会立刻打出 N 个取址请求，把并发闸门甩在身后。
/// 所以这里只建 pending 任务就返回（part 路径、实测档位都还没有，取址后
/// 由 `launch_download` 补写）；取址挪到 `launch_download` 里「排队拿到
/// 并发位之后」才做 —— 与「继续 / 重试」同一条链路，轮到哪首取哪首。
///
/// 代价是取址失败发生在后台。早前版本因此刻意「先取址再建任务」（否则
/// 任务永远停在「等待中」）；现在取址失败会在 `launch_download` 里落成
/// failed 终态（带原因）并广播，列表里看得到、点「重试」能重来。
/// 去重：同曲目同音质已有未取消的任务（含已完成）直接复用，不重复下载。
#[tauri::command(rename = "start_download")]
pub async fn cmd_start_download(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    track: Track,
    quality: Quality,
) -> Result<String, String> {
    if track.platform.is_local() {
        return Err("本地歌曲无需下载".to_string());
    }
    let Some(db) = state.db.clone() else {
        return Err("数据库不可用".to_string());
    };
    let q_str = quality_str(&quality).to_string();

    // 去重先查：命中就复用原任务（已完成也复用，避免重复占空间）
    let db_id = crate::db::store::db_track_id(&track);
    let existing = tauri::async_runtime::spawn_blocking({
        let db = Arc::clone(&db);
        let db_id = db_id.clone();
        let q = q_str.clone();
        move || db.with(|c| crate::db::store::find_download_task(c, &db_id, &q))
    })
    .await
    .map_err(|e| format!("查询下载任务失败: {e}"))??;
    if let Some(task) = existing {
        log::info!(
            "[download] 已有任务 {}，复用（status={}）",
            task.id,
            task.status
        );
        return Ok(task.id);
    }

    // 下载目录先于建任务：目录都拿不到就别留一条永远起不来的 pending。
    let dir = download_dir(&state)?;

    // 只入队：part_path / actual_quality 都要等取址之后才知道，先存 NULL
    // （NULL = 还没轮到取址，与空串「取了但没有」分开，口径同 actual_quality）。
    let task_id = tauri::async_runtime::spawn_blocking({
        let db = Arc::clone(&db);
        let t = track.clone();
        let q = q_str.clone();
        move || db.with(|conn| crate::db::store::create_download_task(conn, &t, &q, None, None))
    })
    .await
    .map_err(|e| format!("创建下载任务失败: {e}"))??;

    let app_for_job = app.clone();
    let db_for_job = Arc::clone(&db);
    let manager = Arc::clone(&state.downloads);
    let url_cache = Arc::clone(&state.url_cache);
    let task_for_job = task_id.clone();
    // 进闸门之前先占住登记表：`launch_download` 里的 `begin` 会复用这个旗标，
    // 所以从「任务已建」这一刻起，暂停 / 取消就能打断它（含还在排队的时候）。
    manager.reserve(&task_for_job);
    tauri::async_runtime::spawn(async move {
        let result = launch_download(
            app_for_job,
            db_for_job,
            manager,
            url_cache,
            task_for_job,
            track,
            quality,
            dir,
            None,
        )
        .await;
        if let Err(e) = result {
            log::warn!("[download] 任务失败: {e}");
        }
    });

    Ok(task_id)
}

/// 暂停下载：请求停止后台写入，状态落 `paused`，保留 `.part` 以便续传。
#[tauri::command(rename = "pause_download")]
pub async fn cmd_pause_download(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    id: String,
) -> Result<(), String> {
    let Some(db) = state.db.clone() else {
        return Err("数据库不可用".to_string());
    };
    state.downloads.request_stop(&id);
    set_download_state(
        &db,
        &id,
        download::status::PAUSED,
        Some("已暂停，点击「继续」接着下载"),
    )
    .await?;
    let _ = app.emit(EVENT_DOWNLOADS_CHANGED, ());
    Ok(())
}

/// 继续 / 重试下载：重置进度后按原 `.part` 断点续传（服务端不支持则整包重来）。
#[tauri::command(rename = "resume_download")]
pub async fn cmd_resume_download(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    id: String,
) -> Result<(), String> {
    relaunch_download(app, &state, id).await
}

/// 重试失败 / 已取消的下载（与「继续」同一条链路，语义上区分便于前端文案）。
#[tauri::command(rename = "retry_download")]
pub async fn cmd_retry_download(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    id: String,
) -> Result<(), String> {
    relaunch_download(app, &state, id).await
}

/// 取消下载：请求停止并删除 `.part`，状态落 `canceled`。
#[tauri::command(rename = "cancel_download")]
pub async fn cmd_cancel_download(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    id: String,
) -> Result<(), String> {
    let Some(db) = state.db.clone() else {
        return Err("数据库不可用".to_string());
    };
    state.downloads.request_stop(&id);
    if let Ok(Some(task)) = db.with(|c| crate::db::store::download_task_by_id(c, &id))
        && let Some(p) = task.part_path
    {
        let _ = std::fs::remove_file(p);
    }
    set_download_state(&db, &id, download::status::CANCELED, None).await?;
    let _ = app.emit(EVENT_DOWNLOADS_CHANGED, ());
    Ok(())
}

/// 批量暂停（下载页多选用）。先逐个请求停止，再一次性把仍在进行的行
/// （pending / downloading）落成 paused（过滤在 store 层，见 pause_download_tasks）。
/// 返回实际暂停的条数，让前端能提示「已暂停 N 个」。
#[tauri::command(rename = "pause_downloads")]
pub async fn cmd_pause_downloads(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    ids: Vec<String>,
) -> Result<usize, String> {
    let Some(db) = state.db.clone() else {
        return Err("数据库不可用".to_string());
    };
    for id in &ids {
        state.downloads.request_stop(id);
    }
    let paused = tauri::async_runtime::spawn_blocking(move || {
        db.with(|c| crate::db::store::pause_download_tasks(c, &ids))
    })
    .await
    .map_err(|e| format!("批量暂停失败: {e}"))??;
    let _ = app.emit(EVENT_DOWNLOADS_CHANGED, ());
    Ok(paused)
}

/// 批量取消（下载页多选用）。与单条取消同语义：停止 + 删 `.part` + 落 canceled，
/// 只对仍在进行 / 暂停中的任务生效，返回实际取消的条数。
#[tauri::command(rename = "cancel_downloads")]
pub async fn cmd_cancel_downloads(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    ids: Vec<String>,
) -> Result<usize, String> {
    let Some(db) = state.db.clone() else {
        return Err("数据库不可用".to_string());
    };
    for id in &ids {
        state.downloads.request_stop(id);
    }
    let (canceled, parts) = tauri::async_runtime::spawn_blocking(move || {
        db.with(|c| crate::db::store::cancel_download_tasks(c, &ids))
    })
    .await
    .map_err(|e| format!("批量取消失败: {e}"))??;
    // `.part` 取消后没有续传价值，删掉；文件不在就当已删（与单条取消一致）
    for p in parts {
        let _ = std::fs::remove_file(p);
    }
    let _ = app.emit(EVENT_DOWNLOADS_CHANGED, ());
    Ok(canceled)
}

/// 批量继续 / 重试（下载页多选用）。逐条走 relaunch_download：与单条「继续 /
/// 重试」完全同链路，排队等并发位由闸门自己排，恢复多少都不会突破同时下载数。
/// 返回实际续上的条数；个别任务（已完成 / 不存在）跳过不算失败，
/// 只有全部失败才把首个错误抛给前端。
#[tauri::command(rename = "resume_downloads")]
pub async fn cmd_resume_downloads(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    ids: Vec<String>,
) -> Result<usize, String> {
    let mut resumed = 0;
    let mut first_err: Option<String> = None;
    for id in ids {
        match relaunch_download(app.clone(), &state, id).await {
            Ok(()) => resumed += 1,
            Err(e) => {
                log::warn!("[download] 批量继续跳过: {e}");
                first_err.get_or_insert(e);
            }
        }
    }
    let _ = app.emit(EVENT_DOWNLOADS_CHANGED, ());
    if resumed == 0
        && let Some(e) = first_err
    {
        return Err(e);
    }
    Ok(resumed)
}

/// 把前端取到的歌词写进下载成品（内嵌标签或 `.lrc`，跟随「下载存储方式」）。
/// 下载完成时 Rust 侧会先存一次本地缓存词（见 launch_download 的
/// save_download_extras）；这条命令兜另一种情况：下载完成当时本地还没有
/// 歌词，之后播放 / 取词拿到再补写。
#[tauri::command(rename = "write_download_lyric")]
pub async fn cmd_write_download_lyric(
    state: State<'_, AppState>,
    id: String,
    lrc: String,
) -> Result<(), String> {
    let Some(db) = state.db.clone() else {
        return Err("数据库不可用".to_string());
    };
    if lrc.trim().is_empty() {
        return Ok(()); // 纯音乐 / 空词不落文件
    }
    // 存储方式要在 db 被 move 进任务查询闭包之前读出来
    let storage = download::download_storage(&db).await;
    let task = tauri::async_runtime::spawn_blocking(move || {
        db.with(|c| crate::db::store::download_task_by_id(c, &id))
    })
    .await
    .map_err(|e| format!("读取下载任务失败: {e}"))??
    .ok_or_else(|| "下载任务不存在".to_string())?;
    if task.status != download::status::DONE {
        return Err("该任务尚未下载完成".to_string());
    }
    let Some(file) = task.file_path else {
        return Err("该任务没有音频文件".to_string());
    };
    let audio_path = std::path::PathBuf::from(&file);
    // embed（默认）：歌词写进音频标签；格式不支持 / 写入失败降级回 .lrc，
    // 与下载完成时的降级口径一致
    if storage == download::StorageMode::Embed {
        let p = audio_path.clone();
        let lrc_for_embed = lrc.clone();
        let outcome = tauri::async_runtime::spawn_blocking(move || {
            crate::embed::update_embedded_lyric(&p, &lrc_for_embed)
        })
        .await
        .map_err(|e| format!("内嵌歌词失败: {e}"))?;
        match outcome {
            crate::embed::EmbedOutcome::Done => return Ok(()),
            crate::embed::EmbedOutcome::Skipped(why) => {
                log::info!("[download] 歌词内嵌跳过（{why}），改写 .lrc");
            }
            crate::embed::EmbedOutcome::Failed(why) => {
                log::warn!("[download] 歌词内嵌失败（{why}），改写 .lrc");
            }
        }
    }
    let path = audio_path.with_extension("lrc");
    tauri::async_runtime::spawn_blocking(move || std::fs::write(&path, lrc.as_bytes()))
        .await
        .map_err(|e| format!("写入歌词失败: {e}"))?
        .map_err(|e| format!("写入歌词失败: {e}"))?;
    Ok(())
}

/// 生成 explorer 的 `/select,` 参数。explorer 不按标准 argv 解析：路径必须
/// **紧跟逗号**并被双引号包住，写成 `/select,<裸路径>` 会被空格截断，
/// 资源管理器退回默认目录而不选中文件。
#[cfg(any(target_os = "windows", test))]
fn explorer_select_arg(path: &str) -> String {
    format!("/select,\"{path}\"")
}

/// 在系统文件管理器中定位文件（Windows 用 `explorer /select,`）。
/// 文件不存在直接返回 Err，由调用方给出可读提示；下载管理与本地曲库共用。
/// - macOS：`open -R`（Finder 打开父目录并选中该文件）。
/// - Linux：优先走 D-Bus `org.freedesktop.FileManager1.ShowItems`（GNOME Files /
///   Dolphin 等都实现了该接口，效果与 explorer /select 等价）；接口不在时
///   回落 `xdg-open` 打开父目录（不选中，但至少能到地方）。路径按 RFC 3986
///   做最小转义（空格、`#`、`?`、`%` 会破坏 file:// URI 解析）。
///
/// **这是阻塞实现**：Linux 分支的 `dbus-send … .output()` 要等对端回包（最长到
/// D-Bus 超时）。命令层必须走下面的 [`reveal_in_file_manager`]（内部
/// `spawn_blocking`），不要在 async 函数里直接调这个 —— 会把 tokio worker 占住。
fn reveal_in_file_manager_blocking(path: &str) -> Result<(), String> {
    if !std::path::Path::new(path).exists() {
        return Err("文件已不存在（可能被移动或删除）".to_string());
    }
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        std::process::Command::new("explorer")
            .raw_arg(explorer_select_arg(path))
            .spawn()
            .map_err(|e| format!("打开资源管理器失败: {e}"))?;
    }
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg("-R")
            .arg(path)
            .spawn()
            .map_err(|e| format!("打开 Finder 失败: {e}"))?;
    }
    #[cfg(target_os = "linux")]
    {
        let uri = format!("file://{}", percent_encode_path(path));
        let shown = std::process::Command::new("dbus-send")
            .args([
                "--session",
                "--print-reply",
                "--dest=org.freedesktop.FileManager1",
                "--type=method_call",
                "/org/freedesktop/FileManager1",
                "org.freedesktop.FileManager1.ShowItems",
            ])
            .arg(format!("array:string:{uri}"))
            .arg("string:")
            .output();
        match shown {
            Ok(out) if out.status.success() => {}
            _ => {
                // FileManager1 不在（无桌面文件管理器接该接口）：打开父目录兜底
                let parent = std::path::Path::new(path)
                    .parent()
                    .map(|p| p.to_path_buf())
                    .unwrap_or_else(|| std::path::PathBuf::from("."));
                std::process::Command::new("xdg-open")
                    .arg(&parent)
                    .spawn()
                    .map_err(|e| format!("打开文件管理器失败: {e}"))?;
            }
        }
    }
    #[allow(unused_variables)]
    Ok(())
}

/// [`reveal_in_file_manager_blocking`] 的 async 包装：把整段（含存在性检查与
/// 进程启动 / D-Bus 等待）挪到 blocking 线程池，命令层只 await。
async fn reveal_in_file_manager(path: &str) -> Result<(), String> {
    let path = path.to_string();
    tauri::async_runtime::spawn_blocking(move || reveal_in_file_manager_blocking(&path))
        .await
        .map_err(|e| format!("打开文件管理器失败: {e}"))?
}

/// Linux file:// URI 的最小百分号转义：只转义会破坏 URI 结构的字符，
/// 保留 UTF-8 原文（D-Bus 与文件管理器都按 UTF-8 解析）。
#[cfg(target_os = "linux")]
fn percent_encode_path(path: &str) -> String {
    let mut out = String::with_capacity(path.len());
    for ch in path.chars() {
        match ch {
            ' ' | '#' | '?' | '%' | '"' | '\\' | '<' | '>' | '{' | '}' | '|' | '^' | '`' => {
                out.push_str(&format!("%{:02X}", ch as u32));
            }
            _ => out.push(ch),
        }
    }
    out
}

/// 打开日志文件夹（设置页「通用 → 诊断」用；运维排查的入口）。
#[tauri::command(rename = "reveal_logs")]
pub async fn cmd_reveal_logs() -> Result<(), String> {
    let Some(dir) = crate::file_logger::logs_dir() else {
        return Err("本次运行未启用文件日志（日志目录不可用）".to_string());
    };
    if !dir.exists() {
        let _ = std::fs::create_dir_all(&dir);
    }
    #[cfg(target_os = "windows")]
    {
        std::process::Command::new("explorer")
            .arg(&dir)
            .spawn()
            .map_err(|e| format!("打开日志文件夹失败: {e}"))?;
        Ok(())
    }
    #[cfg(not(target_os = "windows"))]
    {
        #[cfg(target_os = "macos")]
        let program = "open";
        #[cfg(target_os = "macos")]
        let open_fail = "open 命令失败";
        #[cfg(not(any(target_os = "macos", target_os = "windows")))]
        let program = "xdg-open";
        #[cfg(not(any(target_os = "macos", target_os = "windows")))]
        let open_fail = "xdg-open 命令失败（桌面环境可能未安装 xdg-utils）";
        std::process::Command::new(program)
            .arg(&dir)
            .spawn()
            .map(|_| ())
            .map_err(|e| format!("打开日志文件夹失败（{open_fail}）：{e}"))
    }
}

/// 前端日志落盘：`@/lib/logger` 把 JS 侧四级日志转写进文件日志，
/// release 下前端崩溃才不只有 settings 表里一条 lastError。
///
/// 级别认不出来时按 **debug** 记：前端加了新档而这里没跟上，日志只会更安静，
/// 不会把 warn/error 的文件给刷满。
#[tauri::command(rename = "write_log")]
pub async fn cmd_write_log(level: String, message: String) -> Result<(), String> {
    // 截断防线：异常时的循环报错或超大 stack 不能把日志文件刷爆
    let message: String = message.chars().take(4000).collect();
    match level.as_str() {
        "error" => log::error!("[frontend] {message}"),
        "warn" => log::warn!("[frontend] {message}"),
        "info" => log::info!("[frontend] {message}"),
        _ => log::debug!("[frontend] {message}"),
    }
    Ok(())
}

/// 把前端生成的图片（base64）写到指定路径（分享卡片「保存为 PNG」）。
///
/// 为什么不走 fs 插件：项目只装了 dialog 插件，没有 fs 插件；而保存路径已经由
/// `plugin:dialog|save` 让用户当面选过，写盘这一步交给 Rust 更直接，也不必为它
/// 再给前端开一条文件系统能力。
///
/// 只写 base64 解码后的原始字节，不解析扩展名/不做目录穿越处理 —— 路径来自系统
/// 保存对话框，用户自己看得见选了哪。
#[tauri::command(rename = "save_binary_file")]
pub async fn cmd_save_binary_file(path: String, data: String) -> Result<(), String> {
    use base64::Engine as _;
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(data.trim())
        .map_err(|e| format!("图片数据解码失败: {e}"))?;

    tauri::async_runtime::spawn_blocking(move || {
        std::fs::write(&path, &bytes).map_err(|e| format!("写入文件失败: {e}"))
    })
    .await
    .map_err(|e| format!("写入文件失败: {e}"))?
}

/// 删除本地音频文件（幂等：文件本就不在视为已删除）。返回本次是否真的删掉了文件。
fn remove_local_file(path: &str) -> Result<bool, String> {
    match std::fs::remove_file(path) {
        Ok(()) => Ok(true),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(format!("删除文件失败: {e}")),
    }
}

/// 在资源管理器中定位已下载文件（Windows 用 explorer /select）。
#[tauri::command(rename = "reveal_download")]
pub async fn cmd_reveal_download(state: State<'_, AppState>, id: String) -> Result<(), String> {
    let Some(db) = state.db.clone() else {
        return Err("数据库不可用".to_string());
    };
    let task = tauri::async_runtime::spawn_blocking(move || {
        db.with(|c| crate::db::store::download_task_by_id(c, &id))
    })
    .await
    .map_err(|e| format!("读取下载任务失败: {e}"))??;
    let path = task
        .and_then(|t| t.file_path)
        .ok_or_else(|| "文件尚未下载完成".to_string())?;
    reveal_in_file_manager(&path).await
}

/// 把任务状态写库（暂停 / 取消这类由命令层决定的状态）。
async fn set_download_state(
    db: &Arc<crate::db::Database>,
    id: &str,
    status: &str,
    error: Option<&str>,
) -> Result<(), String> {
    let id = id.to_string();
    let status = status.to_string();
    let error = error.map(str::to_string);
    let db = Arc::clone(db);
    tauri::async_runtime::spawn_blocking(move || {
        db.with(|c| crate::db::store::set_download_status(c, &id, &status, error.as_deref()))
    })
    .await
    .map_err(|e| format!("更新下载状态失败: {e}"))?
}

/// 「继续 / 重试」共用实现：读原任务参数 → 重置 → 重新取址并断点续传。
async fn relaunch_download(
    app: tauri::AppHandle,
    state: &State<'_, AppState>,
    id: String,
) -> Result<(), String> {
    let Some(db) = state.db.clone() else {
        return Err("数据库不可用".to_string());
    };
    let task = tauri::async_runtime::spawn_blocking({
        let db = Arc::clone(&db);
        let id = id.clone();
        move || db.with(|c| crate::db::store::download_task_by_id(c, &id))
    })
    .await
    .map_err(|e| format!("读取下载任务失败: {e}"))??
    .ok_or_else(|| "下载任务不存在".to_string())?;

    if task.status == download::status::DONE {
        return Err("该歌曲已下载完成".to_string());
    }
    if state.downloads.is_active(&id) {
        // 登记表里还有这个 id ≠ 它真的在下载：暂停只置取消旗标，后台任务要等到
        // 下一个 chunk 边界才收工（卡在网络读上最长 30s）。这期间点「继续」如果
        // 直接 Ok 返回，等于把用户的操作静默吞掉——任务永远不重启、DB 停在 paused，
        // 而批量继续还会把它算进「已继续 N 个」（评审，2026-10-29 修）。
        // 先有界等它退场；真等不到就明确报错，不假装成功。
        wait_download_inactive(&state.downloads, &id).await;
        if state.downloads.is_active(&id) {
            return Err("上一次下载还没停下来，请稍后再试".to_string());
        }
    }

    let quality = parse_provider_quality(&task.quality)
        .ok_or_else(|| format!("未知音质: {}", task.quality))?;
    let dir = download_dir(state)?;

    tauri::async_runtime::spawn_blocking({
        let db = Arc::clone(&db);
        let id = id.clone();
        move || db.with(|c| crate::db::store::reset_download_for_retry(c, &id))
    })
    .await
    .map_err(|e| format!("重置下载任务失败: {e}"))??;

    let app_for_job = app.clone();
    let db_for_job = Arc::clone(&db);
    let manager = Arc::clone(&state.downloads);
    let url_cache = Arc::clone(&state.url_cache);
    let track = task.track.clone();
    let existing_part = task.part_path.clone();
    let task_id = id.clone();
    // 同 cmd_start_download：spawn 前先占登记表，排队期间也能被暂停 / 取消打断
    manager.reserve(&task_id);

    tauri::async_runtime::spawn(async move {
        let result = launch_download(
            app_for_job,
            db_for_job,
            manager,
            url_cache,
            task_id,
            track,
            quality,
            dir,
            existing_part,
        )
        .await;
        if let Err(e) = result {
            log::warn!("[download] 续传失败: {e}");
        }
    });

    Ok(())
}

/// 排队取址 + 下载的实际执行：等并发位 → 取址 → 定路径 → 交给下载器。
///
/// 「继续 / 重试」走这里；「开始下载」自 2026-11 只入队不取址，也走这里
/// （见 `cmd_start_download`）：地址是限时签名的，必须等真正轮到这首才取。
#[allow(clippy::too_many_arguments)]
async fn launch_download(
    app: tauri::AppHandle,
    db: Arc<crate::db::Database>,
    manager: Arc<DownloadManager>,
    url_cache: Arc<PlayUrlCache>,
    task_id: String,
    track: Track,
    quality: Quality,
    dir: PathBuf,
    existing_part: Option<String>,
) -> Result<(), String> {
    // 先占并发位再取址：取址也是对音源的一次请求，批量入队 / 批量「继续」
    // 二十个任务时不能把二十个取址请求一起打出去 —— 那正是并发闸门要防的事。
    // 排队期间被暂停 / 取消（begin 返回 None）时直接收工：终态已由命令层写好。
    let Some(slot) = manager.begin(&task_id).await else {
        return Ok(());
    };

    let resolved = match resolve_play_url_script(
        &app, &url_cache, &track, quality.clone(), crate::provider::url_cache::PlayPurpose::Download, None,
    ).await {
        Ok(r) => r,
        Err(e) => {
            // 取址失败必须摘掉登记表：否则 `is_active` 永远为真，用户点「继续」
            // 会被当成重复点击直接忽略，任务卡死在失败态再也起不来。
            manager.release(&task_id);
            // 「只入队」后取址发生在后台，失败必须亮出来（落 failed + 广播），
            // 否则任务永远停在「等待中」、列表里也看不到原因 —— 这正是早前
            // 版本「先取址再建任务」要防的事，现在换成后台落终态来防。
            // 取址期间用户点了暂停 / 取消的除外：终态以用户操作为准，不覆盖。
            if !slot.cancel.load(std::sync::atomic::Ordering::SeqCst) {
                let msg = format!("取播放地址失败: {e}");
                let _ =
                    set_download_state(&db, &task_id, download::status::FAILED, Some(&msg)).await;
                let _ = app.emit(EVENT_DOWNLOADS_CHANGED, ());
            }
            return Err(format!("取播放地址失败: {e}"));
        }
    };
    let url = resolved.url;
    let referer = resolved.referer;
    let declared_size = resolved.size;
    // 实测档位：命名与落库共用同一判据（空串 → None，退回请求档）
    let actual_quality = measured_quality_opt(&resolved.actual_quality);

    // 有历史 `.part` 就沿用（路径里含原扩展名，成品名也据此还原，保持一致）
    let (final_path, part_path) = match existing_part.filter(|p| !p.trim().is_empty()) {
        Some(p) => {
            let final_path = PathBuf::from(p.strip_suffix(".part").unwrap_or(&p));
            (final_path, PathBuf::from(&p))
        }
        None => {
            let name_fmt = download_name_format(&db);
            // 命名用实测档位（判据见 effective_download_quality），
            // 避免请求 flac 实际 mp3 时虚标
            let named_quality =
                effective_download_quality(quality_str(&quality), &resolved.actual_quality);
            let final_path = unique_download_path(&dir, &track, &named_quality, &url, &name_fmt);
            let part = download::part_path_for(&final_path);
            (final_path, part)
        }
    };
    let part_str = part_path.to_string_lossy().to_string();
    let id_for_db = task_id.clone();
    let db_part = Arc::clone(&db);
    let actual_for_db = actual_quality.clone();
    let _ = tauri::async_runtime::spawn_blocking(move || {
        db_part.with(|c| {
            // 续传会重新取址，实测档位可能和上次不同（换了线路）→ 覆盖写
            crate::db::store::set_download_actual_quality(c, &id_for_db, actual_for_db.as_deref())?;
            crate::db::store::set_download_part_path(c, &id_for_db, &part_str)
        })
    })
    .await;

    // 并发位已在函数开头 `begin` 过了（取址也算闸门内），这里直接带位执行：
    // 再 `begin` 一次会把自己锁死（自己占着位子等自己让位）。
    let final_for_extras = final_path.clone();
    let db_for_extras = Arc::clone(&db);
    let outcome = download::run_job_with_slot(
        app,
        db,
        manager,
        DownloadJob {
            task_id,
            url,
            referer,
            declared_size,
            final_path,
            part_path,
        },
        slot,
    )
    .await;

    // 下载成功后把封面 / 歌词存到歌曲旁边（用户 2026-11「同时下载封面和歌词」）。
    // 放在闸门 slot 释放**之后**——并发位是给下载占的，sidecar 是事后添头，
    // 不能让它挡住排在后面的任务开跑。
    if matches!(outcome, download::DownloadOutcome::Done(_)) {
        download::save_download_extras(db_for_extras, &track, &final_for_extras).await;
    }

    Ok(())
}

/// 任务里存的音质字符串（`"128"` / `"320"` / `"flac"` / 平台插件声明的任意档位）
/// → provider Quality。
fn parse_provider_quality(s: &str) -> Option<Quality> {
    Quality::parse(s)
}

// ---------- Astral 账号（DESIGN §2.3.4；接口契约同 qt-uniappx AccountApi） ----------
//
// 会话存在本地 settings 表（key = astral.session），启动时由 lib.rs 回填 satoken，
// 免得每次开应用都要重新登录。

#[tauri::command(rename = "astral_login")]
pub async fn cmd_astral_login(
    state: State<'_, AppState>,
    username: String,
    password: String,
) -> Result<SessionStatus, String> {
    state.astral.login(&username, &password).await
}

#[tauri::command(rename = "astral_register")]
pub async fn cmd_astral_register(
    state: State<'_, AppState>,
    username: String,
    password: String,
    password_confirm: String,
    email: Option<String>,
    nickname: Option<String>,
) -> Result<SessionStatus, String> {
    state
        .astral
        .register(
            &username,
            &password,
            &password_confirm,
            email.as_deref(),
            nickname.as_deref(),
        )
        .await
}

#[tauri::command(rename = "astral_logout")]
pub async fn cmd_astral_logout(
    state: State<'_, AppState>,
    session_epoch: Option<u64>,
) -> Result<(), String> {
    let epoch = session_epoch.unwrap_or_else(|| state.astral.session_epoch());
    state.astral.logout_for_epoch(epoch).await
}

/// 确认当前登录身份。原生层按请求的 epoch + revision 精确撤销失效会话。
/// 网络不可达不清会话；此处不能额外按 epoch 清除同代新刷新的 revision。
#[tauri::command(rename = "astral_me")]
pub async fn cmd_astral_me(
    state: State<'_, AppState>,
    session_epoch: Option<u64>,
) -> Result<serde_json::Value, String> {
    let epoch = session_epoch.unwrap_or_else(|| state.astral.session_epoch());
    let data = state.astral.me_for_epoch(epoch).await?;
    state.astral.with_session_epoch(epoch, || Ok(()))?;
    Ok(data)
}

/// 刷新命令同样只允许安全状态回到 WebView，原生 token 不得序列化或写入 settings。
#[tauri::command(rename = "astral_refresh")]
pub async fn cmd_astral_refresh(
    state: State<'_, AppState>,
    session_epoch: Option<u64>,
) -> Result<SessionStatus, String> {
    let epoch = session_epoch.unwrap_or_else(|| state.astral.session_epoch());
    state.astral.refresh_for_epoch(epoch).await
}

/// 仅返回当前原生会话的到期时间和持久化模式，不读取或返回旧 SQLite token。
#[tauri::command(rename = "astral_session")]
pub async fn cmd_astral_session(
    state: State<'_, AppState>,
) -> Result<Option<SessionStatus>, String> {
    Ok(state.astral.session_status())
}

/// 发邮箱验证码（当前唯一场景：邮箱改密码）。
///
/// 第二个参数是**邮件模板业务标识**，不是邮件正文。以前这里传的是一句中文文案，
/// 后端拿它当 template_code 去 sys_mail_template 查模板，必然 MAIL002 发不出信；
/// 而且验证码按 `qt:email:code:{email}:{scene}` 存，与 changePass 校验用的 scene
/// 不一致，就算发出去了也校验不过——整条找回密码链路是断的。
/// scene 由 Rust 侧持有：前端不该知道后端的模板编码。
#[tauri::command(rename = "astral_send_email_code")]
pub async fn cmd_astral_send_email_code(
    state: State<'_, AppState>,
    email: String,
) -> Result<serde_json::Value, String> {
    state
        .astral
        .send_email_code(&email, crate::astral::MAIL_SCENE_CHANGE_PW)
        .await
}

#[tauri::command(rename = "astral_change_password")]
pub async fn cmd_astral_change_password(
    state: State<'_, AppState>,
    email: String,
    password: String,
    code: String,
) -> Result<serde_json::Value, String> {
    state.astral.change_password(&email, &password, &code).await
}

#[tauri::command(rename = "astral_update_profile")]
pub async fn cmd_astral_update_profile(
    state: State<'_, AppState>,
    patch: serde_json::Value,
    session_epoch: Option<u64>,
) -> Result<serde_json::Value, String> {
    let epoch = session_epoch.unwrap_or_else(|| state.astral.session_epoch());
    state.astral.update_profile_for_epoch(epoch, patch).await
}

/// 头像上传（UPDATE_DESIGN.md §5.2）：预检→凭证→直传→登记一条龙，返回头像 URL。
/// 文件正文不经过 Astral 服务器，这里在 Rust 侧直传存储端（CSP 不放开外部域名）。
#[tauri::command(rename = "astral_upload_avatar")]
pub async fn cmd_astral_upload_avatar(
    state: State<'_, AppState>,
    file_path: String,
    session_epoch: Option<u64>,
) -> Result<serde_json::Value, String> {
    let epoch = session_epoch.unwrap_or_else(|| state.astral.session_epoch());
    let url = state
        .astral
        .upload_avatar_file_for_epoch(epoch, &file_path)
        .await?;
    Ok(serde_json::json!({ "url": url }))
}

/// 歌单封面上传（UPDATE_DESIGN.md §5.3），返回封面 URL。
#[tauri::command(rename = "astral_upload_playlist_cover")]
pub async fn cmd_astral_upload_playlist_cover(
    state: State<'_, AppState>,
    pid: String,
    platform: String,
    file_path: String,
    session_epoch: Option<u64>,
) -> Result<serde_json::Value, String> {
    let epoch = session_epoch.unwrap_or_else(|| state.astral.session_epoch());
    let Some(db) = state.db.clone() else {
        return Err(String::from("数据库不可用"));
    };
    let guard_permit = state.astral.clone();
    let pid_for_permit = pid.clone();
    let platform_for_permit = platform.clone();
    let permit = tauri::async_runtime::spawn_blocking(move || {
        guard_permit.with_session_epoch(epoch, || {
            db.with(|conn| {
                crate::playlist_cloud::capture_playlist_permit(
                    conn,
                    &platform_for_permit,
                    &pid_for_permit,
                )
            })
        })
    })
    .await
    .map_err(|e| format!("确认歌单同步资格失败: {e}"))?
    .map_err(|e| format!("确认歌单同步资格失败: {e}"))?;
    let Some(upload) = crate::playlist_cloud::run_if_allowed(permit, || {
        state
            .astral
            .upload_cover_file_for_epoch(epoch, &pid, &platform, &file_path)
    }) else {
        return Err(String::from("智能歌单只保存在本机，不支持云端封面"));
    };
    let url = upload.await?;
    Ok(serde_json::json!({ "url": url }))
}

/// 清除歌单封面（回到默认本地资源）。
#[tauri::command(rename = "astral_clear_playlist_cover")]
pub async fn cmd_astral_clear_playlist_cover(
    state: State<'_, AppState>,
    pid: String,
    platform: String,
    session_epoch: Option<u64>,
) -> Result<(), String> {
    let epoch = session_epoch.unwrap_or_else(|| state.astral.session_epoch());
    let Some(db) = state.db.clone() else {
        return Err(String::from("数据库不可用"));
    };
    let guard_permit = state.astral.clone();
    let db_for_permit = db.clone();
    let pid_for_permit = pid.clone();
    let platform_for_permit = platform.clone();
    let permit = tauri::async_runtime::spawn_blocking(move || {
        guard_permit.with_session_epoch(epoch, || {
            db_for_permit.with(|conn| {
                crate::playlist_cloud::capture_playlist_permit(
                    conn,
                    &platform_for_permit,
                    &pid_for_permit,
                )
            })
        })
    })
    .await
    .map_err(|e| format!("确认歌单同步资格失败: {e}"))?
    .map_err(|e| format!("确认歌单同步资格失败: {e}"))?;
    astral_clear_playlist_cover_captured(state.astral.clone(), db, epoch, pid, platform, permit)
        .await
}

/// Shared tail of the registered clear command after its original permission capture.
pub async fn astral_clear_playlist_cover_captured(
    astral: std::sync::Arc<crate::astral::AstralClient>,
    db: std::sync::Arc<crate::db::Database>,
    epoch: u64,
    pid: String,
    platform: String,
    permit: crate::playlist_cloud::PlaylistSyncPermit,
) -> Result<(), String> {
    let Some(clear) = crate::playlist_cloud::run_if_allowed(permit, || {
        crate::playlist_cloud::clear_cloud_cover(
            || astral.cover_clear_for_epoch(epoch, &pid, &platform),
            || {
                astral.with_session_epoch(epoch, || {
                    db.with(|conn| {
                        crate::db::store::set_liked_playlist_pic(conn, &platform, &pid, "")
                    })
                    .map(|_| ())
                })
            },
        )
    }) else {
        return Err(String::from("智能歌单只保存在本机，不支持云端封面"));
    };
    let result = clear.await?;
    if let Some(error) = result.cache_error {
        return Err(format!("云封面已清除，但本地缓存更新失败: {error}"));
    }
    Ok(())
}

// ---------- 收藏同步（DESIGN §5.3；契约同 qt-uniappx services/like.ts） ----------
//
// 收藏两边都存：本地是权威（离线可用），云端做多端同步。
// 这里只提供原语（推送 / 拉增量 / 拉全量 / 落本地），编排交给前端，
// 免得同步策略写死在 Rust 里不好调。

#[tauri::command(rename = "like_push_song")]
pub async fn cmd_like_push_song(
    state: State<'_, AppState>,
    track: Track,
    action: String,
    pid: Option<String>,
    session_epoch: Option<u64>,
) -> Result<i64, String> {
    let epoch = session_epoch.unwrap_or_else(|| state.astral.session_epoch());
    let platform = track.platform.to_string();
    state
        .astral
        .like_song_for_epoch(
            epoch,
            crate::astral::LikeSongPayload {
                action: &action,
                sid: &track.id,
                platform: &platform,
                name: &track.title,
                singer: &track.singer,
                album: &track.album,
                hash: primary_music_id(track.music_id.as_deref()),
                pid: pid.as_deref(),
                pic_url: Some(track.pic_url.as_str()),
            },
        )
        .await
}

#[tauri::command(rename = "like_push_playlist")]
pub async fn cmd_like_push_playlist(
    state: State<'_, AppState>,
    id: String,
    platform: String,
    name: String,
    pic_url: Option<String>,
    action: String,
    session_epoch: Option<u64>,
) -> Result<i64, String> {
    let epoch = session_epoch.unwrap_or_else(|| state.astral.session_epoch());
    let Some(db) = state.db.clone() else {
        return state.astral.with_like_session_epoch(epoch, || Ok(0));
    };
    let check_id = id.clone();
    let check_platform = platform.clone();
    let can_sync = tauri::async_runtime::spawn_blocking(move || {
        db.with(|conn| crate::playlist_cloud::playlist_can_sync(conn, &check_platform, &check_id))
    })
    .await
    .map_err(|e| format!("确认歌单同步资格失败: {e}"))??;
    if !can_sync {
        log::warn!("[like] 歌单同步资格已失效，跳过推送");
        return state.astral.with_like_session_epoch(epoch, || Ok(0));
    }
    state
        .astral
        .like_playlist_for_epoch(epoch, &action, &id, &platform, &name, pic_url.as_deref())
        .await
}

/// 同步调用绑定原生会话代次；这里只返回代次，不暴露登录凭据。
#[tauri::command(rename = "like_session_epoch")]
pub fn cmd_like_session_epoch(state: State<'_, AppState>) -> u64 {
    state.astral.session_epoch()
}

/// 增量拉取收藏变更（since 为 0 时视作从头开始）
#[tauri::command(rename = "like_pull")]
pub async fn cmd_like_pull(
    state: State<'_, AppState>,
    since: i64,
    session_epoch: Option<u64>,
) -> Result<serde_json::Value, String> {
    let epoch = session_epoch.unwrap_or_else(|| state.astral.session_epoch());
    let (changes, max_seq) = state.astral.like_changes_for_epoch(epoch, since).await?;
    state.astral.with_like_session_epoch(epoch, || {
        Ok(serde_json::json!({ "changes": changes, "maxSeq": max_seq }))
    })
}

/// 全量分页拉取（游标丢失时的兜底）。返回后端原样 { songs, playlists, maxSeq }。
#[tauri::command(rename = "like_pull_all")]
pub async fn cmd_like_pull_all(
    state: State<'_, AppState>,
    page: i64,
    size: i64,
    session_epoch: Option<u64>,
) -> Result<serde_json::Value, String> {
    let epoch = session_epoch.unwrap_or_else(|| state.astral.session_epoch());
    let list = state
        .astral
        .like_list_for_epoch(epoch, page, if size <= 0 { 100 } else { size })
        .await?;
    state.astral.with_like_session_epoch(epoch, || Ok(list))
}

/// 把云端变更落到本地收藏表。**不回推**云端，否则推送和拉取会来回震荡。
/// 云端记录不带封面和时长，落库前先用本地已有值补齐，避免把攒下的信息抹掉。
#[tauri::command(rename = "like_apply")]
pub async fn cmd_like_apply(
    state: State<'_, AppState>,
    changes: Vec<crate::astral::LikeChange>,
    session_epoch: Option<u64>,
) -> Result<usize, String> {
    let epoch = session_epoch.unwrap_or_else(|| state.astral.session_epoch());
    let Some(db) = state.db.clone() else {
        return state.astral.with_like_session_epoch(epoch, || Ok(0));
    };
    let astral = state.astral.clone();
    tauri::async_runtime::spawn_blocking(move || {
        astral.with_like_session_epoch(epoch, || {
            db.with(|conn| {
                let mut applied = 0usize;
                for c in changes {
                    if c.id.is_empty() {
                        continue;
                    }
                    // 歌单收藏：云端只给元信息，够用了（曲目点开时再取）
                    if c.kind == "playlist" {
                        if !crate::playlist_cloud::playlist_can_sync(conn, &c.platform, &c.id)? {
                            continue; // 云端增删、改名均不能覆写本机智能规则。
                        }
                        if c.deleted {
                            // local 平台 = 自建歌单：本地行、归属、云端卡片一起清，
                            // 否则下次对账会把这个已被他端删除的歌单重新推上去（机制 B）
                            if c.platform == crate::db::store::LOCAL_PLATFORM {
                                crate::db::store::delete_playlist_follow_cloud(conn, &c.id)?;
                            } else {
                                crate::db::store::remove_liked_playlist(conn, &c.platform, &c.id)?;
                            }
                        } else {
                            let name = if c.name.is_empty() {
                                c.id.as_str()
                            } else {
                                c.name.as_str()
                            };
                            crate::db::store::add_liked_playlist(
                                conn,
                                &c.platform,
                                &c.id,
                                name,
                                c.pic_url.as_deref(),
                                "",
                            )?;
                            // 自建歌单的云端回声：记确认点，对账据此识别「他端删除」
                            if c.platform == crate::db::store::LOCAL_PLATFORM && c.updated_seq > 0 {
                                crate::db::store::mark_playlist_cloud_seq(
                                    conn,
                                    &c.id,
                                    c.updated_seq,
                                )?;
                            }
                            // 他端改名跟随（2026-11-02）：认领过 / 本机自建的本地行
                            // 同步改名 —— 认领后本地行在合并视图里赢卡片，不跟的话
                            // 他端改名在本机永不生效。0 行 = 纯卡片无行可改，无害。
                            if c.platform == crate::db::store::LOCAL_PLATFORM && !c.name.is_empty()
                            {
                                crate::db::store::rename_playlist(conn, &c.id, &c.name)?;
                            }
                        }
                        applied += 1;
                        continue;
                    }
                    // 本期只同步 song / playlist 两类，其余（未知类型）跳过
                    if c.kind != "song" {
                        continue;
                    }
                    // local（另一台设备上的本地曲目）同样要收：手机端收藏的本地歌
                    // 会带 platform="local" 推到云端，这里放过才落得进 PC 的收藏表。
                    // 认不出来的平台才是真脏数据，跳过。
                    let Some(platform) = crate::provider::types::SourceId::parse(&c.platform)
                    else {
                        log::debug!("[like] 云端歌曲 {} 平台 {} 未知，跳过", c.id, c.platform);
                        continue;
                    };
                    let db_id = format!("{platform}:{}", c.id);
                    let existing: Option<(Option<String>, Option<i64>)> = match conn.query_row(
                        "SELECT pic_url, duration_ms FROM tracks WHERE id = ?1",
                        rusqlite::params![db_id],
                        |r| Ok((r.get(0)?, r.get(1)?)),
                    ) {
                        Ok(v) => Some(v),
                        Err(rusqlite::Error::QueryReturnedNoRows) => None,
                        Err(e) => return Err(e),
                    };
                    let (local_pic, local_duration_ms) = existing.unwrap_or((None, None));

                    let track = Track {
                        id: c.id.clone(),
                        platform,
                        title: if c.name.is_empty() {
                            c.id.clone()
                        } else {
                            c.name.clone()
                        },
                        singer: c.singer.clone(),
                        album: c.album.clone(),
                        pic_url: c
                            .pic_url
                            .clone()
                            .filter(|pic| !pic.is_empty())
                            .unwrap_or_else(|| local_pic.unwrap_or_default()),
                        duration: local_duration_ms.unwrap_or(0) as f64 / 1000.0,
                        recording: Default::default(),
                        music_id: if c.hash.is_empty() {
                            None
                        } else {
                            Some(c.hash.clone())
                        },
                        start_ms: None,
                        end_ms: None,
                    };

                    if c.deleted {
                        // 云端只摘掉变更里指定的那一个 pid（后端删歌单级联软删
                        // (sid,pid) 行时，每行都带 pid）：歌还有别的归属就留着。
                        // 没带 pid 的删除（整首取消收藏）才整首下线。
                        let pid = if c.pid.is_empty() {
                            None
                        } else {
                            Some(c.pid.as_str())
                        };
                        crate::db::store::remove_liked_song(conn, &track, pid)?;
                        applied += 1;
                    } else if c.pid.is_empty() {
                        // 云端没带 pid（无归属）：不加载（v5 起无默认歌单）
                        log::debug!("[like] 云端歌曲 {} 未归属歌单，跳过", c.id);
                    } else {
                        // 必须有对应歌单（云端卡片或本地自建）才加载；
                        // pid 找不到歌单 → 不加载，等歌单同步过来后的全量重导再进
                        let known = crate::db::store::playlist_pid_exists(conn, &c.pid)?;
                        if !known {
                            log::debug!("[like] 云端歌曲 {} 的歌单 {} 不存在，跳过", c.id, c.pid);
                        } else {
                            crate::db::store::add_liked_song(conn, &track, &c.pid)?;
                            applied += 1;
                        }
                    }
                }
                Ok(applied)
            })
            .map_err(|e| format!("应用收藏变更失败: {e}"))
        })
    })
    .await
    .map_err(|e| format!("应用收藏变更失败: {e}"))?
}

/// 重放收藏推送离线队列（LIKE_SYNC_DESIGN.md §3 pendingOps）。
/// 登录后 / 启动时 / 网络恢复时调用；按队列序分批走 /like/batch（每批 ≤ LIKE_BATCH_LIMIT），
/// 成功整批移除、失败整批退避保留（批内 op 共享同一次网络结果，同命运）。
/// 遇到 401（会话失效）或后端不可达立即停：留着等恢复后重放，避免无意义打接口。
#[tauri::command(rename = "like_flush_pending")]
pub async fn cmd_like_flush_pending(
    state: State<'_, AppState>,
    session_epoch: Option<u64>,
) -> Result<u32, String> {
    let _write_guard = state.astral.lock_like_writes().await;
    let epoch = session_epoch.unwrap_or_else(|| state.astral.session_epoch());
    if !state.astral.has_token() {
        return state.astral.with_like_session_epoch(epoch, || Ok(0));
    }
    let Some(db) = state.db.clone() else {
        return state.astral.with_like_session_epoch(epoch, || Ok(0));
    };
    let astral = state.astral.clone();
    let db_for_list = db.clone();
    let guard = astral.clone();
    let ops = tauri::async_runtime::spawn_blocking(move || {
        guard.with_like_session_epoch(epoch, || {
            db_for_list
                .with(|conn| {
                    let ops = crate::db::store::list_pending_like_ops(conn)?;
                    crate::playlist_cloud::filter_pending_cloud_ops(conn, ops)
                })
                .map_err(|e| format!("读取离线队列失败: {e}"))
        })
    })
    .await
    .map_err(|e| format!("读取离线队列失败: {e}"))??;
    let now = crate::astral::now_ms();
    // 退避中的条目本轮不动（保持原有 next_retry_at），其余按入队序进批
    let eligible: Vec<crate::db::store::PendingLikeOp> = ops
        .into_iter()
        .filter(|op| !matches!(op.next_retry_at, Some(t) if t > now))
        .collect();
    // payload 存的是单条接口请求体，批量接口要补 type 判别字段；
    // 解析不出对象的坏 payload 无法上送，单独退避保留（与旧逐条路径同命运）
    let mut ready: Vec<(String, String, String, String, i64, serde_json::Value)> = Vec::new();
    let mut corrupt: Vec<(String, i64)> = Vec::new();
    for op in eligible {
        match serde_json::from_str::<serde_json::Value>(&op.payload_json) {
            Ok(mut body) if body.is_object() => {
                body["type"] = serde_json::json!(op.kind.clone());
                ready.push((
                    op.id,
                    op.kind,
                    op.action,
                    op.payload_json,
                    op.retry_count,
                    body,
                ));
            }
            _ => {
                log::warn!("[like] 离线队列 payload 损坏 id={} 退避保留", op.id);
                corrupt.push((op.id, op.retry_count));
            }
        }
    }
    if !corrupt.is_empty() {
        let db2 = db.clone();
        let guard = astral.clone();
        if let Err(e) = tauri::async_runtime::spawn_blocking(move || {
            guard.with_like_session_epoch(epoch, || {
                db2.with(|conn| {
                    for (id, retries) in &corrupt {
                        if let Err(e) = crate::db::store::defer_pending_like_op(conn, id, *retries)
                        {
                            log::warn!("[like] 离线队列退避登记失败: {e}");
                        }
                    }
                    Ok(())
                })
                .map_err(|e| format!("离线队列退避登记失败: {e}"))
            })
        })
        .await
        {
            log::warn!("[like] 离线队列退避登记失败: {e}");
        }
    }
    let mut pushed = 0u32;
    for chunk in ready.chunks(LIKE_BATCH_LIMIT) {
        let batch_ops: Vec<serde_json::Value> =
            chunk.iter().map(|(.., body)| body.clone()).collect();
        match state.astral.like_batch_for_epoch(epoch, batch_ops).await {
            Ok(seq) => {
                pushed += chunk.len() as u32;
                let ack_ids: Vec<String> = chunk.iter().map(|(id, ..)| id.clone()).collect();
                let db2 = db.clone();
                let guard = astral.clone();
                if let Err(e) = tauri::async_runtime::spawn_blocking(move || {
                    guard.with_like_session_epoch(epoch, || {
                        db2.with(|conn| {
                            for id in &ack_ids {
                                if let Err(e) = crate::db::store::ack_pending_like_op(conn, id) {
                                    log::warn!("[like] 离线队列出队失败: {e}");
                                }
                            }
                            Ok(())
                        })
                        .map_err(|e| format!("离线队列出队失败: {e}"))
                    })
                })
                .await
                {
                    log::warn!("[like] 离线队列出队失败: {e}");
                }
                // 自建歌单 add 重放成功 → 回写云端确认点（机制 B）。批内共用整批
                // 最大 seq：该歌单在 maxSeq 前已确认存在，确认点单调推进，安全
                let marks: Vec<(String, i64)> = chunk
                    .iter()
                    .filter(|(_, kind, action, ..)| {
                        kind.as_str() == "playlist" && action.as_str() == "add"
                    })
                    .filter_map(|(.., payload, _, _)| {
                        serde_json::from_str::<serde_json::Value>(payload)
                            .ok()
                            .filter(|body| {
                                body.get("platform").and_then(serde_json::Value::as_str)
                                    == Some("local")
                            })
                            .and_then(|body| {
                                body.get("pid")
                                    .and_then(serde_json::Value::as_str)
                                    .map(str::to_string)
                            })
                    })
                    .map(|pid| (pid, seq))
                    .collect();
                if !marks.is_empty() {
                    let db2 = db.clone();
                    let guard = astral.clone();
                    if let Err(e) = tauri::async_runtime::spawn_blocking(move || {
                        guard.with_like_session_epoch(epoch, || {
                            db2.with(|conn| {
                                for (pid, s) in &marks {
                                    if let Err(e) =
                                        crate::db::store::mark_playlist_cloud_seq(conn, pid, *s)
                                    {
                                        log::warn!("[like] 记录歌单云端确认点失败: {e}");
                                    }
                                }
                                Ok(())
                            })
                            .map_err(|e| format!("记录歌单云端确认点失败: {e}"))
                        })
                    })
                    .await
                    {
                        log::warn!("[like] 记录歌单云端确认点失败: {e}");
                    }
                }
            }
            Err(e) => {
                // 整批退避保留。批内 op 顺序语义被中断，后续批次也不能越过它上送
                //（否则后端按到达序分配 seq 会乱序），整轮停，等恢复后重放
                log::warn!(
                    "[like] 离线批量重放失败 {} 条，整批退避保留: {e}",
                    chunk.len()
                );
                let deferral: Vec<(String, i64)> = chunk
                    .iter()
                    .map(|(id, .., retries, _)| (id.clone(), *retries))
                    .collect();
                let db2 = db.clone();
                let guard = astral.clone();
                if let Err(e2) = tauri::async_runtime::spawn_blocking(move || {
                    guard.with_like_session_epoch(epoch, || {
                        db2.with(|conn| {
                            for (id, retries) in &deferral {
                                if let Err(e) =
                                    crate::db::store::defer_pending_like_op(conn, id, *retries)
                                {
                                    log::warn!("[like] 离线队列退避登记失败: {e}");
                                }
                            }
                            Ok(())
                        })
                        .map_err(|e| format!("离线队列退避登记失败: {e}"))
                    })
                })
                .await
                {
                    log::warn!("[like] 离线队列退避登记失败: {e2}");
                }
                break;
            }
        }
    }
    state.astral.with_like_session_epoch(epoch, || Ok(pushed))
}

/// 启动对账（LIKE_SYNC_DESIGN.md §5）：全量拉取云端收藏做存在性 diff。
/// 增量拉取先跑（调用方保证），其他端删除的收藏先在本地移除。
///
/// 歌单按「云端确认点」（playlists.cloud_seq，v8）三分，修复原方案里
/// 「本机建、他端删 → 对账无条件补推 → 云端复活 → 全端收回」的死循环：
/// - 从未确认（cloud_seq IS NULL）→ 补推 add（老客户端从未上送的存量）；
/// - 云端有 → 刷新确认点；
/// - 云端没有、但确认点已存在且本地游标已推进到本次快照的 maxSeq
///   → 删除事件要么已消费（apply 已级联）、要么曾被截断丢过，
///   总之云端确实没有它了 → **本地跟随删除**，不再复活。
///   游标未跟上 maxSeq 时不动它：删除可能还在增量通道里，先让增量处理。
///
/// 云端卡片歌单（收藏的在线歌单）缺失 = 其他端取消收藏，同样跟随移除
/// （不再只是「不补推」——卡片留在本地列表就不会消失，正是「别端取消
/// 了收藏、本地却一直显示」的根因）。
///
/// 歌曲补推仍按 (platform, sid) 整档判断、只补主归属 pid，不按 pid 行级 diff。
#[tauri::command(rename = "like_reconcile")]
pub async fn cmd_like_reconcile(
    state: State<'_, AppState>,
    session_epoch: Option<u64>,
) -> Result<u32, String> {
    let epoch = session_epoch.unwrap_or_else(|| state.astral.session_epoch());
    if !state.astral.has_token() {
        return state.astral.with_like_session_epoch(epoch, || Ok(0));
    }
    let Some(db) = state.db.clone() else {
        return state.astral.with_like_session_epoch(epoch, || Ok(0));
    };
    let astral = state.astral.clone();

    // 1) 云端键集合（分页拉全量；后端单页上限 1000）+ 本次快照的 maxSeq
    let mut server_pids: HashSet<String> = HashSet::new();
    let mut server_sids: HashSet<String> = HashSet::new();
    let mut server_max_seq: i64 = 0;
    for page in 1..=200 {
        let list = astral.like_list_for_epoch(epoch, page, 1000).await?;
        let songs = list
            .get("songs")
            .and_then(serde_json::Value::as_array)
            .cloned()
            .unwrap_or_default();
        let playlists = list
            .get("playlists")
            .and_then(serde_json::Value::as_array)
            .cloned()
            .unwrap_or_default();
        if let Some(seq) = list.get("maxSeq").and_then(serde_json::Value::as_i64)
            && seq > server_max_seq
        {
            server_max_seq = seq;
        }
        if songs.is_empty() && playlists.is_empty() {
            break;
        }
        for p in &playlists {
            if let Some(pid) = p.get("pid").and_then(serde_json::Value::as_str) {
                server_pids.insert(pid.to_string());
            }
        }
        for s in &songs {
            if let (Some(sid), Some(plat)) = (
                s.get("sid").and_then(serde_json::Value::as_str),
                s.get("platform").and_then(serde_json::Value::as_str),
            ) {
                server_sids.insert(format!("{plat}:{sid}"));
            }
        }
    }

    // 2) 本地数据 + 同步游标（判定「删除事件是否已被增量通道消费过」的界尺）
    let db_for_read = db.clone();
    let locals = tauri::async_runtime::spawn_blocking(move || {
        db_for_read.with(|conn| {
            // (pid, cloud_seq)：自建歌单 + 云端确认点（机制 B）
            let pls = crate::db::store::list_playlist_sync_rows(conn)?;
            // 云端卡片歌单（收藏的在线歌单 + 他端建的自建歌单）
            let cards = crate::db::store::list_liked_playlists(conn)?;
            let cursor =
                crate::db::store::get_setting(conn, crate::settings_keys::SETTING_LIKE_SYNC_SEQ)?
                    .and_then(|v| v.parse::<i64>().ok())
                    .unwrap_or(0);
            // (sid, platform, name, singer, album, hash, pic, 主归属 pid)
            let songs = crate::db::store::list_liked_songs_raw(conn)?;
            Ok::<_, rusqlite::Error>((pls, cards, cursor, songs))
        })
    })
    .await
    .map_err(|e| format!("读本地收藏失败: {e}"))?
    .map_err(|e| format!("读本地收藏失败: {e}"))?;
    let (pls, cards, cursor, songs) = locals;
    // 游标没跟上本次快照 → 删除事件可能还在增量通道里，跟随删除一律不做
    let deletions_settled = cursor >= server_max_seq && server_max_seq > 0;

    let mut missing = 0u32;
    let mut removed = 0u32;

    // 3) 自建歌单三分（机制 B，见函数 doc）
    for (pid, cloud_seq) in &pls {
        if server_pids.contains(pid) {
            // 云端有：刷新确认点（单调推进）
            let p = pid.clone();
            let seq = server_max_seq;
            let db2 = db.clone();
            let guard = astral.clone();
            if let Err(e) = tauri::async_runtime::spawn_blocking(move || {
                guard.with_like_session_epoch(epoch, || {
                    db2.with(|conn| crate::db::store::mark_playlist_cloud_seq(conn, &p, seq))
                        .map_err(|e| format!("刷新歌单确认点失败: {e}"))
                })
            })
            .await
            {
                log::warn!("[like] 刷新歌单确认点失败: {e}");
            }
            continue;
        }
        match cloud_seq {
            None => {
                // 从未上送：补推歌单元数据
                let (name, permit) = tauri::async_runtime::spawn_blocking({
                    let db2 = db.clone();
                    let p = pid.clone();
                    let guard = astral.clone();
                    move || {
                        guard.with_like_session_epoch(epoch, || {
                            db2.with(|conn| {
                                let permit = crate::playlist_cloud::capture_playlist_permit(
                                    conn,
                                    crate::db::store::LOCAL_PLATFORM,
                                    &p,
                                )?;
                                playlist_name_by_pid(conn, &p).map(|name| (name, Some(permit)))
                            })
                        })
                    }
                })
                .await
                .unwrap_or_else(|e| {
                    log::warn!("[like] 读歌单名失败: {e}");
                    Err(String::new())
                })
                .unwrap_or_default();
                if name.is_empty() {
                    continue;
                }
                missing += 1;
                push_like_playlist(
                    &state,
                    epoch,
                    crate::db::store::LOCAL_PLATFORM,
                    pid,
                    PlaylistPushMetadata {
                        name: &name,
                        pic: None,
                    },
                    "add",
                    permit,
                )
                .await;
            }
            Some(confirmed) if deletions_settled && *confirmed <= server_max_seq => {
                // 云端确认过、现在没了 → 他端已删，本地跟随删除
                let p = pid.clone();
                let db2 = db.clone();
                let guard = astral.clone();
                let deletion = tauri::async_runtime::spawn_blocking(move || {
                    guard.with_like_session_epoch(epoch, || {
                        db2.with(|conn| crate::db::store::delete_playlist_follow_cloud(conn, &p))
                            .map_err(|e| format!("跟随删除歌单失败: {e}"))
                    })
                })
                .await
                .map_err(|e| format!("跟随删除歌单任务失败: {e}"));
                crate::playlist_cloud::finish_confirmed_delete(deletion, &mut removed)?;
                log::info!("[like] 歌单 {pid} 已被其他端删除，本地跟随移除");
            }
            Some(_) => {
                // 游标未跟上：增量通道可能还没消费删除事件，本轮不动
            }
        }
    }

    // 4) 云端卡片缺失 = 其他端取消收藏 → 跟随移除（同样只在删除尘埃落定后）。
    //    platform=local 的卡片是自建歌单的镜像 → 整歌单级联（防僵尸成员数据）；
    //    其余是在线歌单收藏 → 只删卡片。
    let mut removed_pids: HashSet<String> = HashSet::new();
    if deletions_settled {
        for card in &cards {
            if server_pids.contains(&card.id) {
                continue;
            }
            let (p, pid) = (card.platform.clone(), card.id.clone());
            let db2 = db.clone();
            let guard = astral.clone();
            match tauri::async_runtime::spawn_blocking(move || {
                guard.with_like_session_epoch(epoch, || {
                    db2.with(|conn| {
                        crate::playlist_cloud::remove_card_absent_from_cloud(conn, &p, &pid)
                    })
                    .map_err(|e| format!("跟随移除云端卡片失败: {e}"))
                })
            })
            .await
            {
                Ok(Ok(true)) => {
                    removed += 1;
                    removed_pids.insert(card.id.clone());
                }
                Ok(Ok(false)) => {}
                Ok(Err(e)) => log::warn!("[like] 跟随移除云端卡片失败: {e}"),
                Err(e) => log::warn!("[like] 跟随移除云端卡片任务失败: {e}"),
            }
        }
    }

    // 5) 本地收藏歌曲不在云端集合里 → 补推 add（带主归属 pid），整批收集后分批上送
    let mut backfill: Vec<(Track, String, Option<String>)> = Vec::new();
    for (sid, platform, name, singer, album, hash, pic, pid) in &songs {
        if pid.is_empty() {
            continue; // 无归属不加载（v5 规则），云端同样不需要
        }
        if server_sids.contains(&format!("{platform}:{sid}")) {
            continue;
        }
        // 主归属歌单刚被跟随删除的：它的成员行云端已级联软删，
        // 再补推会把刚删的歌单连歌一起复活（云端 upsert 会复活软删行）
        if removed_pids.contains(pid) {
            continue;
        }
        // 自建歌单在前面的三分里被跟随删除的，同样跳过其成员
        if removed > 0 && !server_pids.contains(pid) && !pls_cloud_alive(pid, &pls, &server_pids) {
            continue;
        }
        // local 也在收藏同步范围内：一端收藏的本地歌要能在对账时补推回云端，
        // 与落库侧（cmd_like_apply）保持对称，否则只有「收」没有「补」。
        let Some(source) = crate::provider::types::SourceId::parse(platform) else {
            continue; // 真脏数据：平台认不出来
        };
        let track = crate::provider::types::Track {
            id: sid.clone(),
            platform: source,
            title: name.clone(),
            singer: singer.clone(),
            album: album.clone(),
            pic_url: pic.clone(),
            duration: 0.0,
            recording: Default::default(),
            music_id: if hash.is_empty() {
                None
            } else {
                Some(hash.clone())
            },
            start_ms: None,
            end_ms: None,
        };
        missing += 1;
        backfill.push((track, "add".to_string(), Some(pid.clone())));
    }
    push_like_songs_batch(&state, epoch, backfill).await;
    if missing > 0 || removed > 0 {
        log::info!("[like] 启动对账补推 {missing} 项、跟随云端移除 {removed} 项");
    }
    astral.with_like_session_epoch(epoch, || Ok(missing))
}

/// 按 pid 读自建歌单名（对账补推元数据用）。空串 = 没这行。
fn playlist_name_by_pid(conn: &rusqlite::Connection, pid: &str) -> Result<String, rusqlite::Error> {
    use rusqlite::OptionalExtension;
    conn.query_row(
        "SELECT name FROM playlists WHERE pid = ?1",
        rusqlite::params![pid],
        |r| r.get(0),
    )
    .optional()
    .map(|v| v.unwrap_or_default())
}

/// 对账第 5 步的准入检查：歌曲的主归属 pid 对应的歌单是否仍活着。
/// 云端集合有它、或本地自建行里还有它（且它没被本轮跟随删除）才算活着。
fn pls_cloud_alive(
    pid: &str,
    pls: &[(String, Option<i64>)],
    server_pids: &HashSet<String>,
) -> bool {
    server_pids.contains(pid) || pls.iter().any(|(p, _)| p == pid && server_pids.contains(p))
}

/// 换账号登录时清空本地收藏（LIKE_SYNC_DESIGN.md §6 的 PC 版）：
/// 登录页检测到归属变化调用。收藏歌曲/歌单/多归属关联/离线队列全清，
/// 游标与全量导入标记复位，随后的 pullLikes 自动全量拉取新账号数据。
/// 播放历史、下载等设备级数据不动。返回清掉的行数。
#[tauri::command(rename = "like_clear_local")]
pub async fn cmd_like_clear_local(
    state: State<'_, AppState>,
    session_epoch: Option<u64>,
) -> Result<i64, String> {
    let Some(db) = state.db.clone() else {
        return Err(String::from("数据库不可用"));
    };
    let epoch = session_epoch.unwrap_or_else(|| state.astral.session_epoch());
    let astral = state.astral.clone();
    let cleared = tauri::async_runtime::spawn_blocking(move || {
        astral.with_like_owner_invalidated(epoch, || {
            db.with(crate::db::store::clear_like_local)
                .map_err(|e| format!("清理本地收藏失败: {e}"))
        })
    })
    .await
    .map_err(|e| format!("清理本地收藏失败: {e}"))??;
    Ok(cleared)
}

/// 退出登录时重置收藏同步状态（LIKE_SYNC_DESIGN.md §6）：
/// 清离线队列 + 游标 + 全量导入标记；收藏数据与账号归属标记保留，
/// 同账号重登时无缝恢复（下次同步自动全量拉取合并）。
#[tauri::command(rename = "like_reset_sync")]
pub async fn cmd_like_reset_sync(
    state: State<'_, AppState>,
    session_epoch: Option<u64>,
) -> Result<(), String> {
    let Some(db) = state.db.clone() else {
        return Err(String::from("数据库不可用"));
    };
    let epoch = session_epoch.unwrap_or_else(|| state.astral.session_epoch());
    let astral = state.astral.clone();
    tauri::async_runtime::spawn_blocking(move || {
        astral.with_like_owner_invalidated(epoch, || {
            db.with(crate::db::store::reset_like_sync_state)
                .map_err(|e| format!("重置同步状态失败: {e}"))
        })
    })
    .await
    .map_err(|e| format!("重置同步状态失败: {e}"))??;
    Ok(())
}

// ---------- 通用设置项（settings 表，供引导、小开关等零散状态用） ----------

/// 收藏归属标记：登录成功写入 user.id；换号清理与就绪校验据此判断归属。
const LIKE_OWNER_KEY: &str = "like.sync.owner";

#[tauri::command(rename = "get_setting")]
pub async fn cmd_get_setting(
    window: tauri::WebviewWindow,
    state: State<'_, AppState>,
    key: String,
) -> Result<Option<String>, String> {
    let key = if window.label() == crate::lyric_window::LYRIC_WINDOW_LABEL {
        crate::lyric_access::setting_read_key(&key)
            .map_err(|error| error.to_string())?
            .to_owned()
    } else {
        key
    };
    // 原生凭据命名空间只由专用安全 view 暴露，连无数据库时也不可绕过授权。
    crate::ipc_guard::authorize_generic_setting(&key)?;
    let Some(db) = state.db.clone() else {
        return Ok(None);
    };
    tauri::async_runtime::spawn_blocking(move || read_public_setting(&db, &key))
        .await
        .map_err(|e| format!("读取设置失败: {e}"))?
}

/// The authorized generic setting reader shared by IPC and the headless command boundary.
/// Window-specific lyric authorization remains at the Webview adapter above.
pub fn read_public_setting(db: &crate::db::Database, key: &str) -> Result<Option<String>, String> {
    crate::ipc_guard::authorize_generic_setting(key)?;
    db.with(|conn| crate::db::store::get_setting(conn, key))
}

#[tauri::command(rename = "set_setting")]
pub async fn cmd_set_setting(
    window: tauri::WebviewWindow,
    state: State<'_, AppState>,
    key: String,
    value: String,
    session_epoch: Option<u64>,
) -> Result<(), String> {
    let key = if window.label() == crate::lyric_window::LYRIC_WINDOW_LABEL {
        crate::lyric_access::setting_write_key(&key)
            .map_err(|error| error.to_string())?
            .to_owned()
    } else {
        key
    };
    crate::ipc_guard::authorize_generic_setting(&key)?;
    let Some(db) = state.db.clone() else {
        if key == LIKE_OWNER_KEY || session_epoch.is_some() {
            return Err(String::from("数据库不可用"));
        }
        return Ok(());
    };
    if key == LIKE_OWNER_KEY {
        let epoch = session_epoch.unwrap_or_else(|| state.astral.session_epoch());
        let astral = state.astral.clone();
        return tauri::async_runtime::spawn_blocking(move || {
            astral.with_like_owner_commit(epoch, &value, || {
                db.with(|conn| crate::db::store::set_setting(conn, &key, &value))
                    .map_err(|e| format!("保存设置失败: {e}"))
            })
        })
        .await
        .map_err(|e| format!("保存设置失败: {e}"))?;
    }
    if let Some(epoch) = session_epoch {
        let astral = state.astral.clone();
        return tauri::async_runtime::spawn_blocking(move || {
            astral.with_session_epoch(epoch, || {
                db.with(|conn| crate::db::store::set_setting(conn, &key, &value))
                    .map_err(|e| format!("保存设置失败: {e}"))
            })
        })
        .await
        .map_err(|e| format!("保存设置失败: {e}"))?;
    }
    tauri::async_runtime::spawn_blocking(move || {
        db.with(|conn| crate::db::store::set_setting(conn, &key, &value))
    })
    .await
    .map_err(|e| format!("保存设置失败: {e}"))?
}

// ---------- 听歌统计（DESIGN §5.3） ----------
// 数据由播放引擎按真实收听结算后写入 play_stats（切歌 / 停止 / 播完时，
// 见 audio/engine.rs 的 ListenSession），这里只做查询。

#[tauri::command(rename = "get_play_overview")]
pub async fn cmd_get_play_overview(
    state: State<'_, AppState>,
) -> Result<crate::db::store::PlayOverview, String> {
    let Some(db) = state.db.clone() else {
        return Ok(crate::db::store::PlayOverview {
            total_plays: 0,
            total_ms: 0,
            track_count: 0,
            finished_plays: 0,
            last_played_at: None,
            active_days: 0,
        });
    };
    tauri::async_runtime::spawn_blocking(move || db.play_overview())
        .await
        .map_err(|e| format!("读取听歌统计失败: {e}"))?
}

/// 报告页首次打开时调用：把升级前只有累计值、没有按天明细的存量播放归到今天。
///
/// 幂等（只补「累计 − 明细已有」的差额），所以每次进页面调一次也无副作用；
/// 返回补齐的行数，仅供日志/调试看，前端不依赖它。
#[tauri::command(rename = "seed_listen_days")]
pub async fn cmd_seed_listen_days(state: State<'_, AppState>) -> Result<usize, String> {
    let Some(db) = state.db.clone() else {
        return Ok(0);
    };
    tauri::async_runtime::spawn_blocking(move || db.with(crate::db::store::seed_play_days))
        .await
        .map_err(|e| format!("初始化按天明细失败: {e}"))?
}

/// 清除听歌统计（累计 + 按天明细 + 播放记录）。不可撤销，前端必须二次确认；
/// 返回删掉的曲目数。收藏、歌单不受影响。
#[tauri::command(rename = "clear_listen_stats")]
pub async fn cmd_clear_listen_stats(state: State<'_, AppState>) -> Result<i64, String> {
    let Some(db) = state.db.clone() else {
        return Ok(0);
    };
    tauri::async_runtime::spawn_blocking(move || db.clear_listen_stats())
        .await
        .map_err(|e| format!("清除听歌统计失败: {e}"))?
}

#[tauri::command(rename = "get_top_tracks")]
pub async fn cmd_get_top_tracks(
    state: State<'_, AppState>,
    limit: u32,
) -> Result<Vec<crate::db::store::PlayStatItem>, String> {
    let Some(db) = state.db.clone() else {
        return Ok(Vec::new());
    };
    tauri::async_runtime::spawn_blocking(move || db.top_tracks(limit))
        .await
        .map_err(|e| format!("读取热门曲目失败: {e}"))?
}

#[tauri::command(rename = "get_top_singers")]
pub async fn cmd_get_top_singers(
    state: State<'_, AppState>,
    limit: u32,
) -> Result<Vec<crate::db::store::SingerStat>, String> {
    let Some(db) = state.db.clone() else {
        return Ok(Vec::new());
    };
    tauri::async_runtime::spawn_blocking(move || {
        db.with(|conn| crate::db::store::list_top_singers(conn, limit))
    })
    .await
    .map_err(|e| format!("读取热门歌手失败: {e}"))?
}

// ---------- 日志与缓存目录（设置页「通用 → 诊断」，DESIGN §…） ----------
//
// 三条原则，跟 download.dir 那套保持一致：
// 1. **内存是权威值**：命令先改运行期状态，再写 settings 表；表只是持久化副本。
//    用户刚点完设置再打开设置页，不该被库里还没写完的记录盖回去。
// 2. **落库失败要分轻重**：只影响「下次启动还在不在」的，记 warn 不打断用户
//    （级别 / 大小 / 份数）；会让「改了不生效」的（目录），必须报错。
// 3. **不碰权限**：qt_admin 只管前端显不显示，Rust 侧一律照做 —— 与
//    download.dir 相同口径，后端没有管理员概念。

/// 日志配置快照：设置页一次拿全（回显 + 控件区间）。
#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LogConfig {
    /// 当前日志目录（拿不到运行期目录时给默认目录，界面不留空）
    pub dir: String,
    /// 文件日志本次运行是否真的启用了（目录建不出来时是 false，
    /// 此时 `dir` 仍有值，界面要按 `enabled` 决定「打开文件夹」能不能点）
    pub enabled: bool,
    /// 当前生效级别（debug / info / warn / error / trace）
    pub level: String,
    /// 单个文件上限（MB）
    pub file_mb: u64,
    /// 轮转保留份数
    pub backups: u32,
    /// 没配过时按构建走的默认级别（debug 构建 debug，发行包 warn）——
    /// 让用户看见「我什么都没配，现在是什么档」
    pub default_level: String,
    pub min_file_mb: u64,
    pub max_file_mb: u64,
    pub min_backups: u32,
    pub max_backups: u32,
}

/// 把运行期日志参数打包成设置页要的快照。
fn log_config() -> LogConfig {
    LogConfig {
        dir: crate::file_logger::effective_dir()
            .map(|p| p.to_string_lossy().to_string())
            .unwrap_or_default(),
        enabled: crate::file_logger::logs_dir().is_some(),
        level: crate::file_logger::level_name(crate::file_logger::current_level()).to_string(),
        file_mb: crate::file_logger::current_file_mb(),
        backups: crate::file_logger::current_backups(),
        default_level: crate::file_logger::level_name(crate::file_logger::default_level())
            .to_string(),
        min_file_mb: crate::file_logger::MIN_FILE_MB,
        max_file_mb: crate::file_logger::MAX_FILE_MB,
        min_backups: crate::file_logger::MIN_BACKUPS,
        max_backups: crate::file_logger::MAX_BACKUPS,
    }
}

#[tauri::command(rename = "get_log_config")]
pub async fn cmd_get_log_config() -> Result<LogConfig, String> {
    Ok(log_config())
}

/// 改日志参数（级别 / 单文件上限 / 保留份数）。
///
/// 三个参数都是 `Option`，`None` = **这一项不动**：设置页只提交用户真改过的项，
/// 免得「只调了大小」把级别顺手打回默认。
///
/// 先夹紧再落库：库里存的就是合法值，下次启动 `apply_settings` 不必再救一次脏
/// 数据，设置页也能拿同一套区间画控件。级别认不出来直接报错 —— 静默回落默认档
/// 会让用户以为「选了 error 却还在刷 debug」。
#[tauri::command(rename = "set_log_config")]
pub async fn cmd_set_log_config(
    state: State<'_, AppState>,
    level: Option<String>,
    file_mb: Option<u64>,
    backups: Option<u32>,
) -> Result<LogConfig, String> {
    let level = match level.as_deref() {
        Some(raw) => Some(
            crate::file_logger::parse_level(raw)
                .ok_or_else(|| format!("无法识别的日志级别: {raw}"))?,
        ),
        None => None,
    };
    let level_raw = level.map(crate::file_logger::level_name);
    let file_mb_raw = file_mb
        .map(crate::file_logger::clamp_file_mb)
        .map(|v| v.to_string());
    let backups_raw = backups
        .map(crate::file_logger::clamp_backups)
        .map(|v| v.to_string());

    // 目录传 None：换目录要重开句柄，走 choose_log_dir / reset_log_dir
    crate::file_logger::apply_settings(
        None,
        level_raw,
        file_mb_raw.as_deref(),
        backups_raw.as_deref(),
    );

    let mut writes: Vec<(&'static str, String)> = Vec::new();
    if let Some(v) = level_raw {
        writes.push((crate::file_logger::SETTING_LOG_LEVEL, v.to_string()));
    }
    if let Some(v) = &file_mb_raw {
        writes.push((crate::file_logger::SETTING_LOG_FILE_MB, v.clone()));
    }
    if let Some(v) = &backups_raw {
        writes.push((crate::file_logger::SETTING_LOG_BACKUPS, v.clone()));
    }
    if !writes.is_empty()
        && let Some(db) = state.db.clone()
    {
        // 本次已经生效，落库只决定「下次启动还在不在」，失败不打断用户
        let saved = tauri::async_runtime::spawn_blocking(move || {
            db.with(|conn| {
                for (key, value) in &writes {
                    crate::db::store::set_setting(conn, key, value)?;
                }
                Ok(())
            })
        })
        .await
        .map_err(|e| format!("保存日志设置失败: {e}"))?;
        if let Err(e) = saved {
            log::warn!("[log] 日志设置写入设置表失败: {e}");
        }
    }
    Ok(log_config())
}

/// 弹出系统文件夹选择框，选中后保存为日志目录并**立刻**把日志写过去。
///
/// 目录不可写就直接报错、不动任何状态：否则配置存下了、文件却没写进去，重启后
/// `apply_settings` 建不出目录会把文件日志整个关掉，用户拿到的是一个「设置显示
/// 已改、实际一条日志都没有」的假象。
#[tauri::command(rename = "choose_log_dir")]
pub async fn cmd_choose_log_dir(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
) -> Result<Option<String>, String> {
    use tauri_plugin_dialog::DialogExt;

    let picked = tauri::async_runtime::spawn_blocking(move || {
        app.dialog()
            .file()
            .set_title("选择日志目录")
            .blocking_pick_folder()
    })
    .await
    .map_err(|e| format!("打开文件夹选择框失败: {e}"))?;

    let Some(picked) = picked else {
        return Ok(None); // 用户取消
    };
    let path = match picked.into_path() {
        Ok(p) => p,
        Err(e) => return Err(format!("无效的文件夹路径: {e:?}")),
    };
    let path_str = path.to_string_lossy().to_string();

    let probe = path_str.clone();
    tauri::async_runtime::spawn_blocking(move || std::fs::create_dir_all(&probe))
        .await
        .map_err(|e| format!("检查日志目录失败: {e}"))?
        .map_err(|e| format!("日志目录不可写（{path_str}）：{e}"))?;

    if let Some(db) = &state.db {
        db.with(|conn| {
            crate::db::store::set_setting(conn, crate::file_logger::SETTING_LOG_DIR, &path_str)
        })
        .map_err(|e| format!("保存日志目录失败: {e}"))?;
    }
    crate::file_logger::apply_settings(Some(&path_str), None, None, None);
    Ok(Some(path_str))
}

/// 重置日志目录为默认（安装目录/logs，不可写时回落 APPDATA），返回重置后的路径。
#[tauri::command(rename = "reset_log_dir")]
pub async fn cmd_reset_log_dir(state: State<'_, AppState>) -> Result<String, String> {
    if let Some(db) = &state.db {
        db.with(|conn| {
            crate::db::store::set_setting(conn, crate::file_logger::SETTING_LOG_DIR, "")
        })
        .map_err(|e| format!("重置日志目录失败: {e}"))?;
    }
    // 空串 = 回到默认目录（见 file_logger::resolve_dir）
    crate::file_logger::apply_settings(Some(""), None, None, None);
    Ok(crate::file_logger::effective_dir()
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_default())
}

#[tauri::command(rename = "get_cache_dir")]
pub async fn cmd_get_cache_dir(state: State<'_, AppState>) -> Result<String, String> {
    Ok(cache_root(&state).to_string_lossy().to_string())
}

/// 换缓存根目录：落库 → 改内存权威值 → 通知引擎。
///
/// 三件事必须一起做，少一件就是「设置了不生效」：引擎不换，播放缓存还写老地方；
/// 内存不换，缓存统计/清理还指着老地方算体积。
///
/// 落库存的是**根目录**（不是 `<根>/audio`）：引擎只认音频子目录，由它落库会把
/// 子目录存成根，下次启动再 join 一次 `audio`，缓存跑到 `<根>/audio/audio`。
#[tauri::command(rename = "choose_cache_dir")]
pub async fn cmd_choose_cache_dir(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
) -> Result<Option<String>, String> {
    use tauri_plugin_dialog::DialogExt;

    let picked = tauri::async_runtime::spawn_blocking(move || {
        app.dialog()
            .file()
            .set_title("选择缓存目录")
            .blocking_pick_folder()
    })
    .await
    .map_err(|e| format!("打开文件夹选择框失败: {e}"))?;

    let Some(picked) = picked else {
        return Ok(None); // 用户取消
    };
    let root = match picked.into_path() {
        Ok(p) => p,
        Err(e) => return Err(format!("无效的文件夹路径: {e:?}")),
    };
    let audio = root.join("audio");
    let root_str = root.to_string_lossy().to_string();

    // 与日志目录同理：先证明写得进去，再动状态
    let probe = audio.clone();
    tauri::async_runtime::spawn_blocking(move || std::fs::create_dir_all(&probe))
        .await
        .map_err(|e| format!("检查缓存目录失败: {e}"))?
        .map_err(|e| format!("缓存目录不可写（{root_str}）：{e}"))?;

    if let Some(db) = &state.db {
        db.with(|conn| {
            crate::db::store::set_setting(conn, crate::cache::SETTING_CACHE_DIR, &root_str)
        })
        .map_err(|e| format!("保存缓存目录失败: {e}"))?;
    }

    *state.cache_root.lock().unwrap_or_else(|p| p.into_inner()) = root;
    state.engine.send(AudioCmd::SetCacheDir(audio));
    Ok(Some(root_str))
}

/// 重置缓存目录为默认（安装目录/cache，不可写时回落 app_cache_dir），
/// 返回重置后的**根目录**。
#[tauri::command(rename = "reset_cache_dir")]
pub async fn cmd_reset_cache_dir(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
) -> Result<String, String> {
    if let Some(db) = &state.db {
        db.with(|conn| crate::db::store::set_setting(conn, crate::cache::SETTING_CACHE_DIR, ""))
            .map_err(|e| format!("重置缓存目录失败: {e}"))?;
    }
    let root = crate::app_paths::cache_root(&app);
    let audio = root.join("audio");
    *state.cache_root.lock().unwrap_or_else(|p| p.into_inner()) = root.clone();
    state.engine.send(AudioCmd::SetCacheDir(audio));
    Ok(root.to_string_lossy().to_string())
}

/// 官网地址（设置页的「项目介绍 / 用户协议 / 隐私政策 / 意见反馈 / 音源教程」入口）。
///
/// 为什么走 IPC 而不是前端常量：官网域名属于自有地址，**不能进公开仓库**。
/// 真值来自 `runtime_config`（运行时 `app.config.local.json` > 编译期私有常量），
/// 只有 Rust 侧能拿到。返回空串 = 未配置，前端据此不渲染这几个入口。
#[tauri::command(rename = "official_site_url")]
pub async fn cmd_official_site_url() -> String {
    crate::runtime_config::official_site_url().to_string()
}

/// 从规范 FLAC 文件头解析每采样位数（bps）。
///
/// 只认 `fLaC` + 首个元数据块为 STREAMINFO、长度为 34 字节的布局；
/// 解析失败时返回 None，调用方不注入附加头，让包侧按“未知”处理。
/// STREAMINFO 的采样率/声道/bps 共用 8 字节定点区，bps-1 位于文件字节
/// 20 的最低位与字节 21 的高四位：`((b[20] & 1) << 4) | (b[21] >> 4)`。
fn flac_bits_of(bytes: &[u8]) -> Option<u8> {
    if bytes.len() < 42 || &bytes[0..4] != b"fLaC" {
        return None;
    }
    // 元数据块头：最高位是 last-block 标志，低 7 位必须是 STREAMINFO 类型 0。
    if bytes[4] & 0x7f != 0 {
        return None;
    }
    let block_len = (u32::from(bytes[5]) << 16) | (u32::from(bytes[6]) << 8) | u32::from(bytes[7]);
    if block_len != 34 {
        return None;
    }
    // 顺手验证固定区里的采样率非零，避免把伪造的 fLaC 前缀当成音频元数据。
    let sample_rate =
        (u32::from(bytes[18]) << 12) | (u32::from(bytes[19]) << 4) | u32::from(bytes[20] >> 4);
    if sample_rate == 0 {
        return None;
    }
    let bits_minus_one = (u16::from(bytes[20] & 1) << 4) | u16::from(bytes[21] >> 4);
    let bits = bits_minus_one + 1;
    if (4..=32).contains(&bits) {
        Some(bits as u8)
    } else {
        None
    }
}

/// 取走「数据库自愈」的一次性说明（启动体检发现库损坏并隔离重建时才有内容）。
///
/// 为什么用"取走"而不是读设置项：这条说明只在**本次启动**有意义，取过就该消失，
/// 否则用户每次开界面都会被同一条历史消息打扰（详见 `db::health::take_notice`）。
#[tauri::command(rename = "take_db_notice")]
pub fn cmd_take_db_notice() -> Option<String> {
    crate::db::health::take_notice()
}

/// 导出用户数据备份到指定目录（报告 §3.1）。
///
/// 目录由前端文件夹选择框给出；真正的活儿（`VACUUM INTO` 快照 + JSON 清单）在
/// `crate::backup` 里。跑 `VACUUM` 期间会占住线程（库越大越久），所以丢给阻塞线程池，
/// 别卡住 IPC。
#[tauri::command(rename = "export_backup")]
pub async fn cmd_export_backup(
    dir: String,
    state: State<'_, AppState>,
) -> Result<crate::backup::BackupInfo, String> {
    let db = state
        .db
        .clone()
        .ok_or_else(|| "本次运行没有可用的数据库，无法导出备份".to_string())?;
    let dir = std::path::PathBuf::from(dir.trim());
    if dir.as_os_str().is_empty() {
        return Err("请先选择备份目录".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        crate::credential_store::check_session_storage_hygiene(&db)?;
        crate::backup::export(&db, &dir)
    })
    .await
    .map_err(|e| format!("导出备份任务失败: {e}"))?
}

/// 从备份文件导入（报告 §3.1）：`mode` 取 `replace`（覆盖）/ `merge`（合并）。
///
/// 覆盖模式会先自动拍一张现状快照（见 `backup::import`），临时文件与快照都写在数据目录下。
#[tauri::command(rename = "import_backup")]
pub async fn cmd_import_backup(
    path: String,
    mode: String,
    app: tauri::AppHandle,
    state: State<'_, AppState>,
) -> Result<crate::backup::ImportSummary, String> {
    let db = state
        .db
        .clone()
        .ok_or_else(|| "本次运行没有可用的数据库，无法导入备份".to_string())?;
    let mode = crate::backup::ImportMode::parse(&mode)?;
    let source = std::path::PathBuf::from(path.trim());
    if source.as_os_str().is_empty() {
        return Err("请先选择备份文件".into());
    }
    let work_dir = crate::app_paths::data_root(&app).join("data");
    let epoch = state.astral.session_epoch();
    let astral = state.astral.clone();
    let summary = tauri::async_runtime::spawn_blocking(move || {
        astral.with_like_owner_invalidated(epoch, || {
            crate::credential_store::check_session_storage_hygiene(&db)?;
            crate::backup::import(&db, &source, mode, &work_dir)
        })
    })
    .await
    .map_err(|e| format!("导入备份任务失败: {e}"))??;
    state.engine.send(AudioCmd::ReloadDislikes);
    Ok(summary)
}

/// 导出单个本地歌单（REQUIREMENTS §3.21.5 / 报告 §6.1）。
///
/// 目录由前端文件夹选择框给出；真正的写盘（`.json` + 本地条目 `.m3u8`）在
/// `crate::playlist_io` 里。文件 IO 走阻塞线程池，别卡住 IPC。
#[tauri::command(rename = "export_playlist")]
pub async fn cmd_export_playlist(
    pid: String,
    dir: String,
    state: State<'_, AppState>,
) -> Result<crate::playlist_io::ExportSummary, String> {
    let db = state
        .db
        .clone()
        .ok_or_else(|| "本次运行没有可用的数据库，无法导出歌单".to_string())?;
    let pid = pid.trim().to_string();
    if pid.is_empty() {
        return Err("请先选择要导出的歌单".into());
    }
    let dir = std::path::PathBuf::from(dir.trim());
    if dir.as_os_str().is_empty() {
        return Err("请先选择导出目录".into());
    }
    tauri::async_runtime::spawn_blocking(move || crate::playlist_io::export(&db, &pid, &dir))
        .await
        .map_err(|e| format!("导出歌单任务失败: {e}"))?
}

/// 解析 `.json` 歌单文件：只做读取与校验（含"本地条目在本机不存在就丢掉"），
/// 落库交给既有的 `add_tracks_to_playlist` —— 导入目标的选择留在前端（与"导入歌曲"
/// 共用那套新建/选歌单的界面）。
#[tauri::command(rename = "parse_playlist_json")]
pub async fn cmd_parse_playlist_json(
    path: String,
) -> Result<crate::playlist_io::JsonPreview, String> {
    let path = std::path::PathBuf::from(path.trim());
    if path.as_os_str().is_empty() {
        return Err("请先选择歌单文件".into());
    }
    tauri::async_runtime::spawn_blocking(move || crate::playlist_io::read_json(&path))
        .await
        .map_err(|e| format!("读取歌单文件任务失败: {e}"))?
}

// ---------- 网络设置（第二波：代理与单源超时） ----------

/// 网络配置的前端视图（camelCase；字段口径见 net_config::NetConfig）。
#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NetConfigView {
    pub proxy_mode: String,
    pub proxy_url: String,
    pub source_timeout_ms: u64,
}

impl From<crate::net_config::NetConfig> for NetConfigView {
    fn from(c: crate::net_config::NetConfig) -> Self {
        Self {
            proxy_mode: c.proxy_mode,
            proxy_url: c.proxy_url,
            source_timeout_ms: c.source_timeout_ms,
        }
    }
}

/// 读当前网络配置（主窗与迷你窗的设置区共用）。
#[tauri::command(rename = "get_net_config")]
pub fn cmd_get_net_config() -> NetConfigView {
    crate::net_config::current().into()
}

/// 保存网络配置：校验 → 落库 → 更新全局并 bump 代际。生效时机见
/// net_config 模块注释（常驻客户端对下一次请求生效，当前播放不断流）。
#[tauri::command(rename = "set_net_config")]
pub fn cmd_set_net_config(
    state: State<'_, AppState>,
    proxy_mode: String,
    proxy_url: String,
    source_timeout_ms: u64,
) -> Result<NetConfigView, String> {
    let db = state
        .db
        .clone()
        .ok_or_else(|| "数据库未就绪，无法保存网络设置".to_string())?;
    let cfg = crate::net_config::NetConfig {
        proxy_mode,
        proxy_url,
        source_timeout_ms,
    };
    // db.with 只认 rusqlite 错误；apply 的业务错误（非法代理地址）是 String，
    // 包一层让两层错误各走各的通道
    let applied = match db.with(|conn| Ok(crate::net_config::apply(conn, cfg))) {
        Ok(inner) => inner,
        Err(e) => return Err(format!("网络设置写入失败：{e}")),
    }?;
    Ok(applied.into())
}

/// 代理连通性试连（设置页「测试」按钮）：用**表单值**临时构建客户端，
/// 不动全局配置、不落库。返回 ok/status/elapsedMs（失败带错误信息）。
#[tauri::command(rename = "test_net_config")]
pub async fn cmd_test_net_config(
    proxy_mode: String,
    proxy_url: String,
    target: Option<String>,
) -> Result<NetTestResult, String> {
    let mut cfg = crate::net_config::NetConfig {
        proxy_mode,
        proxy_url,
        // 试连只关心代理；超时字段不用（本命令自带 8s 总超时）
        source_timeout_ms: 0,
    };
    if cfg.proxy_mode == crate::net_config::PROXY_MODE_CUSTOM {
        cfg.proxy_url = crate::net_config::validate_proxy_url(&cfg.proxy_url)?;
    }
    let client = crate::net_config::configure_with(
        reqwest::Client::builder()
            .user_agent("Mozilla/5.0")
            .timeout(std::time::Duration::from_secs(8)),
        &cfg,
    )
    .build()
    .map_err(|e| format!("构建测试客户端失败：{e}"))?;
    // 试连目标默认走国内可达的轻量入口（204 类最理想；baidu 首页稳定且
    // 直连/代理两种形态下都能判通）。完整 URL 只进日志。
    let url = target.unwrap_or_else(|| "https://www.baidu.com/".to_string());
    let started = std::time::Instant::now();
    match client.get(&url).send().await {
        Ok(resp) => {
            let ok = resp.status().is_success();
            let status = resp.status().as_u16();
            Ok(NetTestResult {
                ok,
                status: Some(status),
                elapsed_ms: started.elapsed().as_millis(),
                error: if ok {
                    None
                } else {
                    Some(format!("HTTP {status}"))
                },
            })
        }
        Err(e) => Ok(NetTestResult {
            ok: false,
            status: None,
            elapsed_ms: started.elapsed().as_millis(),
            error: Some(crate::astral::sanitize_err(e)),
        }),
    }
}

/// 试连结果（毫秒取 u128：elapsed() 精度就是 u128，不裁剪）。
#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NetTestResult {
    pub ok: bool,
    pub status: Option<u16>,
    pub elapsed_ms: u128,
    pub error: Option<String>,
}

/// 进入 / 退出迷你模式（REQUIREMENTS §3.21.7.2）：返回切换后的可见性。
/// 互切的另一半在 Rust 侧一起做——进迷你藏主窗、退迷你唤回主窗，
/// 前端只管发一条命令（避免两窗各调一次 show/hide 出现中间态）。
#[tauri::command(rename = "toggle_mini_player")]
pub async fn cmd_toggle_mini_player(app: tauri::AppHandle) -> Result<MiniPlayerState, String> {
    crate::mini_window::toggle(&app).map(|visible| MiniPlayerState { visible })
}

/// 迷你播放器可见性回执（播放条按钮与迷你窗「返回主窗」共用同一形状）
#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MiniPlayerState {
    pub visible: bool,
}

#[tauri::command(rename = "get_file_association_state")]
pub async fn cmd_get_file_association_state(
) -> Result<crate::file_assoc::FileAssociationState, String> {
    crate::file_assoc::state()
}

#[tauri::command(rename = "register_file_associations")]
pub async fn cmd_register_file_associations(
) -> Result<crate::file_assoc::FileAssociationState, String> {
    crate::file_assoc::register()
}

#[tauri::command(rename = "unregister_file_associations")]
pub async fn cmd_unregister_file_associations(
) -> Result<crate::file_assoc::FileAssociationState, String> {
    crate::file_assoc::unregister()
}

#[tauri::command(rename = "open_default_apps_settings")]
pub async fn cmd_open_default_apps_settings() -> Result<(), String> {
    crate::file_assoc::open_settings()
}

// ---- A2 · 标签编辑（对照分析文档 §4.2） ----

/// 单条写入失败的原因（逐条回报，不打断同批其它文件）。
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TagWriteFailure {
    pub path: String,
    pub reason: String,
}

/// 一次保存的结果。`batch` 是撤销凭据：传回 `undo_tag_edit` 就能恢复这批文件的原值。
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TagWriteSummary {
    pub batch: String,
    pub updated: usize,
    pub failed: Vec<TagWriteFailure>,
}

/// 读一个本地曲目在**文件里**的标签（编辑面板打开时调；不读库）。
#[tauri::command(rename = "read_local_tags")]
pub async fn cmd_read_local_tags(path: String) -> Result<crate::tags::TagValues, String> {
    if crate::tags::is_cue_virtual(&path) {
        return Err("CUE 分轨是虚拟曲目，标签来自 CUE 表，不能单独改".to_string());
    }
    tauri::async_runtime::spawn_blocking(move || {
        crate::tags::read_tags(std::path::Path::new(&path))
    })
    .await
    .map_err(|e| format!("读取标签任务失败: {e}"))?
}

/// 写标签（单曲 / 批量共用）：先记撤销清单，再改文件，最后刷库。
///
/// 顺序不能反：清单没落盘就动文件，等于放弃了「写坏了能退回去」这条底线。
#[tauri::command(rename = "write_local_tags")]
pub async fn cmd_write_local_tags(
    state: State<'_, AppState>,
    paths: Vec<String>,
    patch: crate::tags::TagPatch,
) -> Result<TagWriteSummary, String> {
    if paths.is_empty() {
        return Err("没有选中任何曲目".to_string());
    }
    if patch.is_empty() {
        return Err("没有任何要修改的字段".to_string());
    }
    let Some(db) = state.db.clone() else {
        return Err("数据库未就绪，无法记录撤销清单".to_string());
    };
    let batch = format!(
        "tag-{}",
        std::time::SystemTime::now()
            .duration_since(std::time::SystemTime::UNIX_EPOCH)
            .map(|d| d.as_millis())
            .unwrap_or(0)
    );

    tauri::async_runtime::spawn_blocking(move || {
        let mut updated = 0usize;
        let mut failed: Vec<TagWriteFailure> = Vec::new();
        for path in paths {
            let file = std::path::Path::new(&path);
            // 1) 原值先落清单
            let before = match crate::tags::read_tags(file) {
                Ok(v) => v,
                Err(why) => {
                    failed.push(TagWriteFailure { path, reason: why });
                    continue;
                }
            };
            let before_json =
                serde_json::to_string(&before).map_err(|e| format!("原值序列化失败: {e}"))?;
            if let Err(e) =
                db.with(|conn| crate::db::store::record_tag_edit(conn, &batch, &path, &before_json))
            {
                failed.push(TagWriteFailure {
                    path,
                    reason: format!("记录撤销清单失败: {e}"),
                });
                continue;
            }
            // 2) 改文件（同目录临时副本 + rename，失败不动原文件）
            if let Err(why) = crate::tags::write_tags(file, &patch) {
                failed.push(TagWriteFailure { path, reason: why });
                continue;
            }
            // 3) 重扫这一个文件刷库（标题 / 歌手 / 专辑 / 时长都按扫描口径重算）
            let (rows, _skipped) = crate::local::scan_files(std::slice::from_ref(&path));
            if !rows.is_empty()
                && let Err(e) = db.with(|conn| crate::db::store::upsert_local_tracks(conn, &rows))
            {
                // 文件已经改好了：算成功，但把「曲库没跟上」如实回报
                updated += 1;
                failed.push(TagWriteFailure {
                    path,
                    reason: format!("文件已修改，但曲库刷新失败: {e}"),
                });
                continue;
            }
            updated += 1;
        }
        // 4) 只留最近若干批撤销清单
        let _ = db.with(crate::db::store::prune_tag_edits);
        Ok(TagWriteSummary {
            batch,
            updated,
            failed,
        })
    })
    .await
    .map_err(|e| format!("写标签任务失败: {e}"))?
}

/// 最近一批标签修改的凭据：重启应用后「撤销上次修改」还要用它。
#[tauri::command(rename = "last_tag_edit_batch")]
pub async fn cmd_last_tag_edit_batch(state: State<'_, AppState>) -> Result<Option<String>, String> {
    let Some(db) = state.db.clone() else {
        return Ok(None);
    };
    tauri::async_runtime::spawn_blocking(move || db.with(crate::db::store::latest_tag_edit_batch))
        .await
        .map_err(|e| format!("读取撤销记录失败: {e}"))?
}

/// 撤销一批标签修改：按撤销清单把原值写回文件并刷库，成功后销毁清单。
///
/// 部分文件恢复失败（被删 / 被占用 / 只读）时保留清单，用户可以修好环境再点一次。
#[tauri::command(rename = "undo_tag_edit")]
pub async fn cmd_undo_tag_edit(state: State<'_, AppState>, batch: String) -> Result<usize, String> {
    let Some(db) = state.db.clone() else {
        return Err("数据库未就绪，无法撤销".to_string());
    };
    tauri::async_runtime::spawn_blocking(move || {
        let rows = db.with(|conn| crate::db::store::tag_edit_batch(conn, &batch))?;
        if rows.is_empty() {
            return Err("这一批修改已经撤销过，或已超出保留范围".to_string());
        }
        let total = rows.len();
        let mut restored = 0usize;
        for row in rows {
            let Ok(values) = serde_json::from_str::<crate::tags::TagValues>(&row.before_json)
            else {
                continue;
            };
            let file = std::path::Path::new(&row.path);
            if crate::tags::restore_tags(file, &values).is_err() {
                continue;
            }
            let (new_rows, _) = crate::local::scan_files(std::slice::from_ref(&row.path));
            if !new_rows.is_empty() {
                let _ = db.with(|conn| crate::db::store::upsert_local_tracks(conn, &new_rows));
            }
            restored += 1;
        }
        if restored == total {
            let _ = db.with(|conn| crate::db::store::drop_tag_edit_batch(conn, &batch));
        }
        Ok(restored)
    })
    .await
    .map_err(|e| format!("撤销任务失败: {e}"))?
}

// ---------- 外部 scrobble（A8）：Last.fm / ListenBrainz ----------

/// 取 scrobble 设置与队列概览（设置页一次读齐）。
#[tauri::command(rename = "get_scrobble_settings")]
pub async fn cmd_get_scrobble_settings(
    state: tauri::State<'_, AppState>,
) -> Result<crate::scrobble::ScrobbleView, String> {
    let db = scrobble_db(&state)?;
    tauri::async_runtime::spawn_blocking(move || db.with(crate::scrobble::view))
        .await
        .map_err(|e| format!("读取 scrobble 设置失败: {e}"))?
}

/// 填 Last.fm 应用的 api key / secret（用户自备）。
///
/// 换掉 key 会顺带清掉已有的 session：session 是绑定在这对凭据上的，
/// 留着会让后续所有请求都以「Invalid API key」失败。
#[tauri::command(rename = "set_lastfm_credentials")]
pub async fn cmd_set_lastfm_credentials(
    state: tauri::State<'_, AppState>,
    api_key: String,
    api_secret: String,
) -> Result<(), String> {
    let db = scrobble_db(&state)?;
    let api_key = api_key.trim().to_string();
    let api_secret = api_secret.trim().to_string();
    if api_key.is_empty() || api_secret.is_empty() {
        return Err("API key 与 Secret 都要填".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        db.with(|conn| {
            let changed = crate::db::store::get_setting(conn, crate::scrobble::KEY_LASTFM_API_KEY)?
                .as_deref()
                != Some(api_key.as_str());
            crate::db::store::set_setting(conn, crate::scrobble::KEY_LASTFM_API_KEY, &api_key)?;
            crate::db::store::set_setting(conn, crate::scrobble::KEY_LASTFM_SECRET, &api_secret)?;
            if changed {
                conn.execute(
                    "DELETE FROM settings WHERE key IN (?1, ?2, ?3, ?4)",
                    rusqlite::params![
                        crate::scrobble::KEY_LASTFM_SESSION,
                        crate::scrobble::KEY_LASTFM_USER,
                        crate::scrobble::KEY_LASTFM_ENABLED,
                        crate::scrobble::KEY_LASTFM_TOKEN
                    ],
                )?;
            }
            Ok(())
        })
    })
    .await
    .map_err(|e| format!("保存凭据失败: {e}"))?
}

/// 开始 Last.fm 授权：返回要让用户打开的授权页地址。
#[tauri::command(rename = "begin_lastfm_auth")]
pub async fn cmd_begin_lastfm_auth(state: tauri::State<'_, AppState>) -> Result<String, String> {
    let db = scrobble_db(&state)?;
    crate::scrobble::lastfm_begin(&crate::scrobble::HttpTransport, &db).await
}

/// 完成 Last.fm 授权（用户在网页点完「允许」后回来点）：返回用户名。
#[tauri::command(rename = "finish_lastfm_auth")]
pub async fn cmd_finish_lastfm_auth(state: tauri::State<'_, AppState>) -> Result<String, String> {
    let db = scrobble_db(&state)?;
    crate::scrobble::lastfm_finish(&crate::scrobble::HttpTransport, &db).await
}

/// 断开 Last.fm：清 session 与开关，保留 api key / secret（重连不用重填）。
#[tauri::command(rename = "disconnect_lastfm")]
pub async fn cmd_disconnect_lastfm(state: tauri::State<'_, AppState>) -> Result<(), String> {
    let db = scrobble_db(&state)?;
    crate::scrobble::disconnect_lastfm(&db)
}

/// 连接 ListenBrainz（user token 校验通过才保存）：返回用户名。
#[tauri::command(rename = "connect_listenbrainz")]
pub async fn cmd_connect_listenbrainz(
    state: tauri::State<'_, AppState>,
    token: String,
) -> Result<String, String> {
    let db = scrobble_db(&state)?;
    crate::scrobble::listenbrainz_connect(&crate::scrobble::HttpTransport, &db, &token).await
}

/// 断开 ListenBrainz。
#[tauri::command(rename = "disconnect_listenbrainz")]
pub async fn cmd_disconnect_listenbrainz(state: tauri::State<'_, AppState>) -> Result<(), String> {
    let db = scrobble_db(&state)?;
    crate::scrobble::disconnect_listenbrainz(&db)
}

/// 开关某个目标的上报（连接状态保留）。
#[tauri::command(rename = "set_scrobble_enabled")]
pub async fn cmd_set_scrobble_enabled(
    state: tauri::State<'_, AppState>,
    target: String,
    enabled: bool,
) -> Result<(), String> {
    let db = scrobble_db(&state)?;
    let key = match target.trim() {
        "lastfm" => crate::scrobble::KEY_LASTFM_ENABLED,
        "listenbrainz" => crate::scrobble::KEY_LISTENBRAINZ_ENABLED,
        other => return Err(format!("未知的上报目标：{other}")),
    };
    let value = if enabled { "1" } else { "0" };
    tauri::async_runtime::spawn_blocking(move || {
        db.with(|conn| crate::db::store::set_setting(conn, key, value))
    })
    .await
    .map_err(|e| format!("保存开关失败: {e}"))?
}

/// 立刻冲刷一次队列（设置页「立即重试」）。
#[tauri::command(rename = "scrobble_flush")]
pub async fn cmd_scrobble_flush(
    state: tauri::State<'_, AppState>,
) -> Result<crate::scrobble::FlushOutcome, String> {
    let db = scrobble_db(&state)?;
    crate::scrobble::flush_now(&db).await
}

fn scrobble_db(state: &AppState) -> Result<std::sync::Arc<crate::db::Database>, String> {
    state
        .db
        .clone()
        .ok_or_else(|| "数据库未初始化，无法上报".to_string())
}

#[cfg(test)]
mod tests {
    use super::{
        audio_ext_from_url, explorer_select_arg, flac_bits_of, remove_local_file,
        reveal_in_file_manager_blocking, unique_download_path,
    };
    use crate::provider::types::{SourceId, Track};

    #[test]
    fn ext_comes_from_url_path() {
        // 无损地址（四源实测都是 .flac），即使音质串是 320 也按 URL 走
        assert_eq!(
            audio_ext_from_url(
                "http://kw-er.kuwo.cn/abc/resource/1/trackmedia/F000.flac",
                "flac"
            ),
            "flac"
        );
        assert_eq!(
            audio_ext_from_url("https://m701.music.126.net/2026/x/y.e69f.flac", "320"),
            "flac"
        );
        // 查询串/片段不参与后缀截取
        assert_eq!(
            audio_ext_from_url("https://cdn/a.mp3?k=v#frag", "320"),
            "mp3"
        );
        // 大小写归一
        assert_eq!(audio_ext_from_url("https://cdn/A.FLAC", "flac"), "flac");
    }

    #[test]
    fn ext_falls_back_to_quality() {
        // 无后缀
        assert_eq!(audio_ext_from_url("https://cdn/track/file", "flac"), "flac");
        assert_eq!(audio_ext_from_url("https://cdn/track/file", "320"), "mp3");
        // 非音频后缀（如已失效的重定向地址）也走音质兜底
        assert_eq!(audio_ext_from_url("https://cdn/x.html", "flac"), "flac");
        assert_eq!(audio_ext_from_url("https://cdn/x.html", "128"), "mp3");
    }

    #[test]
    fn ext_falls_back_to_flac_for_24bit_quality() {
        // flac24bit / hires 与 flac 一样是 FLAC 容器：裸路径直链（QQ、kw 部分
        // 节点的 URL 不带后缀）必须兜底成 .flac，旧实现在这里落 .mp3
        assert_eq!(
            audio_ext_from_url("https://cdn/track/file", "flac24bit"),
            "flac"
        );
        assert_eq!(
            audio_ext_from_url("https://cdn/x.html", "flac24bit"),
            "flac"
        );
        assert_eq!(
            audio_ext_from_url("https://cdn/track/file", "hires"),
            "flac"
        );
        assert_eq!(
            audio_ext_from_url("https://cdn/track/file", "master"),
            "flac"
        );
        // 空间音频档不是 FLAC 容器，不能跟着一起兜底成 .flac
        assert_eq!(audio_ext_from_url("https://cdn/track/file", "dolby"), "mp3");
        // URL 后缀仍然优先（实测档位比请求档可信，但 URL 比两者都直接）
        assert_eq!(
            audio_ext_from_url("https://cdn/a.mp3?k=v", "flac24bit"),
            "mp3"
        );
    }

    #[test]
    fn explorer_select_arg_quotes_path_right_after_comma() {
        let arg = explorer_select_arg(r"D:\Music\周杰伦 - 晴天 (Live).flac");
        assert_eq!(arg, "/select,\"D:\\Music\\周杰伦 - 晴天 (Live).flac\"");
        // 逗号后不能有空格、首尾必须有引号——explorer 的硬要求
        assert!(arg.starts_with("/select,\""));
        assert!(arg.ends_with('"'));
    }

    #[test]
    fn reveal_rejects_missing_file_without_spawning() {
        // 文件不存在时直接报错（这条路径不会拉起资源管理器，测试无副作用）
        let fixture = crate::lyric_access::native_fixture::NativeFixture::new("reveal-missing");
        let missing = fixture.path().join("ll-no-such-file-99.flac");
        assert!(!missing.exists(), "exclusive fixture path must be absent");
        let err = reveal_in_file_manager_blocking(&missing.to_string_lossy()).unwrap_err();
        assert!(err.contains("不存在"), "错误提示应说明文件不存在: {err}");
    }

    #[test]
    fn remove_local_file_is_idempotent() {
        let dir = std::env::temp_dir().join(format!("ll-rm-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).expect("建临时目录");
        let f = dir.join("tone.flac");
        std::fs::write(&f, b"x").expect("写入");

        let path = f.to_string_lossy().to_string();
        assert!(
            remove_local_file(&path).expect("首次删除"),
            "首次应真的删掉文件"
        );
        assert!(!f.exists(), "文件应已不存在");
        // 再删一次：幂等，返回 false 而不是报错
        assert!(
            !remove_local_file(&path).expect("重复删除应静默"),
            "文件已不在应返回 false"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    fn sample_track() -> Track {
        Track {
            id: "1".to_string(),
            platform: SourceId::new("kw"),
            title: "晴天".to_string(),
            singer: "周杰伦".to_string(),
            album: String::new(),
            pic_url: String::new(),
            duration: 0.0,
            recording: Default::default(),
            music_id: None,
            start_ms: None,
            end_ms: None,
        }
    }

    #[test]
    fn lossless_download_path_renames_to_flac_and_keeps_suffix_on_collision() {
        let dir = std::env::temp_dir().join(format!("ll-dl-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).expect("建临时目录");

        let url = "http://kw-er.kuwo.cn/abc/resource/1/trackmedia/F000.flac";
        let first = unique_download_path(&dir, &sample_track(), "flac", url, "artist");
        assert_eq!(
            first.file_name().and_then(|s| s.to_str()),
            Some("周杰伦 - 晴天.flac")
        );

        std::fs::write(&first, b"x").expect("占位");
        let second = unique_download_path(&dir, &sample_track(), "flac", url, "artist");
        assert_eq!(
            second.file_name().and_then(|s| s.to_str()),
            Some("周杰伦 - 晴天 (2).flac")
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn audio_probe_stops_after_requested_prefix_even_when_range_is_ignored() {
        for size in [0, 12, 64, 128 * 1024] {
            let bytes = vec![0x5a_u8; size];
            let response = tauri::http::Response::new(bytes);
            let head = super::read_probe_head(response.into()).await.unwrap();
            assert_eq!(head, vec![0x5a_u8; size.min(64)]);
        }
    }

    #[tokio::test]
    async fn source_body_accepts_exact_limit_and_rejects_oversized_streams() {
        let response = tauri::http::Response::new(b"1234".to_vec());
        assert_eq!(super::read_source_body(response.into(), 4).await.unwrap(), b"1234");
        let response = tauri::http::Response::new(b"12345".to_vec());
        assert!(super::read_source_body(response.into(), 4).await.unwrap_err().contains("响应过大"));

        // 受控回环响应不带 Content-Length，第二个分块才超过限制。
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            use std::io::{BufRead, BufReader, Write};
            let (mut socket, _) = listener.accept().unwrap();
            socket.set_read_timeout(Some(std::time::Duration::from_secs(3))).unwrap();
            for line in BufReader::new(&socket).lines() {
                if line.unwrap().is_empty() {
                    break;
                }
            }
            socket.write_all(b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n3\r\nabc\r\n2\r\nde\r\n0\r\n\r\n").unwrap();
        });
        let response = reqwest::Client::builder().no_proxy().build().unwrap()
            .get(format!("http://{address}/"))
            .timeout(std::time::Duration::from_secs(3))
            .send().await.unwrap();
        assert_eq!(response.content_length(), None);
        assert!(super::read_source_body(response, 4).await.unwrap_err().contains("响应过大"));
        server.join().unwrap();
    }

    /// The original WYY URL/options and response assertions use the shared relay policy.
    /// Only final HTTP is pinned to an owned loopback file; this is not upstream availability proof.
    #[test]
    fn builtin_request_fetches_wyy_playlist_list() {
        struct OwnedBuiltinTransport {
            client: reqwest::Client,
            source: String,
            relay: String,
        }
        impl super::SourceBuiltinTransport for OwnedBuiltinTransport {
            fn request(
                &self,
                method: reqwest::Method,
                target: &reqwest::Url,
                _manual_redirect: bool,
            ) -> Result<reqwest::RequestBuilder, String> {
                if target.as_str() != self.source {
                    return Err("受控内置请求不得访问未拥有的目标".into());
                }
                Ok(self.client.request(method, &self.relay))
            }
        }

        let url = "https://music.163.com/api/playlist/list?cat=%E5%85%A8%E9%83%A8&limit=5&offset=0&total=true";
        let fixture = crate::lyric_access::native_fixture::NativeFixture::new("builtin-wyy");
        let path = fixture.file(
            "playlist.json",
            br#"{"playlists":[{"id":24,"name":"Owned playlist"}]}"#,
        );
        let server_http = reqwest::blocking::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(std::time::Duration::from_secs(1))
            .timeout(std::time::Duration::from_secs(3))
            .build()
            .unwrap();
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let (server, run) =
            crate::dlna::media::MediaServer::start_owned_loopback(listener, server_http).unwrap();
        let relay = server
            .register(
                "127.0.0.1".parse().unwrap(),
                crate::dlna::media::Resource::File(path),
                "text/plain",
            )
            .unwrap();
        let transport = OwnedBuiltinTransport {
            client: reqwest::Client::builder()
                .no_proxy()
                .redirect(reqwest::redirect::Policy::none())
                .connect_timeout(std::time::Duration::from_secs(1))
                .timeout(std::time::Duration::from_secs(3))
                .build()
                .unwrap(),
            source: url.into(),
            relay,
        };
        // Keep the blocking relay's construction/destruction outside a Tokio context.
        let res = {
            let runtime = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .unwrap();
            runtime
                .block_on(super::source_builtin_request_with_transport(
                    url,
                    Some(&super::SourceRequestOptions {
                        method: Some("GET".into()),
                        headers: Some(
                            [
                                ("Content-Type".to_string(), "application/json".to_string()),
                                ("Referer".to_string(), "https://music.163.com/".to_string()),
                            ]
                            .into_iter()
                            .collect(),
                        ),
                        body: None,
                        timeout_ms: Some(15_000),
                        redirect: None,
                        response_encoding: None,
                    }),
                    &transport,
                ))
                .expect("builtin_request 应成功")
        };
        assert_eq!(res.status_code, 200, "上游接口应返回 200");
        assert!(
            res.headers.contains_key("content-type"),
            "响应头必须透传（酷我 Cookie 流程依赖）"
        );
        let playlists = res
            .body
            .get("playlists")
            .and_then(|v| v.as_array())
            .expect("JSON body 应包含 playlists 数组");
        assert!(!playlists.is_empty(), "歌单列表不应为空");
        let first = &playlists[0];
        assert!(first.get("id").is_some(), "歌单应有 id 字段");
        server.stop();
        run.finish()
            .expect("owned builtin listener and workers join");
    }

    fn flac_header(sample_rate: u32, bits: u8) -> Vec<u8> {
        let mut bytes = b"fLaC".to_vec();
        // 非末尾 STREAMINFO 元数据块：类型 0，长度固定 34 字节。
        bytes.extend_from_slice(&[0, 0, 0, 34]);
        bytes.extend_from_slice(&[0u8; 34]);
        bytes[18] = (sample_rate >> 12) as u8;
        bytes[19] = (sample_rate >> 4) as u8;
        bytes[20] = ((sample_rate & 0x0f) as u8) << 4;
        // 立体声：channels - 1 = 1，占 file[20] 的 bit 1..3。
        bytes[20] |= 1 << 1;
        let bits_minus_one = bits - 1;
        bytes[20] |= (bits_minus_one >> 4) & 1;
        bytes[21] = (bits_minus_one & 0x0f) << 4;
        bytes
    }

    #[test]
    fn flac_bits_of_reads_streaminfo_bit_depth_before_utf8_decode() {
        assert_eq!(flac_bits_of(&flac_header(44_100, 16)), Some(16));
        assert_eq!(flac_bits_of(&flac_header(88_200, 24)), Some(24));
    }

    #[test]
    fn flac_bits_of_rejects_incomplete_or_invalid_headers() {
        assert_eq!(flac_bits_of(b"fLaC"), None);
        assert_eq!(
            flac_bits_of(b"ID3xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"),
            None
        );

        let mut wrong_block = flac_header(44_100, 16);
        wrong_block[4] = 1;
        assert_eq!(flac_bits_of(&wrong_block), None);

        let mut wrong_length = flac_header(44_100, 16);
        wrong_length[7] = 33;
        assert_eq!(flac_bits_of(&wrong_length), None);
    }

}
