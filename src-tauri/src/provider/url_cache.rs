//! Process-local URL cache. Different playback purposes can have disjoint permissions.
//!
//! P2-5：旧实现只有"get 命中时惰性过期"，没有容量上限、也没有全量清扫 ——
//! 长时间挂机 + 频繁换歌（每首歌都会按 音质 档缓存一条，跨源重取还会覆盖）
//! 时表只涨不落。这里补上容量上限 + 按批清扫，超容量按"最旧"淘汰。

use std::collections::HashMap;

use super::types::Quality;

#[derive(Clone, Debug, serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PreferredLine {
    pub platform: String,
    pub line_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target_song: Option<serde_json::Value>,
}

#[derive(Clone, Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ManualRoute {
    pub play_intent: u64,
    pub preferred: PreferredLine,
    #[serde(skip)]
    pub original_quality: Quality,
    /// 播放条明确指定过档位，切回原档也要继续使用用户选择。
    pub quality_override: bool,
}

pub struct ManualLoad {
    pub route: ManualRoute,
    pub initial: Option<ResolvedPlayUrl>,
}

#[derive(Clone, Copy, Debug, serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub enum PlayPurpose {
    Play,
    Preload,
    Download,
}

impl PlayPurpose {
    pub fn key(self, platform: &str, id: &str, quality: &str) -> String {
        let key = PlayUrlCache::cache_key(platform, id, quality);
        match self {
            Self::Play => key,
            Self::Preload => format!("#preload:{key}"),
            Self::Download => format!("#download:{key}"),
        }
    }
}


/// 单条缓存条目上限。
///
/// 为什么是 512：一条 = key（约 40 字节）+ URL（约 200 字节）+ 结构体本身，
/// 512 条合计也在百 KB 量级；而 10 分钟 TTL 下正常听歌的取链量最多个位数到
/// 几十条（按音质分档也就 ×3），512 已经比正常水位高一到两个数量级，
/// 只用来挡住"长时间挂机 + 疯狂换歌 + 反复跨源重取"这种病态场景。
const PLAY_URL_MAX_ENTRIES: usize = 512;

/// 每多少次 `set` 顺带做一次全量清扫。
///
/// 为什么是 64：全量清扫是 O(n)（n ≤ 512），逐次清扫会把 `set` 从 O(1) 变成
/// O(n)；每 64 次插入清一次，清扫成本摊到 64 次插入上（摊还 O(n/64) ≈ O(1)），
/// 代价是过期项最多多占 64 次插入的时间 —— 相对 10 分钟 TTL 完全可以忽略。
const SWEEP_EVERY_INSERTS: u32 = 64;

const PLAY_URL_TTL_MS: u64 = 10 * 60 * 1000;

pub struct PlayUrlCache {
    inner: std::sync::Mutex<CacheInner>,
    ttl_ms: u64,
    max_entries: usize,
}

struct CacheInner {
    map: HashMap<String, CachedUrl>,
    // 只保存正在播放的手选线路。地址在首次加载时移交，重载一律重新取链。
    active_route: Option<(String, ManualRoute)>,
    /// 自上次全量清扫以来的插入次数（摊还清扫的计数器）
    inserts_since_sweep: u32,
    /// 单调自增的插入序号。
    /// 为什么要它：同一毫秒内批量写入时 `fetched_at` 会打平，"淘汰最旧"
    /// 就失去了确定次序（也会被系统时间回拨影响）；插入序号是唯一的，
    /// 同刻按它兜底，淘汰结果稳定可测。
    next_seq: u64,
    generation: u64,
    // 记住另一条线路只刷新普通缓存。账号、插件和显式清理才撤销在途手选地址。
    manual_epoch: u64,
}

struct CachedUrl {
    manual_route: Option<ManualRoute>,
    preload_request_id: Option<u64>,
    url: String,
    /// 宿主取这个地址时要带的 Referer（音源包按源声明；空串 = 不发）。
    ///
    /// 为什么头也要进缓存：地址进了缓存之后，播放（range_reader）与下载
    /// （download.rs）是**自己**向 CDN 取字节的，不再经过取链链路，拿不到
    /// 声明它的那一侧。B 站实测部分 CDN 节点无 Referer 直接 403 text/html，
    /// 于是会出现"取链成功、播放失败"。
    referer: String,
    /// Range 预检实测的文件总字节数（None = 上游没回 Content-Range，未知）。
    ///
    /// 为什么它也要进缓存：下载要按真实体积报进度，且 actual_quality 是
    /// 由「体积 ÷ 时长」算出来的，缓存命中时不能重新测一次（那要多发一次
    /// Range 请求，还是打在 CDN 上）。
    size: Option<u64>,
    /// 按实测码率重标后的档位（包侧 snapQualityToMeasured，**只降不升**；
    /// 空串 = 未重标 = 请求档就是实测档）。
    ///
    /// 为什么它要进缓存：下载命名用的是「这一条缓存里的档位」。以前用请求档，
    /// 于是请求 flac 拿到 320k 时文件名写成 `.flac` —— 虚标。
    actual_quality: String,
    fetched_at: u64,
    /// 插入序号（越小越旧，仅用于同刻打平时的稳定排序）
    seq: u64,
}

/// 一次取链的结果：地址 + 取字节要带的头 + 实测体积 + 实测档位。
///
/// `size = None` / `actual_quality` 空串 = 这次没测出来（引擎页比宿主旧、
/// 或上游没回 Content-Range），调用方一律按"未知"处理，不得据此判失败。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedPlayUrl {
    /// Identifies the exact speculative resolve, including when its address is reused.
    pub preload_request_id: Option<u64>,
    pub url: String,
    pub referer: String,
    pub size: Option<u64>,
    pub actual_quality: String,
    /// 写入缓存的时刻；缓存命中时是**原写入时刻**，不得刷新为当前时间
    pub fetched_at: u64,
}

impl PlayUrlCache {
    pub fn new() -> Self {
        Self {
            inner: std::sync::Mutex::new(CacheInner {
                map: HashMap::new(),
                active_route: None,
                inserts_since_sweep: 0,
                next_seq: 0,
                generation: 0,
                manual_epoch: 0,
            }),
            ttl_ms: PLAY_URL_TTL_MS,
            max_entries: PLAY_URL_MAX_ENTRIES,
        }
    }

    pub(crate) fn now_ms() -> u64 {
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0)
    }

    pub fn cache_key(platform: &str, track_id: &str, quality: &str) -> String {
        format!("{platform}:{track_id}:{quality}")
    }

    /// An explicit "play once" result belongs to the accepted native intent only.
    pub fn intent_key(platform: &str, id: &str, generation: u64) -> String {
        format!("#intent:{generation}:{platform}:{id}")
    }


    /// 命中返回整条结果（含 referer / 实测体积 / 实测档位）；缓存条目自身的
    /// 时间戳原样返回，不得刷新为当前时间。
    ///
    /// 系统时钟回拨时，签名链接的真实年龄无法判断，按过期处理。
    pub fn get(&self, key: &str) -> Option<ResolvedPlayUrl> {
        let mut inner = self.inner.lock().ok()?;
        match inner.map.get(key) {
            Some(c) if self.is_fresh(c, Self::now_ms()) => {
                Some(ResolvedPlayUrl {
                    preload_request_id: c.preload_request_id,
                    url: c.url.clone(),
                    referer: c.referer.clone(),
                    size: c.size,
                    actual_quality: c.actual_quality.clone(),
                    fetched_at: c.fetched_at,
                })
            }
            Some(_) => {
                inner.map.remove(key); // 过期即清除
                None
            }
            None => None,
        }
    }

    /// 写入一条取链结果。`size = None` / `actual_quality` 空串表示这次没测出来。
    #[cfg(test)]
    pub fn set(&self, key: String, resolved: ResolvedPlayUrl) {
        self.set_if_current(key, resolved, self.generation());
    }

    pub fn generation(&self) -> u64 {
        self.inner.lock().unwrap_or_else(|p| p.into_inner()).generation
    }

    pub fn set_if_current(&self, key: String, resolved: ResolvedPlayUrl, generation: u64) -> bool {
        self.store(key, resolved, generation, None)
    }

    pub fn stage_manual(
        &self, platform: &str, id: &str, route: ManualRoute, resolved: ResolvedPlayUrl, generation: u64,
    ) -> bool {
        let key = Self::intent_key(platform, id, route.play_intent);
        self.store(key, resolved, generation, Some(route))
    }

    pub fn override_manual_quality(&self, intent: u64) {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if let Some((_, route)) = &mut inner.active_route
            && route.play_intent == intent
        {
            route.quality_override = true;
        }
    }

    /// 只在播放线程发起实际加载时领取，异步解码任务不能互抢首个地址。
    pub fn take_manual(
        &self, platform: &str, id: &str, intent: u64, quality: &Quality,
    ) -> Option<ManualLoad> {
        let key = Self::intent_key(platform, id, intent);
        let mut inner = self.inner.lock().ok()?;
        if let Some(entry) = inner.map.remove(&key) {
            let fresh = self.is_fresh(&entry, Self::now_ms());
            let route = entry.manual_route?;
            let initial = (fresh && route.original_quality == *quality).then_some(ResolvedPlayUrl {
                preload_request_id: None,
                url: entry.url,
                referer: entry.referer,
                size: entry.size,
                actual_quality: entry.actual_quality,
                fetched_at: entry.fetched_at,
            });
            inner.active_route = Some((key, route.clone()));
            return Some(ManualLoad { route, initial });
        }
        let (owner, route) = inner.active_route.as_ref()?;
        (owner == &key).then(|| ManualLoad { route: route.clone(), initial: None })
    }

    fn store(
        &self, key: String, resolved: ResolvedPlayUrl, generation: u64, manual_route: Option<ManualRoute>,
    ) -> bool {
        let Ok(mut inner) = self.inner.lock() else { return false; };
        let oldest = if manual_route.is_some() { inner.manual_epoch } else { inner.generation };
        if !(oldest..=inner.generation).contains(&generation) { return false; }
        let now = Self::now_ms();
        inner.next_seq = inner.next_seq.wrapping_add(1);
        let seq = inner.next_seq;
        inner.map.insert(
            key,
            CachedUrl {
                manual_route,
                preload_request_id: resolved.preload_request_id,
                url: resolved.url,
                referer: resolved.referer,
                size: resolved.size,
                actual_quality: resolved.actual_quality,
                fetched_at: now,
                seq,
            },
        );
        inner.inserts_since_sweep = inner.inserts_since_sweep.saturating_add(1);
        // 触发条件：攒够一批（摊还清扫）或已经超容量（必须立刻压回去）
        if inner.inserts_since_sweep >= SWEEP_EVERY_INSERTS || inner.map.len() > self.max_entries {
            inner.inserts_since_sweep = 0;
            self.sweep(&mut inner, now);
        }
        true
    }

    fn is_fresh(&self, entry: &CachedUrl, now: u64) -> bool {
        entry.fetched_at > 0
            && now.checked_sub(entry.fetched_at).is_some_and(|age| age <= self.ttl_ms)
    }

    /// 全量清扫：先删过期项；仍超容量再按"最旧"（fetched_at，同刻用 seq 兜底）
    /// 淘汰到上限。只在 `set` 的批量触发点调用，理由见 `SWEEP_EVERY_INSERTS`。
    fn sweep(&self, inner: &mut CacheInner, now: u64) {
        inner.map.retain(|_, c| self.is_fresh(c, now));
        if inner.map.len() <= self.max_entries {
            return;
        }
        let mut entries: Vec<(u64, u64, String)> = inner
            .map
            .iter()
            .map(|(k, c)| (c.fetched_at, c.seq, k.clone()))
            .collect();
        let drop_count = entries.len() - self.max_entries;
        // select_nth 是 O(n)：不必给全表排序，只要把最旧的 drop_count 条挪到前面
        entries.select_nth_unstable_by_key(drop_count - 1, |e| (e.0, e.1));
        for (_, _, key) in entries.drain(..drop_count) {
            inner.map.remove(&key);
        }
    }

    /// 清空全部播放地址缓存，返回实际移除的条目数。
    ///
    /// 该缓存只存在进程内，清空后下一次播放会重新走前端音源脚本取链。
    pub fn clear(&self) -> usize {
        self.clear_except_intent(None)
    }

    /// 保存回执可能晚于下一次换源的预解析。只清理普通缓存和更早的手选票。
    /// 账号、策略、插件变更始终传 None，同时撤销已领取的线路和在途取链。
    pub fn clear_except_intent(&self, intent: Option<u64>) -> usize {
        let Ok(mut inner) = self.inner.lock() else {
            return 0;
        };
        inner.generation = inner.generation.wrapping_add(1);
        let count = inner.map.len();
        if let Some(intent) = intent {
            let prefix = format!("#intent:{intent}:");
            inner.map.retain(|key, entry| {
                key.starts_with(&prefix)
                    || entry.manual_route.as_ref().is_some_and(|route| route.play_intent > intent)
            });
        } else {
            inner.manual_epoch = inner.generation;
            inner.map.clear();
            inner.active_route = None;
        }
        inner.inserts_since_sweep = 0;
        count - inner.map.len()
    }

    /// 播放失败时作废缓存
    pub fn invalidate(&self, key: &str) {
        if let Ok(mut inner) = self.inner.lock() {
            inner.generation = inner.generation.wrapping_add(1);
            inner.manual_epoch = inner.generation;
            inner.map.remove(key);
        }
    }
}

impl Default for PlayUrlCache {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn route_cache_separates_purpose_and_intent() {
        let cache = PlayUrlCache::new();
        let normal = PlayPurpose::Play.key("qq", "42", "320");
        let once = PlayUrlCache::intent_key("qq", "42", 7);
        cache.set(normal.clone(), ResolvedPlayUrl {
            preload_request_id: None,
            url: "https://example.org/stream".into(), referer: String::new(),
            size: None, actual_quality: "320".into(), fetched_at: 0,
        });
        assert!(cache.get(&normal).is_some());
        assert!(cache.get(&PlayPurpose::Download.key("qq", "42", "320")).is_none());
        assert!(cache.get(&PlayPurpose::Preload.key("qq", "42", "320")).is_none());
        assert!(cache.get(&once).is_none());
        assert_ne!(once, PlayUrlCache::intent_key("qq", "42", 8));
    }

    #[test]
    fn manual_url_is_consumed_once_but_same_intent_keeps_the_route_until_revoked() {
        let cache = PlayUrlCache::new();
        let quality = Quality::new("128");
        let route = ManualRoute {
            play_intent: 71,
            original_quality: quality.clone(),
            quality_override: false,
            preferred: PreferredLine {
                platform: "kw".into(),
                line_id: "manual".into(),
                target_song: Some(serde_json::json!({ "id": "different-recording" })),
            },
        };
        let stage = || cache.stage_manual(
            "qq", "one", route.clone(), hit("https://selected/audio", "ref"), cache.generation(),
        );
        assert!(stage());
        cache.clear_except_intent(Some(71));
        assert!(cache.take_manual("kw", "one", 71, &quality).is_none());
        assert!(cache.take_manual("qq", "one", 72, &quality).is_none());
        let first = cache.take_manual("qq", "one", 71, &quality).unwrap();
        assert_eq!(first.initial.unwrap().url, "https://selected/audio");
        assert!(cache.get(&PlayUrlCache::intent_key("qq", "one", 71)).is_none());
        cache.override_manual_quality(72);
        assert!(!cache.take_manual("qq", "one", 71, &quality).unwrap().route.quality_override);
        cache.override_manual_quality(71);
        for requested in ["320", "128", "128"] {
            let next = cache.take_manual("qq", "one", 71, &Quality::new(requested)).unwrap();
            assert!(next.initial.is_none());
            assert!(next.route.quality_override);
            assert_eq!(next.route.preferred.line_id, "manual");
            assert_eq!(next.route.preferred.target_song.unwrap()["id"], "different-recording");
        }
        assert!(cache.get(&PlayUrlCache::cache_key("qq", "one", "128")).is_none());
        cache.clear();
        assert!(cache.take_manual("qq", "one", 71, &quality).is_none());
        assert!(stage());
        let changed = cache.take_manual("qq", "one", 71, &Quality::new("320")).unwrap();
        assert!(changed.initial.is_none());
        assert!(cache.take_manual("qq", "one", 71, &quality).unwrap().initial.is_none());
    }

    #[test]
    fn late_preference_ack_preserves_newer_manual_resolves_but_logout_revokes_them() {
        let cache = PlayUrlCache::new();
        let quality = Quality::new("320");
        let stage = |play_intent, generation| {
            let route = ManualRoute {
                play_intent,
                original_quality: quality.clone(),
                quality_override: false,
                preferred: PreferredLine {
                    platform: "qq".into(),
                    line_id: "chosen".into(),
                    target_song: None,
                },
            };
            cache.stage_manual("qq", "one", route, hit("https://selected/audio", ""), generation)
        };
        let epoch = cache.generation();
        assert!(stage(10, epoch));
        assert!(stage(12, epoch));
        assert_eq!(cache.clear_except_intent(Some(11)), 1);
        assert!(cache.take_manual("qq", "one", 10, &quality).is_none());
        assert!(cache.take_manual("qq", "one", 12, &quality).unwrap().initial.is_some());
        assert!(stage(13, epoch));
        assert!(cache.take_manual("qq", "one", 13, &quality).unwrap().initial.is_some());
        let before_logout = cache.generation();
        cache.clear();
        cache.clear_except_intent(Some(11));
        assert!(!stage(14, before_logout));
        assert!(cache.take_manual("qq", "one", 13, &quality).is_none());
    }

    #[test]
    fn manual_play_invalidates_old_routes_and_unrelated_tickets() {
        let cache = PlayUrlCache::new();
        let selected = PlayUrlCache::intent_key("qq", "one", 8);
        let stale = PlayUrlCache::intent_key("qq", "one", 80);
        let ordinary = PlayPurpose::Play.key("qq", "one", "320");
        let generation = cache.generation();
        for key in [&selected, &stale, &ordinary] {
            cache.set(key.clone(), hit("https://media.example.org/audio", ""));
        }
        assert_eq!(cache.clear_except_intent(Some(8)), 2);
        assert!(cache.get(&selected).is_some());
        assert!(cache.get(&stale).is_none());
        assert!(!cache.set_if_current(ordinary, hit("stale", ""), generation));
        assert_eq!(cache.clear(), 1);
    }

    #[test]
    fn invalidation_rejects_late_resolvers() {
        let cache = PlayUrlCache::new();
        let old = cache.generation();
        cache.clear();
        assert!(!cache.set_if_current("k".into(), hit("https://old/a.mp3", ""), old));
        let current = cache.generation();
        assert!(cache.set_if_current("k".into(), hit("https://new/a.mp3", ""), current));
        cache.invalidate("k");
        assert!(!cache.set_if_current("k".into(), hit("https://late/a.mp3", ""), current));
        assert!(cache.get("k").is_none());
    }

    /// 只关心 url/referer 的用例用这个构造，其余字段按"没测出来"填。
    fn hit(url: &str, referer: &str) -> ResolvedPlayUrl {
        ResolvedPlayUrl {
            preload_request_id: None,
            url: url.into(),
            referer: referer.into(),
            size: None,
            actual_quality: String::new(),
            fetched_at: 0,
        }
    }

    #[test]
    fn play_url_cache_roundtrip() {
        let cache = PlayUrlCache::new();
        let key = PlayUrlCache::cache_key("wyy", "123", "320");
        assert!(cache.get(&key).is_none());
        cache.set(
            key.clone(),
            hit("https://example.com/a.mp3", "https://www.bilibili.com/"),
        );
        let got = cache.get(&key).expect("should hit");
        assert_eq!(got.url, "https://example.com/a.mp3");
        assert_eq!(got.referer, "https://www.bilibili.com/");
        cache.invalidate(&key);
        assert!(cache.get(&key).is_none());
    }

    #[test]
    fn clear_removes_all_entries_and_is_idempotent() {
        let cache = PlayUrlCache::new();
        cache.set("one".into(), hit("https://example.com/one.mp3", ""));
        cache.set("two".into(), hit("https://example.com/two.mp3", ""));

        assert_eq!(cache.clear(), 2);
        assert!(cache.get("one").is_none());
        assert!(cache.get("two").is_none());
        assert_eq!(cache.clear(), 0);
    }

    #[test]
    fn measured_size_and_actual_quality_roundtrip() {
        let cache = PlayUrlCache::new();
        cache.set(
            "k".into(),
            ResolvedPlayUrl {
                preload_request_id: Some(73),
                url: "https://example.com/a.mp3".into(),
                referer: String::new(),
                size: Some(9_812_345),
                actual_quality: "320".into(),
                fetched_at: 0,
            },
        );
        let got = cache.get("k").expect("should hit");
        assert_eq!(got.preload_request_id, Some(73));
        assert_eq!(got.size, Some(9_812_345));
        assert_eq!(got.actual_quality, "320");
    }

    /// 未声明 Referer 的源：缓存里就是空串，宿主据此不发这个头
    #[test]
    fn referer_defaults_to_empty_and_roundtrips() {
        let cache = PlayUrlCache::new();
        cache.set("k".into(), hit("https://example.com/a.mp3", ""));
        let got = cache.get("k").expect("should hit");
        assert!(got.referer.is_empty(), "未声明的源读出来必须是空串");
    }

    #[test]
    fn rollback_evicts_future_urls_on_read_and_sweep() {
        let cache = PlayUrlCache::new();
        for key in ["read", "sweep", "boundary"] {
            cache.set(key.into(), hit("https://example.com/a.mp3", ""));
        }
        {
            let mut inner = cache.inner.lock().unwrap();
            inner.map.get_mut("read").unwrap().fetched_at = u64::MAX;
            inner.map.get_mut("sweep").unwrap().fetched_at = u64::MAX;
            inner.map.get_mut("boundary").unwrap().fetched_at = 10;
        }
        assert!(cache.get("read").is_none());
        let mut inner = cache.inner.lock().unwrap();
        assert!(!inner.map.contains_key("read"));
        cache.sweep(&mut inner, 10 + cache.ttl_ms);
        assert!(!inner.map.contains_key("sweep"));
        assert!(inner.map.contains_key("boundary"));
        cache.sweep(&mut inner, 11 + cache.ttl_ms);
        assert!(inner.map.is_empty());
    }

    /// 过期项要真的从表里被清掉（不只是 get 时惰性删），否则挂机久了表只涨不落
    #[test]
    fn expired_entries_are_swept_in_batch() {
        let cache = PlayUrlCache::new();
        cache.set("stale".into(), hit("https://example.com/old.mp3", ""));
        // 直接把这条的时间戳改成 1970（同模块可访问私有字段），避免 sleep 拖慢测试
        {
            let mut inner = cache.inner.lock().unwrap_or_else(|e| e.into_inner());
            inner.map.get_mut("stale").unwrap().fetched_at = 0;
        }
        // 攒满一批插入 → 触发全量清扫
        for i in 0..SWEEP_EVERY_INSERTS {
            cache.set(format!("fresh-{i}"), hit("https://example.com/new.mp3", ""));
        }
        let inner = cache.inner.lock().unwrap_or_else(|e| e.into_inner());
        assert!(
            !inner.map.contains_key("stale"),
            "过期项应被批量清扫掉（物理删除）"
        );
        assert_eq!(
            inner.map.len(),
            SWEEP_EVERY_INSERTS as usize,
            "未过期的条目一条都不能少"
        );
        drop(inner);
        assert!(cache.get("stale").is_none());
    }

    /// 超容量按"最旧"淘汰，且表永远不会涨过上限
    #[test]
    fn over_capacity_evicts_oldest() {
        let cache = PlayUrlCache::new();
        let total = PLAY_URL_MAX_ENTRIES + 8;
        for i in 0..total {
            cache.set(
                format!("k{i:04}"),
                hit(&format!("https://example.com/{i}.mp3"), ""),
            );
        }
        let inner = cache.inner.lock().unwrap_or_else(|e| e.into_inner());
        assert!(
            inner.map.len() <= PLAY_URL_MAX_ENTRIES,
            "条目数 {} 超过上限 {PLAY_URL_MAX_ENTRIES}",
            inner.map.len()
        );
        assert!(!inner.map.contains_key("k0000"), "最旧的一条应被淘汰");
        assert!(
            inner.map.contains_key(&format!("k{:04}", total - 1)),
            "最新写入的一条必须保留"
        );
    }

    /// 命中过的条目不改写时间戳语义：get 返回的是写入时刻，不是当前时刻
    #[test]
    fn get_returns_original_fetched_at() {
        let cache = PlayUrlCache::new();
        cache.set("k".into(), hit("https://example.com/a.mp3", ""));
        let at = cache.get("k").expect("should hit").fetched_at;
        assert!(at > 0 && at <= PlayUrlCache::now_ms());
        let again = cache.get("k").expect("should hit").fetched_at;
        assert_eq!(at, again, "读到的时间戳必须原样返回，不得刷新");
    }
}
