//! 播客文稿 Tauri 命令链集成专项（fetch → SQLite 按集键落库 → 重开 → view 读取）。
//!
//! 定位（显式专项，不进普通 libtest 默认集）：
//! - **Windows-only**：依赖 Wry 运行时、`AudioEngine::spawn` 真实音频线程与
//!   `Builder::any_thread()`（tao Windows 事件循环）。
//! - **#[ignore] 显式选择**：`cargo test -- --ignored` 才运行；需要
//!   `PODCAST_IT_FIXTURE_DIR`（含 feed.xml + transcript-1.vtt 的公开样本目录，
//!   无默认值——拒绝隐式机器路径），可选 `PODCAST_IT_EVIDENCE_DIR`（设置才
//!   保存证据，未设置不写任何证据文件）。
//! - **每轮新建独立临时目录**（%TEMP%/qt-podcast-fetch-it-<pid>-<nanos>），不
//!   复用、不删除旧目录；结束保留供检查。
//! - **进程级网络配置退出恢复**：记取运行前 `net_config::current()`，
//!   `catch_unwind` 包裹用例体，无论成败/panic 都恢复后再交回结果。
//!
//! 调用层：`tauri::Builder::default().any_thread().build(generate_context!())`
//! 的真实 Wry App（不开窗口不 `run`），`manage` 真 `AppState`，`app.state()`
//! 构造 `State`，`async_runtime::block_on` 直呼生产 `#[tauri::command]` 函数
//! 本体——**非前端 IPC 通道**，收据如实声明。本地 HTTP 代理经生产
//! `net_config` custom 代理通道回放缓存公开样本字节，不访问外网；//! `app_paths` 测试构建强制便携根，安装版数据不触碰。

mod tests {
    use crate::db::Database;
    use crate::podcast_subtitles::{cmd_podcast_subtitles, cmd_podcast_subtitles_fetch, load, Cue};
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{Arc, Mutex};
    use tauri::Manager;

    const FEED_URL: &str = "http://feeds.truefans.fm/rss/6750170d97d4af53ccbaec06/";
    const AUDIO_URL: &str = "https://op3.dev/e,pg=62b413c2-81c1-51d6-8c16-66b0663fe3bc/cdn.truefans.fm/audio/podcasts/6750170d97d4af53ccbaec06/episodes/6925710532a52171c65de02d/chapters-apple-update.mp3";

    /// 金标 = 生产 parse(transcript-1.vtt, "text/vtt") 的 5 段：(startMs, endMs,
    /// 原句前 40 字符, 原句字符数)。
    const GOLDEN: [(i64, i64, &str, usize); 5] = [
        (
            6080,
            118930,
            "Welcome back to Podcasting 2.0 in Practi",
            1499,
        ),
        (
            119090,
            229080,
            "16 of this show where James Cridland cha",
            1492,
        ),
        (
            229080,
            330550,
            "control, both at the point of creating t",
            1495,
        ),
        (
            330550,
            430310,
            "Creators from TrueFans, a show I make wi",
            1500,
        ),
        (
            430310,
            496490,
            "it. If, however, you absolutely do not w",
            805,
        ),
    ];

    /// 公开样本目录（必填，无默认值）。
    fn fixture_dir() -> std::path::PathBuf {
        std::env::var("PODCAST_IT_FIXTURE_DIR")
            .map(std::path::PathBuf::from)
            .unwrap_or_else(|_| {
                panic!(
                    "PODCAST_IT_FIXTURE_DIR 未设置：本专项需要显式提供公开样本目录 \
                     （feed.xml + transcript-1.vtt），用 cargo test -- --ignored 运行"
                )
            })
    }

    /// 证据目录（可选：设置才保存证据文件）。
    fn evidence_dir_opt() -> Option<std::path::PathBuf> {
        std::env::var("PODCAST_IT_EVIDENCE_DIR")
            .ok()
            .map(std::path::PathBuf::from)
    }

    /// 每轮新建的独立临时目录（不删除旧目录/用户文件）。
    fn scratch_dir() -> std::path::PathBuf {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .expect("系统时间早于 UNIX_EPOCH")
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "qt-podcast-fetch-it-{}-{nanos}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir).expect("创建本轮独立临时目录");
        dir
    }

    /// 本地 HTTP 代理（只处理绝对 URI GET）：请求行含 "/rss" 或 ".xml" → 适配后
    /// 的 feed.xml 字节；其余 → transcript-1.vtt 原始字节。
    fn spawn_proxy(feed: Vec<u8>, vtt: Vec<u8>) -> (u16, Arc<AtomicBool>, Arc<Mutex<Vec<String>>>) {
        let listener = TcpListener::bind("127.0.0.1:0").expect("绑定本地代理端口");
        let port = listener.local_addr().expect("读取本地代理端口").port();
        let running = Arc::new(AtomicBool::new(true));
        let log: Arc<Mutex<Vec<String>>> = Arc::default();
        let feed = Arc::new(feed);
        let vtt = Arc::new(vtt);
        {
            let running = Arc::clone(&running);
            let log = Arc::clone(&log);
            std::thread::Builder::new()
                .name("it-http-proxy".into())
                .spawn(move || {
                    while running.load(Ordering::SeqCst) {
                        let Ok((mut stream, _)) = listener.accept() else { break };
                        let _ = stream.set_read_timeout(Some(std::time::Duration::from_secs(5)));
                        let mut req = Vec::new();
                        let mut buf = [0u8; 4096];
                        loop {
                            match stream.read(&mut buf) {
                                Ok(0) | Err(_) => break,
                                Ok(n) => {
                                    req.extend_from_slice(&buf[..n]);
                                    if req.windows(4).any(|w| w == b"\r\n\r\n")
                                        || req.len() > 128 * 1024
                                    {
                                        break;
                                    }
                                }
                            }
                        }
                        let first = String::from_utf8_lossy(&req)
                            .lines()
                            .next()
                            .unwrap_or_default()
                            .to_owned();
                        log.lock().unwrap().push(first.clone());
                        let is_feed = first.contains("/rss") || first.contains(".xml");
                        let (ctype, body): (&str, &Vec<u8>) = if is_feed {
                            ("application/rss+xml", &feed)
                        } else {
                            ("text/vtt", &vtt)
                        };
                        let head = format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: {ctype}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                            body.len()
                        );
                        let _ = stream.write_all(head.as_bytes());
                        let _ = stream.write_all(body);
                    }
                })
                .expect("启动本地代理线程");
        }
        (port, running, log)
    }

    fn cue_facts(cues: &[Cue]) -> Vec<serde_json::Value> {
        cues.iter()
            .map(|c| {
                serde_json::json!({
                    "startMs": c.start_ms,
                    "endMs": c.end_ms,
                    "chars": c.text.chars().count(),
                    "head40": c.text.chars().take(40).collect::<String>(),
                })
            })
            .collect()
    }

    fn assert_golden(cues: &[Cue], label: &str) {
        assert_eq!(cues.len(), 5, "{label} 应为 5 段");
        for (i, (cue, (start, end, head40, chars))) in cues.iter().zip(GOLDEN).enumerate() {
            assert_eq!(cue.start_ms, start, "{label} 第 {i} 段起始毫秒");
            assert_eq!(cue.end_ms, end, "{label} 第 {i} 段结束毫秒");
            assert!(
                cue.text.starts_with(head40),
                "{label} 第 {i} 段原句开头不符：{}",
                cue.text.chars().take(40).collect::<String>()
            );
            assert_eq!(cue.text.chars().count(), chars, "{label} 第 {i} 段原句长度");
        }
    }

    /// 用例体：返回证据 JSON；不在此恢复网络配置（由外层统一退出恢复）。
    fn run_case(scratch: &std::path::Path) -> serde_json::Value {
        let db_path = scratch.join("data").join("music.db");
        std::fs::create_dir_all(db_path.parent().expect("父目录存在")).expect("创建临时库目录");

        // 1) 临时空库 + 完整迁移（生产入口 Database::open）
        let db = Arc::new(Database::open(&db_path).expect("打开临时数据库"));
        assert!(db_path.is_file(), "临时库文件应落盘");

        // 2) 真实 net_config::apply 注入本地代理（custom 模式；代理地址不走 net_guard）
        let fixture = fixture_dir();
        let raw_feed = std::fs::read(fixture.join("feed.xml")).expect("读取样本 feed.xml");
        let raw_vtt =
            std::fs::read(fixture.join("transcript-1.vtt")).expect("读取样本 transcript-1.vtt");
        // 仅在内存中把文稿链接 https→http（本地代理无法 MITM TLS）；VTT 字节不动
        let feed_adapted = String::from_utf8(raw_feed.clone())
            .expect("feed.xml 应为 UTF-8")
            .replace(
                "https://cdn.truefans.fm/transcript",
                "http://cdn.truefans.fm/transcript",
            )
            .into_bytes();
        assert_ne!(
            feed_adapted.len(),
            raw_feed.len(),
            "适配应至少改动一条 https 文稿链接"
        );
        assert!(feed_adapted != raw_feed);
        let (port, stop, proxy_log) = spawn_proxy(feed_adapted, raw_vtt.clone());
        // with 闭包要求 rusqlite::Error；把 apply 的 String 错误转进去再由 with 转回
        let applied = db
            .with(|conn| {
                crate::net_config::apply(
                    conn,
                    crate::net_config::NetConfig {
                        proxy_mode: crate::net_config::PROXY_MODE_CUSTOM.to_owned(),
                        proxy_url: format!("http://127.0.0.1:{port}"),
                        source_timeout_ms: 15_000,
                    },
                )
                .map_err(|e| rusqlite::Error::ToSqlConversionFailure(e.into()))
            })
            .expect("应用代理配置");
        assert_eq!(applied.proxy_mode, crate::net_config::PROXY_MODE_CUSTOM);
        assert_eq!(applied.proxy_url, format!("http://127.0.0.1:{port}"));

        // 3) 种入订阅 + 单集（transcripts_json 空 → 强制走 RSS 重新拉取分支）
        db.with(|c| {
            c.execute(
                "INSERT INTO podcast_shows(id,url,title,author,description,image,last_fetched_at,created_at) \
                 VALUES('it-show',?1,'Podcasting 2.0 in Practice','','','','2026-11-18T00:00:00Z','2026-11-18T00:00:00Z')",
                [FEED_URL],
            )
        })
        .expect("插入测试订阅");
        db.with(|c| {
            c.execute(
                "INSERT INTO podcast_episodes(id,show_id,title,description,audio_url,duration_ms,published_at,played,position_ms,created_at) \
                 VALUES('it-ep','it-show','Chapters in Apple Podcasts','',?1,496490,0,0,0,'2026-11-18T00:00:00Z')",
                [AUDIO_URL],
            )
        })
        .expect("插入测试单集");

        // 4) 真实 Wry App（无窗口无 run）+ 真 AppState
        // libtest 在工作线程上跑测试，Windows 的 tao 事件循环需要 any_thread
        let app = tauri::Builder::default()
            .any_thread()
            .build(tauri::generate_context!())
            .expect("构建测试 Tauri App");
        let url_cache = Arc::new(crate::provider::url_cache::PlayUrlCache::new());
        let engine = crate::audio::engine::AudioEngine::spawn(
            app.handle().clone(),
            scratch.join("engine-cache"),
            Arc::clone(&url_cache),
            Some(Arc::clone(&db)),
        );
        app.manage(crate::AppState {
            url_cache,
            engine,
            cache_root: std::sync::Mutex::new(scratch.join("cache-root")),
            db: Some(Arc::clone(&db)),
            astral: Arc::new(crate::astral::AstralClient::new(
                "https://astral.invalid.example/",
            )),
            downloads: Arc::new(crate::download::DownloadManager::new()),
            library_watch: std::sync::Mutex::new(None),
        });

        // 5) 文稿获取命令（生产 #[tauri::command] 本体，State/AppHandle 直呼）
        let fetched = tauri::async_runtime::block_on(cmd_podcast_subtitles_fetch(
            app.state::<crate::AppState>(),
            AUDIO_URL.to_owned(),
            "it-job-1".to_owned(),
        ))
        .expect("fetch 命令应成功")
        .expect("首次 fetch 应返回文档");
        assert_eq!(fetched.source, "publisher");
        assert_eq!(fetched.revision, 1);
        assert!(fetched.timed);
        assert_eq!(fetched.duration_ms, 496490);
        assert_golden(&fetched.cues, "fetch 返回");

        // 6) 直接查 SQLite：按本集键（episode_id）落库，revision=1
        let (rev, json): (i64, String) = db
            .with(|c| {
                c.query_row(
                    "SELECT revision, document_json FROM podcast_subtitles WHERE episode_id='it-ep'",
                    [],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
            })
            .expect("读取落库行");
        assert_eq!(rev, 1, "落库 revision 应为 1");
        let tj: String = db
            .with(|c| {
                c.query_row(
                    "SELECT transcripts_json FROM podcast_episodes WHERE id='it-ep'",
                    [],
                    |r| r.get(0),
                )
            })
            .expect("读 transcripts_json");
        assert!(
            tj.contains("chapters-apple-update.vtt"),
            "transcripts_json 应带回写文稿链接"
        );

        // 7) 应用读取命令（podcast_subtitles view）：同一命令读取刚落库文档
        let view = tauri::async_runtime::block_on(cmd_podcast_subtitles(
            app.handle().clone(),
            app.state::<crate::AppState>(),
            AUDIO_URL.to_owned(),
        ))
        .expect("view 命令应成功");
        let vj = serde_json::to_value(&view).expect("序列化 SubtitleView");
        assert_eq!(vj["document"]["revision"], serde_json::json!(1));
        assert_eq!(vj["document"]["durationMs"], serde_json::json!(496490));
        assert_eq!(vj["document"]["cues"].as_array().map(Vec::len), Some(5));
        assert_eq!(vj["hasPublisherTranscript"], serde_json::json!(true));
        assert_eq!(vj["audioReady"], serde_json::json!(false));
        assert_eq!(vj["audioFileName"], serde_json::json!(""));

        // 8) 重开：丢掉全部句柄后重新 Database::open 同一文件，load 按集键取回
        drop(db);
        let db2 = Database::open(&db_path).expect("重开临时数据库");
        let reloaded = load(&db2, "it-ep").expect("重开后 load");
        assert_eq!(reloaded.source, "publisher");
        assert_eq!(reloaded.revision, 1);
        assert_eq!(reloaded.duration_ms, 496490);
        assert_golden(&reloaded.cues, "重开 load");
        let (rev2, _): (i64, String) = db2
            .with(|c| {
                c.query_row(
                    "SELECT revision, document_json FROM podcast_subtitles WHERE episode_id='it-ep'",
                    [],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
            })
            .expect("重开后读行");
        assert_eq!(rev2, 1);

        // 停本地代理（accept 解阻塞；目录保留不清理）
        stop.store(false, Ordering::SeqCst);
        let _ = std::net::TcpStream::connect(("127.0.0.1", port));

        serde_json::json!({
            "test": "podcast_subtitles fetch 命令链集成（Tauri 命令 → SQLite → 重开 → view）",
            "executionLayer": "生产 #[tauri::command] 函数本体直呼（Builder::build 的 Wry App，无窗口无 run，manage/state 构造 State，非前端 IPC）",
            "fixture": {
                "dir": fixture.display().to_string(),
                "feedBytes": raw_feed.len(),
                "vttBytes": raw_vtt.len(),
                "adaptation": "仅内存中把 feed 的文稿链接 https://cdn.truefans.fm/transcript → http（本地代理无法 MITM TLS）；transcript-1.vtt 字节原样回放",
            },
            "db": db_path.display().to_string(),
            "feedUrl": FEED_URL,
            "audioUrl": AUDIO_URL,
            "proxyPort": port,
            "proxyLog": *proxy_log.lock().unwrap(),
            "fetched": {
                "revision": fetched.revision,
                "source": fetched.source,
                "timed": fetched.timed,
                "durationMs": fetched.duration_ms,
                "cues": cue_facts(&fetched.cues),
            },
            "dbRow": { "episodeId": "it-ep", "revision": rev, "documentJsonLen": json.len() },
            "view": vj,
            "reopened": {
                "revision": reloaded.revision,
                "source": reloaded.source,
                "durationMs": reloaded.duration_ms,
                "cues": cue_facts(&reloaded.cues),
            },
        })
    }

    #[test]
    #[ignore = "显式专项（Windows-only）：需 PODCAST_IT_FIXTURE_DIR（feed.xml+transcript-1.vtt，无默认值）；可选 PODCAST_IT_EVIDENCE_DIR 保存证据；cargo test -- --ignored --test-threads=1 运行"]
    fn fetch_command_writes_by_episode_key_and_reloads_identically() {
        let scratch = scratch_dir();
        let prior = crate::net_config::current();
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| run_case(&scratch)));
        // 退出恢复：无论成功/断言失败/panic，把进程级网络配置恢复为运行前状态
        if let Ok(db) = Database::open(&scratch.join("data").join("music.db")) {
            let _ = db.with(|c| {
                crate::net_config::apply(c, prior)
                    .map_err(|e| rusqlite::Error::ToSqlConversionFailure(e.into()))
            });
        }
        match result {
            Ok(evidence) => {
                println!("[it] 本轮独立临时目录（保留供检查）：{}", scratch.display());
                match evidence_dir_opt() {
                    Some(dir) => {
                        std::fs::create_dir_all(&dir).expect("创建证据目录");
                        std::fs::write(
                            dir.join("evidence.json"),
                            serde_json::to_vec_pretty(&evidence).expect("序列化证据"),
                        )
                        .expect("写证据文件");
                        let _ = std::fs::copy(
                            scratch.join("data").join("music.db"),
                            dir.join("music.db"),
                        );
                        println!("[it] 证据已写 {}", dir.join("evidence.json").display());
                    }
                    None => println!("[it] PODCAST_IT_EVIDENCE_DIR 未设置，不保存证据文件"),
                }
            }
            Err(payload) => std::panic::resume_unwind(payload),
        }
    }
}
