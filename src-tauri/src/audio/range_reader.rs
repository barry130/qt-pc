//! HttpRangeReader（DESIGN §6.12）：HTTP Range + 磁盘缓冲 + 就绪区间位图。
//!
//! - 为 symphonia 解码器提供 `Read + Seek` 输入（HTTP 响应体只有 Read，无法直接喂解码器）
//! - 后台下载线程顺序写入 `cache/audio/<sha1(url)>-<nonce>.part`，以**字节粒度区间集**记录就绪进度
//!   （读端可立即消费已落盘字节，不等整块；首包超时 8s 判不可播放）
//! - read 落在未就绪区间 → 阻塞等待；seek 到未就绪区间 → 通知下载线程
//!   发起新 Range 请求重定位下载点（含前向 seek；由此产生的空洞由读取触发时回填）
//! - 服务端不支持 Range（200 而非 206）→ 退化为「先下完再播」（spool 模式）
//! - 单曲缓冲上限 512MB（超限即拒播，见 `MAX_BUFFER_BYTES`）

use std::fs::{File, OpenOptions};
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use sha1::{Digest, Sha1};

/// 首包超时（DESIGN §6.12：默认 8s，判定为不可播放）
pub const FIRST_PACKET_TIMEOUT: Duration = Duration::from_secs(8);
/// 单曲缓冲上限（覆盖 FLAC / flac24bit：单曲最长约 135MB）。
///
/// 独立于缓存总量设置（`cache.audioLimitMb`）——那是整个缓存目录的 LRU 总预算，
/// 单首大文件的界限是另一回事。512MB 远超任何正常 flac24bit 曲目（实测最高约
/// 5500kbps，6 分钟即 ~135MB），又足以挡住异常超长文件在写盘前预分配。
pub const MAX_BUFFER_BYTES: u64 = 512 * 1024 * 1024;
/// 「超出单曲缓冲上限」错误的文案前缀（错误判据的唯一来源）。
///
/// 这条失败**不是环境问题**：重取播放地址改变不了文件长度，换源也一样。
/// 上层（`engine::LoadJob`）据此跳过「作废缓存 URL 重取一次」的弯路，直接
/// 给用户一句看得懂的提示。判据必须只认这一条 —— 把 HTTP 5xx / 起点异常
/// 之类**可重取**的失败误判成「文件过大」会让引擎白白放弃可救的地址。
pub const BUFFER_LIMIT_PREFIX: &str = "音频文件超出缓冲上限";

/// 判断一条「打开音频流」的错误文案是否是超单曲缓冲上限（见 `BUFFER_LIMIT_PREFIX`）。
pub fn is_buffer_limit_error(message: &str) -> bool {
    message.contains(BUFFER_LIMIT_PREFIX)
}
/// 流中断重试次数（连续失败 → failed，上层广播 audio-error）
const MAX_RETRIES: u32 = 3;
/// 空洞待回填时空闲轮询间隔
const IDLE_POLL: Duration = Duration::from_millis(100);
/// 单个 HTTP 请求的**总量挂死保护**（宽上限，防线程永久阻塞，不是判活）。
///
/// blocking reqwest 只有「总超时」（覆盖到响应体读完）没有空闲读超时：设成
/// FIRST_PACKET_TIMEOUT 的 8s 会把慢源大文件掐死在半路（spool 模式更是下载
/// 超 8s 必失败）。这里放宽到 120s —— 只兜「连接僵死永不返回」的底，让下载
/// 线程最终能带着 Err 退出；真正的**首包/假死判活**由解码侧 `ensure_ready`
/// 的 FIRST_PACKET_TIMEOUT deadline 承担（8s 内等不到数据直接对用户报错，
/// 不等 HTTP 层）。
const HTTP_TOTAL_GUARD: Duration = Duration::from_secs(120);

/// 响应体**单次读**的空闲超时（真・判活）。
///
/// reqwest blocking 没有空闲读超时，只有覆盖「建连 + 读完整个 body」的总超时；
/// 服务端收下请求后既不回数据也不关连接时，`body.read()` 会一直阻塞 —— 上面
/// 的 HTTP_TOTAL_GUARD 是挂在 request 上的总超时，而这个 body 已经在读了，
/// 只能等它自己到点，最坏就是把下载线程按 120s 冻住。弱网下反复触发会把
/// 缓冲卡成「有洞但不补齐」，解码侧只能靠 ensure_ready 判死后换源。
///
/// 所以这里用 `BodyReader` 把 body 挪进独立线程，用 channel 收包：下载线程侧
/// 只做 `recv_timeout`，超时即判定连接假死，丢掉整个 reader（后台线程随 body 的
/// 总超时自行退出）并按 Err 走既有的重连/重试路径。这比调 client 的
/// `read_timeout` 更可靠 —— reqwest blocking 从未提供过该选项（本仓历史上也没
/// 有）。空闲阈值取 20s：明显大于正常分片间隔（首包判活另有 ensure_ready 的
/// 8s），又远小于 120s 总兜底，弱网下能及时暴露假死连接。
const READ_IDLE_TIMEOUT: Duration = Duration::from_secs(20);
/// `BodyReader` 收包用的有界通道容量（1 帧 8KB，够了；上限防慢读方堆积内存）
const BODY_CHANNEL_CAP: usize = 8;
/// 有序、不相交的就绪字节区间集 `[start, end)`。下载线程写，读线程锁内等。
#[derive(Default)]
struct ReadySpans {
    spans: Vec<(u64, u64)>,
}

impl ReadySpans {
    fn add(&mut self, start: u64, end: u64) {
        if end <= start {
            return;
        }
        let (mut s, mut e) = (start, end);
        let mut out: Vec<(u64, u64)> = Vec::with_capacity(self.spans.len() + 1);
        let mut placed = false;
        for &(a, b) in &self.spans {
            if a > e {
                if !placed {
                    out.push((s, e));
                    placed = true;
                }
                out.push((a, b));
            } else if b >= s {
                // 相交或相邻合并
                s = s.min(a);
                e = e.max(b);
            } else {
                out.push((a, b));
            }
        }
        if !placed {
            out.push((s, e));
        }
        self.spans = out;
    }

    /// `pos` 所在就绪区间的末端（pos 未就绪则返回 pos 本身）
    fn ready_upto(&self, pos: u64) -> u64 {
        for &(a, b) in &self.spans {
            if a > pos {
                break;
            }
            if pos < b {
                return b;
            }
        }
        pos
    }

    fn is_ready_at(&self, pos: u64) -> bool {
        self.ready_upto(pos) > pos
    }

    fn covers(&self, start: u64, end: u64) -> bool {
        if end <= start {
            return true;
        }
        let mut p = start;
        while p < end {
            let u = self.ready_upto(p);
            if u <= p {
                return false;
            }
            p = u;
        }
        true
    }

    fn total_bytes(&self) -> u64 {
        self.spans.iter().map(|(a, b)| b - a).sum()
    }
}

/// 跨线程共享状态：下载线程写，读线程等。
pub struct RangeShared {
    url: String,
    /// 取这个地址时要带的 Referer（音源包按源声明，空串 = 不发）。
    ///
    /// 首个请求和后续每个 Range 重发都要带上：B 站部分 CDN 节点没有它直接
    /// 403 text/html，表现为"取链成功、播放打不开"。
    referer: String,
    file_path: PathBuf,
    _cache_guard: crate::cache::ActiveCacheFile,
    supports_ranges: bool,
    ready: Mutex<ReadySpans>,
    ready_cv: Condvar,
    /// 读取方期望的下载位置（seek 重定位，字节精确）
    desired: AtomicU64,
    /// 总长度；spool 模式在完成后回填
    total_len: Mutex<Option<u64>>,
    complete: AtomicBool,
    failed: AtomicBool,
    /// 读端（HttpRangeReader）已销毁：通知后台下载线程立即收尾退出，
    /// 避免切歌后遗留孤儿下载抢占带宽，以及前向 seek 空洞在 EOF 后永久空转泄漏句柄。
    cancelled: AtomicBool,
}

impl RangeShared {
    pub fn url(&self) -> &str {
        &self.url
    }

    /// 本流的磁盘缓冲文件路径（清理缓存时跳过正在使用的文件）。
    pub fn path(&self) -> &Path {
        &self.file_path
    }

    pub fn supports_ranges(&self) -> bool {
        self.supports_ranges
    }

    pub fn total_len(&self) -> Option<u64> {
        *self.total_len.lock().unwrap_or_else(|p| p.into_inner())
    }

    pub fn complete(&self) -> bool {
        self.complete.load(Ordering::SeqCst)
    }

    pub fn failed(&self) -> bool {
        self.failed.load(Ordering::SeqCst)
    }

    pub fn cancelled(&self) -> bool {
        self.cancelled.load(Ordering::SeqCst)
    }

    /// 标记流已取消并唤醒所有等待在 `ready_cv` 上的读端/下载端。
    pub fn cancel(&self) {
        if !self.cancelled.swap(true, Ordering::SeqCst) {
            let _guard = self.ready.lock().unwrap_or_else(|p| p.into_inner());
            self.ready_cv.notify_all();
        }
    }

    /// 已就绪字节总数（供 bufferedMs 估算）
    pub fn ready_bytes(&self) -> u64 {
        self.ready
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .total_bytes()
    }

    fn set_total(&self, len: u64) {
        let mut t = self.total_len.lock().unwrap_or_else(|p| p.into_inner());
        if t.is_none() || t.is_some_and(|v| len > v) {
            *t = Some(len);
        }
    }

    fn add_ready(&self, start: u64, end: u64) {
        self.ready
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .add(start, end);
        self.ready_cv.notify_all();
    }

    fn is_ready_at(&self, pos: u64) -> bool {
        self.ready
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .is_ready_at(pos)
    }

    fn covers(&self, start: u64, end: u64) -> bool {
        self.ready
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .covers(start, end)
    }

    fn wake_all(&self) {
        self.ready_cv.notify_all();
    }

    /// 可被 `cancel()` 立即打断的退避等待；若已取消返回 `true`。
    fn wait_backoff_or_cancelled(&self, duration: Duration) -> bool {
        let guard = self.ready.lock().unwrap_or_else(|p| p.into_inner());
        if self.cancelled() {
            return true;
        }
        let (_g, _) = self
            .ready_cv
            .wait_timeout(guard, duration)
            .unwrap_or_else(|p| p.into_inner());
        self.cancelled()
    }

}

struct DownloaderGuard {
    shared: Arc<RangeShared>,
}

impl Drop for DownloaderGuard {
    fn drop(&mut self) {
        // 下载线程退出时唤醒所有等待者，避免 read 永久阻塞
        self.shared.wake_all();
    }
}

/// 打开远程音频：发首个 Range 请求，创建缓冲文件，启动后台下载线程。
/// 返回 (reader, shared)；reader 随后包进 BufReader 交给 Decoder。
///
/// `referer` = 音源包按源声明的 Referer（空串 = 不发）。B 站部分 CDN 节点
/// 没有它直接 403，所以首个请求与后续每个 Range 重发都要带上。
pub fn open(
    url: &str,
    referer: &str,
    client: &reqwest::blocking::Client,
    cache_dir: &Path,
    on_complete: impl FnOnce(Arc<RangeShared>) + Send + 'static,
) -> io::Result<(HttpRangeReader, Arc<RangeShared>)> {
    std::fs::create_dir_all(cache_dir)?;

    // 首个 Range 请求：bytes=0- 同时探测 Accept-Ranges 与总长。
    // 判活不用短总超时：per-request .timeout() 覆盖到响应体读完，8s 会把慢源
    // 大文件掐死在半路（spool 模式更是必失败）。这里只挂 HTTP_TOTAL_GUARD
    // 兜「请求永不返回」的底；用户可见的首包判活由 ensure_ready 的 8s deadline
    // 承担（见该函数与 HTTP_TOTAL_GUARD 的注释）
    let mut first = client.get(url).header("Range", "bytes=0-");
    if !referer.is_empty() {
        first = first.header("Referer", referer);
    }
    let resp = first.timeout(HTTP_TOTAL_GUARD).send().map_err(|e| {
        // 完整地址只进日志；抛给上层的错误不带 URL（含后端/存储域名）
        log::warn!("[audio] 打开音频流失败: {url} ({e})");
        io::Error::other(format!(
            "打开音频流失败: {}",
            crate::astral::sanitize_err(e)
        ))
    })?;
    let status = resp.status();
    if !status.is_success() {
        return Err(io::Error::other(format!("音频流 HTTP {status}")));
    }
    // 206 时确认起点真的是 0（我们请求的就是 bytes=0-）：起点不符说明这响应
    // 不是我们要的那段，喂给解码器就是错位数据（详见 issue_range 的说明）。
    if status == reqwest::StatusCode::PARTIAL_CONTENT
        && let Some(start) = content_range_start(&resp)
        && start != 0
    {
        return Err(io::Error::other(format!(
            "音频流响应起点异常（Content-Range 起点 {start}）"
        )));
    }
    let supports_ranges = status == reqwest::StatusCode::PARTIAL_CONTENT
        || resp
            .headers()
            .get("accept-ranges")
            .and_then(|v| v.to_str().ok())
            .is_some_and(|v| v.eq_ignore_ascii_case("bytes"));
    let content_length = resp
        .headers()
        .get("content-length")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.parse::<u64>().ok());
    let total_from_header = resp.headers().get("content-range")
        .and_then(|header| header.to_str().ok())
        .and_then(content_range_total)
        .or(content_length);

    let (file_path, file, cache_guard) = create_buffer_file(cache_dir, url)?;

    let shared = Arc::new(RangeShared {
        url: url.to_string(),
        referer: referer.to_string(),
        file_path: file_path.clone(),
        _cache_guard: cache_guard,
        supports_ranges,
        ready: Mutex::new(ReadySpans::default()),
        ready_cv: Condvar::new(),
        desired: AtomicU64::new(0),
        total_len: Mutex::new(total_from_header),
        complete: AtomicBool::new(false),
        failed: AtomicBool::new(false),
        cancelled: AtomicBool::new(false),
    });

    if let Some(len) = total_from_header {
        if len > MAX_BUFFER_BYTES {
            // 文案前缀是判据（见 BUFFER_LIMIT_PREFIX），别随手改
            return Err(io::Error::other(format!(
                "{BUFFER_LIMIT_PREFIX}（{len} 字节，上限 {} 字节）",
                MAX_BUFFER_BYTES
            )));
        }
        file.set_len(len)?;
    }

    let reader = HttpRangeReader {
        file,
        pos: 0,
        shared: Arc::clone(&shared),
    };

    // 后台下载线程：每曲一个（DESIGN §7.4「下载/解码线程」）
    let dl_shared = Arc::clone(&shared);
    let dl_url = url.to_string();
    let dl_client = client.clone();
    std::thread::Builder::new()
        .name("audio-downloader".into())
        .spawn(move || {
            let _guard = DownloaderGuard {
                shared: Arc::clone(&dl_shared),
            };
            run_downloader(Arc::clone(&dl_shared), dl_url, dl_client, resp);
            if dl_shared.complete() {
                on_complete(dl_shared);
            }
        })?;

    Ok((reader, shared))
}

/// 把 HTTP 响应体挪进独立线程、以有界通道回传的 `Read` 包装。
///
/// 存在的唯一理由：给 `body.read()` 加**空闲超时**。blocking reqwest 的
/// `Response::read` 没有超时参数，服务端收下请求后既不发包也不关连接时它会一直
/// 阻塞，把下载线程冻到 120s 的 HTTP_TOTAL_GUARD 才醒（弱网下频繁发生）。
/// 把读操作丢到后台线程后，下载线程侧就能用 `recv_timeout` 主动判死并放弃该连接。
///
/// 语义：
/// - 超时 → `TimedOut`（调用方按断流处理，重发 Range 或计数重试）
/// - 通道断开（后台线程退出）→ `Ok(0)`，等价于原 body 的 EOF
/// - 后台线程是 detached 的：被放弃后它会继续阻塞到 body 总超时再自然退出，
///   不改内存安全性（它只持有 body 和 sender，不碰共享状态）
pub struct BodyReader {
    rx: std::sync::mpsc::Receiver<io::Result<Vec<u8>>>,
    pending: Vec<u8>,
    off: usize,
    /// 当前帧发完后是否已有 EOF 信号（后台线程在 EOF 后退出 → 通道断开）
    done: bool,
}

/// `BodyReader::read` 的结果：区分「真 EOF」与「空闲超时」
pub enum BodyRead {
    Data(usize),
    Eof,
    TimedOut,
}

impl BodyReader {
    /// 起一个 detach 的读线程把 `body` 的内容推入有界通道。
    /// Production keeps the original nonblocking drop and spawn-failure behavior.
    pub fn new(body: Box<dyn Read + Send>) -> Self {
        let (reader, _worker) = Self::spawn(body);
        reader
    }

    /// The worker loop is shared; owned finite test readers retain this handle
    /// for shutdown instead of changing production Drop to synchronously join.
    pub fn spawn(
        mut body: Box<dyn Read + Send>,
    ) -> (Self, io::Result<std::thread::JoinHandle<()>>) {
        let (tx, rx) = std::sync::mpsc::sync_channel::<io::Result<Vec<u8>>>(BODY_CHANNEL_CAP);
        let worker = std::thread::Builder::new()
            .name("audio-body-read".into())
            .spawn(move || {
                let mut buf = vec![0u8; 64 * 1024];
                loop {
                    match body.read(&mut buf) {
                        Ok(0) => break,
                        Ok(n) => {
                            // 通道断开 = 下载线程已放弃本连接，直接退出
                            if tx.send(Ok(buf[..n].to_vec())).is_err() {
                                break;
                            }
                        }
                        Err(e) => {
                            let _ = tx.send(Err(e));
                            break;
                        }
                    }
                }
            });
        (
            Self {
                rx,
                pending: Vec::new(),
                off: 0,
                done: false,
            },
            worker,
        )
    }

    /// 带空闲超时的读：只有真 EOF 才返回 `BodyRead::Eof`
    pub fn read_with_timeout(&mut self, out: &mut [u8], idle: Duration) -> BodyRead {
        static NEVER_CANCELLED: AtomicBool = AtomicBool::new(false);
        self.read_until_or_cancel(out, idle, &NEVER_CANCELLED)
            .unwrap_or(BodyRead::Eof)
    }

    /// 带空闲超时与取消感知的读：当 `cancelled` 置位时返回 `None`，
    /// 使切歌丢弃读端后下载线程能在百毫秒内退出，而不必傻等 20s 空闲超时。
    fn read_until_or_cancel(
        &mut self,
        out: &mut [u8],
        idle: Duration,
        cancelled: &AtomicBool,
    ) -> Option<BodyRead> {
        if cancelled.load(Ordering::SeqCst) {
            return None;
        }
        if self.off >= self.pending.len() {
            if self.done {
                return Some(BodyRead::Eof);
            }
            let deadline = Instant::now() + idle;
            loop {
                if cancelled.load(Ordering::SeqCst) {
                    return None;
                }
                let now = Instant::now();
                if now >= deadline {
                    return Some(BodyRead::TimedOut);
                }
                let slice = (deadline - now).min(Duration::from_millis(100));
                match self.rx.recv_timeout(slice) {
                    Ok(Ok(data)) => {
                        if data.is_empty() {
                            self.done = true;
                            return Some(BodyRead::Eof);
                        }
                        self.pending = data;
                        self.off = 0;
                        break;
                    }
                    Ok(Err(e)) => {
                        // 读错误与「连接假死」在上层同路（都走重连），这里留一行日志区分
                        log::warn!("[audio] 响应体读取失败: {e}");
                        self.done = true;
                        return Some(BodyRead::TimedOut);
                    }
                    Err(std::sync::mpsc::RecvTimeoutError::Timeout) => continue,
                    Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => {
                        self.done = true;
                        return Some(BodyRead::Eof);
                    }
                }
            }
        }
        let n = (self.pending.len() - self.off).min(out.len());
        out[..n].copy_from_slice(&self.pending[self.off..self.off + n]);
        self.off += n;
        Some(BodyRead::Data(n))
    }
}

fn run_downloader(
    shared: Arc<RangeShared>,
    url: String,
    client: reqwest::blocking::Client,
    initial_resp: reqwest::blocking::Response,
) {
    run_downloader_with(
        shared,
        BodyReader::new(Box::new(initial_resp)),
        move |want, referer| {
            issue_range(&client, &url, referer, want).map(|resp| BodyReader::new(Box::new(resp)))
        },
    );
}

fn run_downloader_with<F>(shared: Arc<RangeShared>, initial_body: BodyReader, mut issue: F)
where
    F: FnMut(u64, &str) -> Result<BodyReader, ()>,
{
    let file = match OpenOptions::new().write(true).open(&shared.file_path) {
        Ok(f) => f,
        Err(_) => {
            shared.failed.store(true, Ordering::SeqCst);
            shared.wake_all();
            return;
        }
    };
    let mut writer = file;
    let mut pos: u64 = 0;
    // 初始响应体就是从 0 开始的流（206 bytes=0- 或 200 全量）
    let mut body = initial_body;
    let mut retries: u32 = 0;
    let mut buf = vec![0u8; 64 * 1024];
    // 流已读到 EOF 但文件尚未完整（存在空洞或被提前掐断）
    let mut eof: bool = false;

    loop {
        if shared.cancelled()
            || shared.complete.load(Ordering::SeqCst)
            || shared.failed.load(Ordering::SeqCst)
        {
            return;
        }

        // seek 重定位：读取方想要的位置未就绪 → 重新发 Range 请求
        // （§6.12：落在未就绪区间且服务端支持 Range → 发起新 Range 请求并重定位下载点）
        // 流已 EOF 时即使 want == pos 也要重发：连接可能被提前掐断，重连补数据
        let want = shared.desired.load(Ordering::SeqCst);
        let want_in_bounds = shared.total_len().is_none_or(|t| want < t);
        if shared.supports_ranges
            && want_in_bounds
            && !shared.is_ready_at(want)
            && (want != pos || eof)
        {
            match issue(want, &shared.referer) {
                Ok(next_body) => {
                    body = next_body;
                    pos = want;
                    eof = false;
                    retries = 0;
                }
                Err(_) => {
                    retries += 1;
                    if retries >= MAX_RETRIES {
                        shared.failed.store(true, Ordering::SeqCst);
                        shared.wake_all();
                        return;
                    }
                    if shared.wait_backoff_or_cancelled(Duration::from_millis(500)) {
                        return;
                    }
                    continue;
                }
            }
        }

        if eof {
            // 空洞待回填且无读取方请求：在条件变量上等待 seek 重定位或读端 Drop 取消。
            // 读端一旦销毁，cancel() 会立即唤醒此处并退出线程，释放文件句柄与缓存保护锁。
            let guard = shared.ready.lock().unwrap_or_else(|p| p.into_inner());
            if shared.cancelled() {
                return;
            }
            let want_now = shared.desired.load(Ordering::SeqCst);
            let want_now_in_bounds = shared.total_len().is_none_or(|t| want_now < t);
            if shared.supports_ranges && want_now_in_bounds && !guard.is_ready_at(want_now) {
                drop(guard);
                continue;
            }
            let (_g, _) = shared
                .ready_cv
                .wait_timeout(guard, IDLE_POLL)
                .unwrap_or_else(|p| p.into_inner());
            continue;
        }

        let Some(read_res) =
            body.read_until_or_cancel(&mut buf, READ_IDLE_TIMEOUT, &shared.cancelled)
        else {
            return;
        };
        match read_res {
            BodyRead::Eof => {
                // EOF：流到达文件尾。仅当就绪区间连续覆盖到总长才算完成；
                // 存在空洞（前向 seek 跳过的区间）时转入空闲，等读取方触发回填。
                // 注：判活是 BodyReader 的空闲读超时（READ_IDLE_TIMEOUT），卡死的
                // 连接走 TimedOut 重试而不是伪装成 EOF —— 走到这里的 Eof 只可能是
                // 服务端正常收尾（无 Content-Length 的 close-delimited 响应），
                // 此时以已收字节数为总长是「信任收尾」的正确语义
                eof = true;
                let total = shared.total_len().unwrap_or(pos);
                if shared.total_len().is_none() {
                    log::warn!(
                        "[audio] 无 Content-Length 的流在 {pos} 字节处收尾（close-delimited）"
                    );
                }
                shared.set_total(total);
                let _ = writer.set_len(total);
                if shared.covers(0, total) {
                    shared.complete.store(true, Ordering::SeqCst);
                    shared.wake_all();
                    return;
                }
                shared.wake_all();
            }
            BodyRead::Data(n) => {
                if shared.total_len().is_some_and(|t| pos + n as u64 > t) {
                    // 超出声明的总长：视为异常，防止缓冲越界
                    shared.failed.store(true, Ordering::SeqCst);
                    shared.wake_all();
                    return;
                }
                if writer.seek(SeekFrom::Start(pos)).is_err()
                    || writer.write_all(&buf[..n]).is_err()
                {
                    shared.failed.store(true, Ordering::SeqCst);
                    shared.wake_all();
                    return;
                }
                shared.add_ready(pos, pos + n as u64);
                pos += n as u64;
                shared.wake_all();
                retries = 0;
            }
            BodyRead::TimedOut => {
                // 空闲读超时（连接假死）与读错误同路：重连或计数重试
                retries += 1;
                log::warn!(
                    "[audio] 响应体空闲超过 {}s，判定连接假死（pos={pos} 第 {retries} 次）",
                    READ_IDLE_TIMEOUT.as_secs()
                );
                if retries >= MAX_RETRIES || !shared.supports_ranges {
                    shared.failed.store(true, Ordering::SeqCst);
                    shared.wake_all();
                    return;
                }
                if shared.wait_backoff_or_cancelled(Duration::from_millis(500 * retries as u64)) {
                    return;
                }
                // Range 模式从当前断点重连
                match issue(pos, &shared.referer) {
                    Ok(next_body) => body = next_body,
                    Err(_) => continue,
                }
            }
        }
    }
}

/// 断流重连用的 Range 请求。
///
/// **必须确认响应体真的从 `from` 开始**（2026-10-03 事故）：服务端偶尔会无视
/// Range 头直接返回 200 + 整文件（CDN 回源、WAF 改写、签名 URL 换源都可能）。
/// 把这种 body 当成「从 from 开始的字节」写进文件偏移 `from`，整条流从此字节错位；
/// 解码器按错位数据切 FLAC 帧，最终在 symphonia 里以整数下溢 panic 打死音频回调
/// 线程 —— 用户看到的是「播到一半卡死、没有任何报错」。
/// 所以这里只接受 2xx 且（`from > 0` 时）必须是 206，Content-Range 起点不符即丢弃。
fn issue_range(
    client: &reqwest::blocking::Client,
    url: &str,
    referer: &str,
    from: u64,
) -> Result<reqwest::blocking::Response, ()> {
    let mut req = client.get(url).header("Range", format!("bytes={from}-"));
    // Referer 由音源包下发（空串 = 不发）。断流重连是**新的一次请求**，
    // 首个请求带了这里就必须带 —— B 站部分 CDN 节点缺它一律 403。
    if !referer.is_empty() {
        req = req.header("Referer", referer);
    }
    let resp = req
        // 宽总量挂死保护（HTTP_TOTAL_GUARD），不是判活：断流重连也要保证
        // 下载线程最终能带着 Err 退出重试
        .timeout(HTTP_TOTAL_GUARD)
        .send()
        .map_err(|_| ())?;
    let status = resp.status();
    // 4xx/5xx 的响应体绝不能当音频数据写进缓冲
    if !status.is_success() {
        log::warn!("[audio] 重连返回 HTTP {status}（请求 bytes={from}-），丢弃本次响应");
        return Err(());
    }
    // from == 0 时 200（整文件）与 206 语义等价，可直接用；from > 0 时 200
    // 意味着 body 从 0 开始，写进去就是错位数据，必须拒绝
    if from > 0 && status != reqwest::StatusCode::PARTIAL_CONTENT {
        log::warn!(
            "[audio] 重连时服务端未按 Range 应答（HTTP {status}，请求 bytes={from}-），丢弃本次响应"
        );
        return Err(());
    }
    if let Some(start) = content_range_start(&resp)
        && start != from
    {
        log::warn!(
            "[audio] 重连响应起点不符（Content-Range 起点 {start} ≠ 请求 {from}），丢弃本次响应"
        );
        return Err(());
    }
    Ok(resp)
}

/// 取 `Content-Range: bytes start-end/total` 里的起点；头缺失或形态异常返回 None。
fn content_range_start(resp: &reqwest::blocking::Response) -> Option<u64> {
    parse_content_range_start(resp.headers().get("content-range")?.to_str().ok()?)
}

fn content_range_total(raw: &str) -> Option<u64> {
    let (range, total) = raw.trim().strip_prefix("bytes ")?.split_once('/')?;
    let (_, end) = range.split_once('-')?;
    let total = total.parse::<u64>().ok()?;
    (end.parse::<u64>().ok()? < total).then_some(total)
}

/// `content_range_start` 的纯解析部分（单测直接打它）。
fn parse_content_range_start(raw: &str) -> Option<u64> {
    let rest = raw.trim().strip_prefix("bytes")?;
    rest.trim_start()
        .split('-')
        .next()?
        .trim()
        .parse::<u64>()
        .ok()
}

/// 供 rodio/symphonia 使用的 Read + Seek 包装。
pub struct HttpRangeReader {
    file: File,
    pos: u64,
    shared: Arc<RangeShared>,
}

impl HttpRangeReader {
    pub fn shared(&self) -> Arc<RangeShared> {
        Arc::clone(&self.shared)
    }
}

impl symphonia::core::io::MediaSource for HttpRangeReader {
    fn is_seekable(&self) -> bool {
        self.shared.total_len().is_some() && (self.shared.supports_ranges() || self.shared.complete())
    }

    fn byte_len(&self) -> Option<u64> {
        self.shared.total_len()
    }
}

impl Drop for HttpRangeReader {
    fn drop(&mut self) {
        // 解码器销毁（切歌 / 播完 / 预加载作废）时立即通知后台下载线程收尾退出，
        // 释放 .part 写句柄与 ActiveCacheFile 保护，停止无效的后台带宽消耗。
        self.shared.cancel();
    }
}

impl Read for HttpRangeReader {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        if buf.is_empty() {
            return Ok(0);
        }
        let shared = &self.shared;
        let total = shared.total_len();
        if let Some(t) = total
            && self.pos >= t
        {
            return Ok(0);
        }
        self.ensure_ready(self.pos)?;

        let total = shared.total_len();
        if let Some(t) = total {
            if self.pos >= t {
                return Ok(0);
            }
        } else if shared.complete() {
            return Ok(0);
        }

        // 只读当前 pos 所在就绪区间的末端为止，绝不越过未就绪字节
        let span_end = shared
            .ready
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .ready_upto(self.pos);
        let upper = total.unwrap_or(u64::MAX).min(span_end);
        let max = upper.saturating_sub(self.pos) as usize;
        let want = buf.len().min(max);
        if want == 0 {
            // ensure_ready 已确认就绪但区间为空：仅可能 complete 且 pos == total
            return Ok(0);
        }

        let mut f = &self.file;
        f.seek(SeekFrom::Start(self.pos))?;
        let n = f.read(&mut buf[..want])?;
        self.pos += n as u64;
        Ok(n)
    }
}

impl Seek for HttpRangeReader {
    fn seek(&mut self, to: SeekFrom) -> io::Result<u64> {
        let new_pos = match to {
            SeekFrom::Start(p) => p as i64,
            SeekFrom::End(e) => {
                let total = self
                    .shared
                    .total_len()
                    .ok_or_else(|| io::Error::other("seek End：总长未知"))?;
                total as i64 + e
            }
            SeekFrom::Current(d) => self.pos as i64 + d,
        };
        if new_pos < 0 {
            return Err(io::Error::new(io::ErrorKind::InvalidInput, "seek 到负位置"));
        }
        self.pos = new_pos as u64;
        // seek 到未就绪区间 → 通知下载线程重定位（字节精确）
        let shared = &self.shared;
        let in_bounds = shared.total_len().is_none_or(|t| self.pos < t);
        if !shared.complete()
            && shared.supports_ranges
            && in_bounds
            && !shared.is_ready_at(self.pos)
        {
            shared.desired.store(self.pos, Ordering::SeqCst);
            shared.wake_all();
        }
        Ok(self.pos)
    }
}

impl HttpRangeReader {
    fn ensure_ready(&self, pos: u64) -> io::Result<()> {
        let shared = &self.shared;
        if shared.cancelled() {
            return Err(io::Error::new(io::ErrorKind::Interrupted, "音频下载已取消"));
        }
        if shared.failed() {
            return Err(io::Error::other("音频下载失败"));
        }
        if let Some(t) = shared.total_len()
            && pos >= t
        {
            return Ok(());
        }
        if shared.complete() {
            return Ok(());
        }
        if !shared.supports_ranges && shared.is_ready_at(pos) {
            return Ok(());
        }

        let deadline = Instant::now() + FIRST_PACKET_TIMEOUT;
        loop {
            if shared.is_ready_at(pos) {
                return Ok(());
            }
            if shared.cancelled() {
                return Err(io::Error::new(io::ErrorKind::Interrupted, "音频下载已取消"));
            }
            if shared.failed.load(Ordering::SeqCst) {
                return Err(io::Error::other("音频下载失败"));
            }
            if shared.complete.load(Ordering::SeqCst) {
                // complete 但 pos 未就绪：pos 超出实际数据长度
                return match shared.total_len() {
                    Some(t) if pos >= t => Ok(()),
                    _ => Err(io::Error::other("音频数据不完整")),
                };
            }
            // 通知下载线程重定位到读取位置
            shared.desired.store(pos, Ordering::SeqCst);
            shared.wake_all();
            let guard = shared.ready.lock().unwrap_or_else(|p| p.into_inner());
            let (g, timeout) = shared
                .ready_cv
                .wait_timeout(guard, Duration::from_millis(100))
                // 毒化容忍：持锁线程 panic 后 Condvar 返回 PoisonError，
                // 就绪区间数据本身不受损，取回内部守卫继续等即可（与上方案
                // file_logger/db/playurl_bridge 的口径一致），否则该请求永久挂起
                .unwrap_or_else(|p| p.into_inner());
            drop(g);
            if timeout.timed_out() && Instant::now() >= deadline && !shared.is_ready_at(pos) {
                return Err(io::Error::new(io::ErrorKind::TimedOut, "等待音频数据超时"));
            }
        }
    }
}

/// Each decoder needs its own bytes and readiness map. Gapless OneLoop can
/// prepare the same URL while the current decoder is still reading it.
fn create_buffer_file(
    cache_dir: &Path,
    url: &str,
) -> io::Result<(PathBuf, File, crate::cache::ActiveCacheFile)> {
    let hash = sha1_hex(url);
    loop {
        let path = cache_dir.join(format!("{hash}-{:016x}.part", fastrand::u64(..)));
        let guard = crate::cache::ActiveCacheFile::protect(&path);
        let mut options = OpenOptions::new();
        options.read(true).write(true).create_new(true);
        // Cache pruning also runs while a successor is queued. Keep both active
        // buffers undeletable until their readers drop, while allowing the
        // downloader's second read/write handle.
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            const FILE_SHARE_READ_WRITE: u32 = 0x1 | 0x2;
            options.share_mode(FILE_SHARE_READ_WRITE);
        }
        match options.open(&path) {
            Ok(file) => return Ok((path, file, guard)),
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(error) => return Err(error),
        }
    }
}

fn sha1_hex(s: &str) -> String {
    let mut h = Sha1::new();
    h.update(s.as_bytes());
    let out = h.finalize();
    out.iter().map(|b| format!("{b:02x}")).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    struct OwnedTestDir(crate::lyric_access::native_fixture::NativeFixture);

    impl OwnedTestDir {
        fn new() -> Self {
            Self(crate::lyric_access::native_fixture::NativeFixture::new(
                "audio-range",
            ))
        }
    }

    #[derive(Default)]
    struct BodyControl {
        stopped: Mutex<bool>,
        wake: Condvar,
    }

    impl BodyControl {
        fn stop(&self) {
            *self.stopped.lock().unwrap_or_else(|p| p.into_inner()) = true;
            self.wake.notify_all();
        }
    }

    /// Silent until explicitly stopped, with an independent finite fail-safe.
    /// No HTTP response, user file, socket, global hook or 30-second sleeper.
    struct ControlledRead(Arc<BodyControl>);

    impl Read for ControlledRead {
        fn read(&mut self, _buf: &mut [u8]) -> io::Result<usize> {
            let stopped = self.0.stopped.lock().unwrap_or_else(|p| p.into_inner());
            let (stopped, _) = self
                .0
                .wake
                .wait_timeout_while(stopped, Duration::from_secs(5), |stopped| !*stopped)
                .unwrap_or_else(|p| p.into_inner());
            if *stopped {
                Ok(0)
            } else {
                Err(io::Error::new(
                    io::ErrorKind::TimedOut,
                    "controlled reader deadline",
                ))
            }
        }
    }

    /// Test-only owner of the actual BodyReader worker. Drop closes the receiver
    /// (also unblocks a full sender), stops controlled Read, and joins on every path.
    struct OwnedBody {
        body: Option<BodyReader>,
        worker: Option<std::thread::JoinHandle<()>>,
        control: Option<Arc<BodyControl>>,
        joined: Arc<AtomicBool>,
    }

    impl OwnedBody {
        fn new(src: Box<dyn Read + Send>, control: Option<Arc<BodyControl>>) -> Self {
            let _owned_root = crate::public_test_fixture::root();
            let (body, worker) = BodyReader::spawn(src);
            Self {
                body: Some(body),
                worker: Some(worker.expect("owned body worker must start")),
                control,
                joined: Arc::new(AtomicBool::new(false)),
            }
        }

        fn silent() -> Self {
            let control = Arc::new(BodyControl::default());
            Self::new(
                Box::new(ControlledRead(Arc::clone(&control))),
                Some(control),
            )
        }

        fn shutdown(&mut self) {
            drop(self.body.take());
            if let Some(control) = &self.control {
                control.stop();
            }
            if let Some(worker) = self.worker.take() {
                let joined = worker.join();
                self.joined.store(true, Ordering::SeqCst);
                if !std::thread::panicking() {
                    joined.expect("owned body worker panicked");
                }
            }
        }
    }

    impl std::ops::Deref for OwnedBody {
        type Target = BodyReader;
        fn deref(&self) -> &Self::Target {
            self.body.as_ref().expect("owned reader already shut down")
        }
    }

    impl std::ops::DerefMut for OwnedBody {
        fn deref_mut(&mut self) -> &mut Self::Target {
            self.body.as_mut().expect("owned reader already shut down")
        }
    }

    impl Drop for OwnedBody {
        fn drop(&mut self) {
            self.shutdown();
        }
    }

    #[test]
    fn repeated_url_buffers_preserve_independent_bytes() {
        let dir = OwnedTestDir::new();
        let (first_path, mut first, _first_guard) =
            create_buffer_file(&dir.0, "https://audio.test/same.flac").unwrap();
        first.write_all(b"current audio bytes").unwrap();
        let (next_path, mut next, _next_guard) =
            create_buffer_file(&dir.0, "https://audio.test/same.flac").unwrap();
        next.write_all(b"preloaded audio").unwrap();
        assert_ne!(first_path, next_path);
        first.seek(SeekFrom::Start(0)).unwrap();
        next.seek(SeekFrom::Start(0)).unwrap();
        let mut current_bytes = Vec::new();
        let mut next_bytes = Vec::new();
        first.read_to_end(&mut current_bytes).unwrap();
        next.read_to_end(&mut next_bytes).unwrap();
        assert_eq!(current_bytes, b"current audio bytes");
        assert_eq!(next_bytes, b"preloaded audio");
        #[cfg(windows)]
        {
            assert!(std::fs::remove_file(&first_path).is_err());
            assert!(std::fs::remove_file(&next_path).is_err());
        }
        drop(first);
        drop(next);
        std::fs::remove_file(first_path).unwrap();
        std::fs::remove_file(next_path).unwrap();
        std::fs::remove_dir(dir.0.path()).unwrap();
    }

    #[test]
    fn ready_spans_merge_and_cover() {
        let mut s = ReadySpans::default();
        s.add(0, 100);
        s.add(200, 300);
        assert!(s.is_ready_at(0) && s.is_ready_at(50) && !s.is_ready_at(150));
        assert_eq!(s.ready_upto(150), 150);
        assert_eq!(s.ready_upto(0), 100);
        s.add(100, 200); // 相邻合并
        assert_eq!(s.ready_upto(0), 300);
        s.add(400, 500);
        s.add(300, 400); // 三段合并
        assert!(s.covers(0, 500));
        assert_eq!(s.total_bytes(), 500);
    }

    #[test]
    fn ready_spans_backward_overlap() {
        let mut s = ReadySpans::default();
        s.add(0, 1000);
        s.add(500, 1500); // 重叠合并
        assert_eq!(s.ready_upto(0), 1500);
        assert_eq!(s.total_bytes(), 1500);
    }

    /// Content-Range 起点解析：断流重连靠它判定「body 到底从哪开始」，
    /// 判错就会把错位数据写进缓冲（2026-10-03 FLAC panic 事故的源头）。
    #[test]
    fn partial_response_length_is_not_the_full_cache_length() {
        assert_eq!(content_range_total("bytes 0-1023/4096"), Some(4096));
        assert_eq!(content_range_total("bytes 0-1023/*"), None);
        assert_eq!(content_range_total("bytes 0-1023/512"), None);
    }

    #[test]
    fn parse_content_range_start_variants() {
        assert_eq!(parse_content_range_start("bytes 0-1023/4096"), Some(0));
        assert_eq!(
            parse_content_range_start("bytes 1024-2047/4096"),
            Some(1024)
        );
        assert_eq!(parse_content_range_start("bytes  1024-2047/*"), Some(1024));
        assert_eq!(
            parse_content_range_start("  bytes 4096-8191/8192  "),
            Some(4096)
        );
        // 形态异常一律 None（调用方只在拿到 Some 时做强校验）
        assert_eq!(parse_content_range_start(""), None);
        assert_eq!(parse_content_range_start("bytes */4096"), None);
        assert_eq!(parse_content_range_start("items 0-1/2"), None);
        assert_eq!(parse_content_range_start("bytes abc-2047/4096"), None);
    }

    /// 正常流：BodyReader 应按序吐字节，并把 EOF 稳定报成 Eof。
    #[test]
    fn body_reader_yields_bytes_then_eof() {
        let src: Box<dyn Read + Send> = Box::new(std::io::Cursor::new(vec![1u8, 2, 3, 4, 5]));
        let mut body = OwnedBody::new(src, None);
        let mut out = [0u8; 8];
        match body.read_with_timeout(&mut out, Duration::from_secs(5)) {
            BodyRead::Data(n) => assert_eq!(&out[..n], &[1, 2, 3, 4, 5]),
            _ => panic!("期望读到数据"),
        }
        assert!(matches!(
            body.read_with_timeout(&mut out, Duration::from_secs(5)),
            BodyRead::Eof
        ));
        // EOF 可重复读取，不应再次阻塞
        assert!(matches!(
            body.read_with_timeout(&mut out, Duration::from_secs(5)),
            BodyRead::Eof
        ));
    }

    /// 假死连接：服务端不关连接也不发数据 → 必须报 TimedOut 而不是把下载线程冻死。
    #[test]
    fn body_reader_reports_idle_timeout() {
        let mut body = OwnedBody::silent();
        let mut out = [0u8; 8];
        let started = Instant::now();
        let got = body.read_with_timeout(&mut out, Duration::from_millis(150));
        assert!(matches!(got, BodyRead::TimedOut));
        // 关键：判死必须发生在空闲阈值上，而不是被后台线程拖到 30s
        assert!(started.elapsed() < Duration::from_secs(5));
        body.shutdown();
        assert!(body.joined.load(Ordering::SeqCst));
    }

    #[test]
    fn body_reader_owned_shutdown_joins_without_draining_all_frames() {
        let src = Box::new(std::io::Cursor::new(vec![
            9u8;
            64 * 1024 * (BODY_CHANNEL_CAP + 2)
        ]));
        let mut body = OwnedBody::new(src, None);
        let joined = Arc::clone(&body.joined);
        let mut out = [0; 1];
        assert!(matches!(
            body.read_with_timeout(&mut out, Duration::from_secs(5)),
            BodyRead::Data(1)
        ));
        assert_eq!(out, [9]);
        // Closing the receiver releases even a worker waiting on a full channel.
        drop(body);
        assert!(joined.load(Ordering::SeqCst));
    }

    #[test]
    fn body_reader_owned_shutdown_joins_during_unwind() {
        let body = OwnedBody::silent();
        let joined = Arc::clone(&body.joined);
        let control = Arc::clone(body.control.as_ref().unwrap());
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(move || {
            let _owned_body = body;
            panic!("exercise owned reader assertion-unwind cleanup");
        }));
        assert!(result.is_err());
        assert!(joined.load(Ordering::SeqCst));
        assert!(*control.stopped.lock().unwrap());
    }

    /// 读侧缓冲区小于单帧时，帧内剩余字节必须留到下一次读，不能丢。
    #[test]
    fn body_reader_preserves_partial_frame() {
        let src: Box<dyn Read + Send> = Box::new(std::io::Cursor::new(vec![7u8; 100]));
        let mut body = OwnedBody::new(src, None);
        let mut out = [0u8; 3];
        match body.read_with_timeout(&mut out, Duration::from_secs(5)) {
            BodyRead::Data(n) => assert_eq!(n, 3),
            _ => panic!("期望读到数据"),
        }
        assert_eq!(out, [7, 7, 7]);
        match body.read_with_timeout(&mut out, Duration::from_secs(5)) {
            BodyRead::Data(n) => assert_eq!(n, 3),
            _ => panic!("期望继续读到数据"),
        }
    }

    /// 单曲缓冲上限必须盖得住 flac24bit（实测单曲最大约 135MB）。
    /// 100MB 时代真机复现过：`音频文件超出缓冲上限（141238577 字节）`。
    #[test]
    #[allow(clippy::assertions_on_constants)] // 刻意的常量回归守卫：调低上限时测试必须红
    fn buffer_limit_covers_flac24bit_tracks() {
        const REAL_FLAC24BIT_BYTES: u64 = 141_238_577;
        assert!(
            MAX_BUFFER_BYTES > REAL_FLAC24BIT_BYTES,
            "上限 {MAX_BUFFER_BYTES} 字节盖不住实测的 {REAL_FLAC24BIT_BYTES} 字节 flac24bit"
        );
    }

    /// 上限判据只认自己这条文案：可重取的失败（HTTP 5xx、起点异常、连接中断）
    /// 绝不能被误判成「文件过大」，否则引擎会白白放弃本可救回的地址。
    #[test]
    fn buffer_limit_predicate_matches_only_the_cap_message() {
        // 真·超限文案（含字节数与上限）
        let real = format!(
            "{BUFFER_LIMIT_PREFIX}（{} 字节，上限 {MAX_BUFFER_BYTES} 字节）",
            141_238_577u64
        );
        assert!(is_buffer_limit_error(&real));

        // 可重取的失败：一个都不许命中
        for other in [
            "HTTP 状态 503",
            "HTTP 状态 502 Bad Gateway",
            "Content-Range 起点异常：期望 0，实际 1048576",
            "连接中断: connection reset by peer",
            "请求超时",
            "播放地址解析失败",
            "",
        ] {
            assert!(
                !is_buffer_limit_error(other),
                "「{other}」不该被判成文件过大"
            );
        }
    }

    /// 前向 seek 留下未下载空洞并在文件尾进入 EOF 待回填态后，一旦读端 Drop，
    /// 下载线程必须立即退出并释放写句柄与缓存保护锁（回归修复：永久空转泄漏）。
    #[test]
    fn dropping_reader_after_forward_seek_eof_exits_downloader_and_releases_file() {
        let dir = OwnedTestDir::new();
        let total = 1024u64;
        let full_data: Vec<u8> = (0..total).map(|i| (i % 251) as u8).collect();
        let (file_path, file, cache_guard) =
            create_buffer_file(&dir.0, "https://audio.test/hole-eof.flac").unwrap();
        file.set_len(total).unwrap();

        let shared = Arc::new(RangeShared {
            url: "https://audio.test/hole-eof.flac".into(),
            referer: String::new(),
            file_path: file_path.clone(),
            _cache_guard: cache_guard,
            supports_ranges: true,
            ready: Mutex::new(ReadySpans::default()),
            ready_cv: Condvar::new(),
            desired: AtomicU64::new(0),
            total_len: Mutex::new(Some(total)),
            complete: AtomicBool::new(false),
            failed: AtomicBool::new(false),
            cancelled: AtomicBool::new(false),
        });

        // 初始流只给前 128 字节便断开，模拟随后前向 seek 到 512..1024 读到文件尾
        let initial = BodyReader::new(Box::new(std::io::Cursor::new(full_data[..128].to_vec())));
        let dl_shared = Arc::clone(&shared);
        let data_for_ranges = full_data.clone();
        let handle = std::thread::spawn(move || {
            let _guard = DownloaderGuard {
                shared: Arc::clone(&dl_shared),
            };
            run_downloader_with(dl_shared, initial, move |want, _| {
                let start = want as usize;
                if start >= data_for_ranges.len() {
                    return Err(());
                }
                Ok(BodyReader::new(Box::new(std::io::Cursor::new(
                    data_for_ranges[start..].to_vec(),
                ))))
            });
        });

        let mut reader = HttpRangeReader {
            file,
            pos: 0,
            shared: Arc::clone(&shared),
        };
        let mut head = [0u8; 64];
        assert_eq!(reader.read(&mut head).unwrap(), 64);
        assert_eq!(&head[..], &full_data[..64]);

        // 前向跳过 128..512 制造空洞，直接读到 1024 文件尾
        reader.seek(SeekFrom::Start(512)).unwrap();
        let mut tail = Vec::new();
        reader.read_to_end(&mut tail).unwrap();
        assert_eq!(tail.len(), 512);
        assert_eq!(&tail[..], &full_data[512..]);
        assert!(!shared.complete(), "128..512 仍有空洞，complete 必为 false");

        // 丢弃读端（模拟切歌或播完）：下载线程必须在极短时间内醒来并退出
        let started = Instant::now();
        drop(reader);
        handle.join().expect("downloader thread must exit cleanly");
        assert!(
            started.elapsed() < Duration::from_secs(1),
            "下载线程应在读端销毁后立即退出，实际耗时 {:?}",
            started.elapsed()
        );
        assert!(shared.cancelled());

        // 释放最后的测试引用后，缓冲文件与 ActiveCacheFile 句柄均已关闭，可正常清理
        drop(shared);
        std::fs::remove_file(&file_path).unwrap();
        std::fs::remove_dir(dir.0.path()).unwrap();
    }

    /// 弱网/假死连接下用户切歌（Drop HttpRangeReader）：下载线程不得卡满 20s 空闲超时。
    #[test]
    fn dropping_reader_aborts_stalled_stream_promptly() {
        let dir = OwnedTestDir::new();
        let (file_path, file, cache_guard) =
            create_buffer_file(&dir.0, "https://audio.test/stalled.flac").unwrap();
        let shared = Arc::new(RangeShared {
            url: "https://audio.test/stalled.flac".into(),
            referer: String::new(),
            file_path: file_path.clone(),
            _cache_guard: cache_guard,
            supports_ranges: true,
            ready: Mutex::new(ReadySpans::default()),
            ready_cv: Condvar::new(),
            desired: AtomicU64::new(0),
            total_len: Mutex::new(Some(4096)),
            complete: AtomicBool::new(false),
            failed: AtomicBool::new(false),
            cancelled: AtomicBool::new(false),
        });
        let control = Arc::new(BodyControl::default());
        let (stalled_body, body_worker) =
            BodyReader::spawn(Box::new(ControlledRead(Arc::clone(&control))));
        let dl_shared = Arc::clone(&shared);
        let handle = std::thread::spawn(move || {
            let _guard = DownloaderGuard {
                shared: Arc::clone(&dl_shared),
            };
            run_downloader_with(dl_shared, stalled_body, |_, _| Err(()));
        });

        let reader = HttpRangeReader {
            file,
            pos: 0,
            shared: Arc::clone(&shared),
        };
        let started = Instant::now();
        drop(reader);
        handle.join().expect("downloader must exit on reader drop");
        assert!(
            started.elapsed() < Duration::from_secs(1),
            "假死流应在百毫秒级响应取消，实际 {:?}",
            started.elapsed()
        );
        control.stop();
        body_worker.unwrap().join().unwrap();
        drop(shared);
        std::fs::remove_file(&file_path).unwrap();
        std::fs::remove_dir(dir.0.path()).unwrap();
    }
}
