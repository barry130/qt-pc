//! 播客文稿**前端 IPC** 集成专项：真实 WebView2 窗口 + 生产 `invoke_handler` 注册 +
//! 与 `src/services/podcastSubtitles.ts` 同名同参的 `window.__TAURI_INTERNALS__.invoke`
//! 调用（invoke 串/参数与生产前端完全一致），从 WebView 内取到五段文稿并回读 SQLite。
//!
//! **验证的层（如实声明）**：真实 Wry/WebView2 窗口内 JS invoke → tauri IPC 反序列化
//! （CommandItem）→ 生产 `#[tauri::command(rename=...)]` 函数 → SQLite → invoke 回包 →
//! JS 收到五段 → 测试命令回报。**未验证的层**：React 组件点击（PodcastSubtitles 组件
//! 未挂载运行，本页为 ipcverify 协议回放页而非产品前端页面）；生产 TS service 模块代码
//! 本身未执行（invoke 串与其逐字一致，见 src/services/podcastSubtitles.ts:47-48）。
//!
//! 页面：自注册 `ipcverify://localhost/index.html` 协议回放页（cargo test 属 dev 语境，
//! `WebviewUrl::App` 会解析到无 dev server 的 devUrl；自定义协议页可在测试构建里真实
//! 加载并使用 IPC，与产品 qtres 自定义协议同模式）。
//!
//! 隔离保证：唯一窗口 label（podcast-ipc-verify）、独立 WebView2 data_directory（本轮
//! temp）、临时 SQLite 库、隐藏窗口、**零插件初始化**（无单实例/深度链接/系统协议注册，
//! 不触碰用户正在使用的窗口与安装版数据）；app identifier 沿用 generate_context 产品
//! 配置未修改。fixture/证据目录与退出恢复同 fetch_it 约定（PODCAST_IT_FIXTURE_DIR
//! 必填、PODCAST_IT_EVIDENCE_DIR 可选、catch_unwind 恢复进程级网络配置）。
//! Windows-only + #[ignore] 显式专项。

mod tests {
    use crate::db::Database;
    use crate::podcast_subtitles::load;
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{Arc, Mutex, OnceLock};
    use std::time::Duration;
    use tauri::Manager;

    const FEED_URL: &str = "http://feeds.truefans.fm/rss/6750170d97d4af53ccbaec06/";
    const AUDIO_URL: &str = "https://op3.dev/e,pg=62b413c2-81c1-51d6-8c16-66b0663fe3bc/cdn.truefans.fm/audio/podcasts/6750170d97d4af53ccbaec06/episodes/6925710532a52171c65de02d/chapters-apple-update.mp3";

    /// 金标 = 生产 parse(transcript-1.vtt) 的 5 段。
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

    /// WebView 回报通道（测试专属命令，仅本专项的 handler 注册，不进产品 lib.rs）。
    static REPORT: OnceLock<Mutex<Option<String>>> = OnceLock::new();

    fn report_cell() -> &'static Mutex<Option<String>> {
        REPORT.get_or_init(|| Mutex::new(None))
    }

    /// WebView 回报命令：存证后请求事件循环退出（run_return 返回，测试线程续行）。
    #[tauri::command]
    fn podcast_it_report(app: tauri::AppHandle, payload: String) {
        *report_cell().lock().unwrap() = Some(payload);
        app.exit(0);
    }

    /// 验证页（自注册 ipcverify 协议回放，避免 devUrl/custom-protocol 语境问题）。
    const PAGE_HTML: &str = "<!doctype html><html><head><meta charset=\"utf-8\"><title>podcast-ipc-verify</title></head><body><h1>podcast-ipc-verify</h1></body></html>";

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

    fn evidence_dir_opt() -> Option<std::path::PathBuf> {
        std::env::var("PODCAST_IT_EVIDENCE_DIR")
            .ok()
            .map(std::path::PathBuf::from)
    }

    fn scratch_dir() -> std::path::PathBuf {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .expect("系统时间早于 UNIX_EPOCH")
            .as_nanos();
        let dir =
            std::env::temp_dir().join(format!("qt-podcast-ipc-it-{}-{nanos}", std::process::id()));
        std::fs::create_dir_all(&dir).expect("创建本轮独立临时目录");
        dir
    }

    /// 本地 HTTP 代理："/rss" 或 ".xml" → feed.xml 适配字节；其余 → transcript-1.vtt。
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
                        let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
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

    /// JS 收到的 cue（camelCase 或 snake_case 键均兼容）对金标逐段断言。
    fn assert_golden_json(cues: &[serde_json::Value], label: &str) {
        assert_eq!(cues.len(), 5, "{label} 应为 5 段");
        for (i, (cue, (start, end, head40, chars))) in cues.iter().zip(GOLDEN).enumerate() {
            let s = cue
                .get("startMs")
                .and_then(serde_json::Value::as_i64)
                .or_else(|| cue.get("start_ms").and_then(serde_json::Value::as_i64))
                .unwrap_or_else(|| panic!("{label} 第 {i} 段缺 startMs"));
            let e = cue
                .get("endMs")
                .and_then(serde_json::Value::as_i64)
                .or_else(|| cue.get("end_ms").and_then(serde_json::Value::as_i64))
                .unwrap_or_else(|| panic!("{label} 第 {i} 段缺 endMs"));
            let text = cue
                .get("text")
                .and_then(serde_json::Value::as_str)
                .unwrap_or_else(|| panic!("{label} 第 {i} 段缺 text"));
            assert_eq!(s, start, "{label} 第 {i} 段起始毫秒");
            assert_eq!(e, end, "{label} 第 {i} 段结束毫秒");
            assert!(
                text.starts_with(head40),
                "{label} 第 {i} 段原句开头不符：{}",
                text.chars().take(40).collect::<String>()
            );
            assert_eq!(text.chars().count(), chars, "{label} 第 {i} 段原句长度");
        }
    }

    /// WebView 内运行的初始化脚本：invoke 串/参数与 src/services/podcastSubtitles.ts
    /// 的 fetchPodcastSubtitles / podcastSubtitles 逐字一致。诊断回退：invoke 通道
    /// 失效时经本地代理 URL 导航回报短状态（代理日志捕获请求行）。boot 定义为全局
    /// 且幂等，供 webview.eval 重试唤起。
    fn init_script_js(port: u16) -> String {
        format!(
            r#"(function () {{
  function fallback(status) {{
    try {{
      location.href =
        "http://127.0.0.1:{port}/__ipc_fallback__/" +
        encodeURIComponent(String(status)).slice(0, 1600);
    }} catch (e) {{}}
  }}
  window.__podcastIpcFallback = fallback;
  if (!window.__podcastIpcBoot) {{
    window.__podcastIpcBoot = function () {{
      if (window.__PODCAST_IPC_RUNNING__) {{ return; }}
      if (!window.__TAURI_INTERNALS__ || !window.__TAURI_INTERNALS__.invoke) {{
        window.__PODCAST_IPC_WAIT__ = (window.__PODCAST_IPC_WAIT__ || 0) + 1;
        if (window.__PODCAST_IPC_WAIT__ > 300) {{
          fallback("NO_INTERNALS " + String(location.href));
        }} else {{
          setTimeout(window.__podcastIpcBoot, 50);
        }}
        return;
      }}
      window.__PODCAST_IPC_RUNNING__ = true;
      var invoke = window.__TAURI_INTERNALS__.invoke;
      var out = {{
        layer: "webview-js-invoke",
        href: String(location.href),
        documentTitle: String(document.title),
        readyState: String(document.readyState),
        globalTauri: typeof window.__TAURI__ !== "undefined",
        audioUrl: {audio:?},
      }};
      function report() {{
        var payload = JSON.stringify(out);
        var attempt = function (n) {{
          Promise.resolve()
            .then(function () {{ return invoke("podcast_it_report", {{ payload: payload }}); }})
            .catch(function (e) {{
              if (n < 3) {{ setTimeout(function () {{ attempt(n + 1); }}, 200); }}
              else {{ fallback("REPORT_FAILED " + String(out.error || e)); }}
            }});
        }};
        attempt(0);
      }}
      Promise.resolve()
        .then(function () {{ return invoke("podcast_subtitles_fetch", {{ audioUrl: out.audioUrl, jobId: "it-ipc-1" }}); }})
        .then(function (fetched) {{ out.fetched = fetched; return invoke("podcast_subtitles", {{ audioUrl: out.audioUrl }}); }})
        .then(function (view) {{ out.view = view; out.ok = true; }})
        .catch(function (e) {{ out.ok = false; out.error = String(e && e.message ? e.message : e); }})
        .then(function () {{ report(); }});
    }};
  }}
  window.__podcastIpcBoot();
}})();"#,
            port = port,
            audio = AUDIO_URL
        )
    }

    /// 用例体：返回证据 JSON；退出恢复由外层统一处理。
    fn run_case(scratch: &std::path::Path) -> serde_json::Value {
        let db_path = scratch.join("data").join("music.db");
        std::fs::create_dir_all(db_path.parent().expect("父目录存在")).expect("创建临时库目录");
        let db = Arc::new(Database::open(&db_path).expect("打开临时数据库"));

        let fixture = fixture_dir();
        let raw_feed = std::fs::read(fixture.join("feed.xml")).expect("读取样本 feed.xml");
        let raw_vtt =
            std::fs::read(fixture.join("transcript-1.vtt")).expect("读取样本 transcript-1.vtt");
        let feed_adapted = String::from_utf8(raw_feed.clone())
            .expect("feed.xml 应为 UTF-8")
            .replace(
                "https://cdn.truefans.fm/transcript",
                "http://cdn.truefans.fm/transcript",
            )
            .into_bytes();
        assert_ne!(feed_adapted.len(), raw_feed.len());
        let (port, stop, proxy_log) = spawn_proxy(feed_adapted, raw_vtt.clone());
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
        assert_eq!(applied.proxy_url, format!("http://127.0.0.1:{port}"));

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

        // 生产 invoke_handler 注册（两个生产命令 + 测试回报命令）；零插件。
        // 自注册 ipcverify:// 协议回放验证页：cargo test 构建属 dev 语境，
        // WebviewUrl::App 会解析到 devUrl（http://localhost:1420，无 dev server 可加载），
        // 自定义协议页（产品 qtres 同款模式）可在测试构建里真实加载并使用 IPC。
        let app = tauri::Builder::default()
            .any_thread()
            .invoke_handler(tauri::generate_handler![
                crate::podcast_subtitles::cmd_podcast_subtitles_fetch,
                crate::podcast_subtitles::cmd_podcast_subtitles,
                podcast_it_report,
            ])
            .register_uri_scheme_protocol("ipcverify", |_ctx, _request| {
                tauri::http::Response::builder()
                    .header("Content-Type", "text/html; charset=utf-8")
                    .body(std::borrow::Cow::Borrowed(PAGE_HTML.as_bytes()))
                    .unwrap()
            })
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

        // 隔离 WebView：唯一 label、独立 data_directory、隐藏；页面为自注册
        // ipcverify:// 协议回放的验证页（真实加载、真实 document）。
        let webview_data = scratch.join("webview-data");
        let webview = tauri::WebviewWindowBuilder::new(
            &app,
            "podcast-ipc-verify",
            tauri::WebviewUrl::External(
                tauri::Url::parse("ipcverify://localhost/index.html").expect("解析验证页 URL"),
            ),
        )
        .data_directory(webview_data.clone())
        .initialization_script(init_script_js(port))
        .visible(false)
        .build()
        .expect("创建隔离 IPC 验证 WebView 窗口");

        // 事件循环：run_return（非 deprecated run_iteration）泵到回报命令 exit(0)。
        // 看门狗线程：20s 无回报 → webview.eval 重新唤起 boot（覆盖 init 脚本未注入
        // 的极端情形）；120s 仍无回报 → exit(1) 解除阻塞，主线程按空回报 panic 诊断。
        {
            let handle = webview.clone();
            std::thread::Builder::new()
                .name("ipc-watchdog".into())
                .spawn(move || {
                    std::thread::sleep(Duration::from_secs(20));
                    let _ = handle.eval("window.__podcastIpcBoot && window.__podcastIpcBoot();");
                    std::thread::sleep(Duration::from_secs(100));
                    handle.app_handle().exit(1);
                })
                .expect("启动看门狗线程");
        }
        app.run_return(|_, _| {});
        // 让 WebView2 子进程在测试二进制退出前释放数据目录句柄，
        // 避免运行器事后清理隔离 TEMP 时的 ENOTEMPTY 竞态。
        let _ = webview.destroy();
        std::thread::sleep(Duration::from_millis(800));
        let report = report_cell().lock().unwrap().take().unwrap_or_else(|| {
            panic!(
                "WebView 未回报 IPC 结果（代理日志：{:?}，webview URL：{}）",
                *proxy_log.lock().unwrap(),
                webview.url().map(|u| u.to_string()).unwrap_or_default()
            )
        });

        let js: serde_json::Value = serde_json::from_str(&report).expect("回报应为 JSON");
        assert_eq!(
            js["ok"],
            serde_json::json!(true),
            "WebView 内 invoke 失败：{}",
            report
        );
        assert_eq!(js["layer"], serde_json::json!("webview-js-invoke"));
        let fetched = js["fetched"]
            .as_object()
            .expect("fetch 返回应为对象（非 null）");
        let f_cues = fetched["cues"].as_array().expect("fetch cues 应为数组");
        assert_eq!(fetched["revision"], serde_json::json!(1));
        assert_eq!(fetched["source"], serde_json::json!("publisher"));
        assert_eq!(fetched["durationMs"], serde_json::json!(496490));
        assert_golden_json(f_cues, "JS fetch 返回");
        let v_doc = js["view"]["document"]
            .as_object()
            .expect("view 应含 document");
        assert_eq!(v_doc["revision"], serde_json::json!(1));
        let v_cues = v_doc["cues"].as_array().expect("view cues 应为数组");
        assert_golden_json(v_cues, "JS view 返回");
        assert_eq!(
            js["view"]["hasPublisherTranscript"],
            serde_json::json!(true)
        );

        // SQLite 回读：WebView 触发的 fetch 应已按集键落库。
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

        // 重开读回。
        drop(db);
        let db2 = Database::open(&db_path).expect("重开临时数据库");
        let reloaded = load(&db2, "it-ep").expect("重开后 load");
        assert_eq!(reloaded.source, "publisher");
        assert_eq!(reloaded.revision, 1);
        let re_cues: Vec<serde_json::Value> = reloaded
            .cues
            .iter()
            .map(
                |c| serde_json::json!({ "startMs": c.start_ms, "endMs": c.end_ms, "text": c.text }),
            )
            .collect();
        assert_golden_json(&re_cues, "重开 load");

        stop.store(false, Ordering::SeqCst);
        let _ = std::net::TcpStream::connect(("127.0.0.1", port));
        let url = webview.url().map(|u| u.to_string()).unwrap_or_default();

        serde_json::json!({
            "test": "podcast_subtitles 前端 IPC 集成（WebView JS invoke → 生产命令 → SQLite → 回包）",
            "executionLayer": "真实 Wry/WebView2 窗口内 window.__TAURI_INTERNALS__.invoke（与生产 src/services/podcastSubtitles.ts 同名同参）→ 生产 #[tauri::command] 注册；非组件点击",
            "window": {
                "label": "podcast-ipc-verify",
                "dataDirectory": webview_data.display().to_string(),
                "loadedUrl": url,
                "visible": false,
                "pluginsInitialized": "无（无单实例/深度链接/协议注册）",
                "appIdentifier": "com.qt.quietmusic（generate_context 产品配置，未修改标识）",
            },
            "jsContext": {
                "href": js["href"], "documentTitle": js["documentTitle"],
                "readyState": js["readyState"], "globalTauri": js["globalTauri"],
            },
            "fixture": {
                "dir": fixture.display().to_string(),
                "feedBytes": raw_feed.len(), "vttBytes": raw_vtt.len(),
                "adaptation": "仅内存 https→http 文稿链接适配（本地代理无法 MITM TLS）",
            },
            "db": db_path.display().to_string(),
            "feedUrl": FEED_URL, "audioUrl": AUDIO_URL, "proxyPort": port,
            "proxyLog": *proxy_log.lock().unwrap(),
            "fetched": fetched, "view": js["view"],
            "dbRow": { "episodeId": "it-ep", "revision": rev, "documentJsonLen": json.len() },
            "reopened": {
                "revision": reloaded.revision, "source": reloaded.source,
                "durationMs": reloaded.duration_ms, "cues": re_cues,
            },
        })
    }

    #[test]
    #[ignore = "显式专项（Windows-only WebView）：需 PODCAST_IT_FIXTURE_DIR（feed.xml+transcript-1.vtt）；可选 PODCAST_IT_EVIDENCE_DIR 保存证据；cargo test -- --ignored --test-threads=1 运行"]
    fn webview_js_invoke_fetches_five_cues_and_persists() {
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
                        // 证据库导出：源库为 WAL 模式，直接 fs::copy 主文件会丢
                        // WAL 内容（只读 immutable 查询副本会报 no such table）；
                        // 改用 VACUUM INTO 从源连接导出自包含独立 SQLite（要求
                        // 目标文件不存在；PODCAST_IT_EVIDENCE_DIR 每轮指向全新目录）。
                        let export_db = Database::open(&scratch.join("data").join("music.db"))
                            .expect("打开源临时库导出独立副本");
                        export_db
                            .with(|c| {
                                c.execute(
                                    &format!(
                                        "VACUUM INTO '{}'",
                                        dir.join("music.db")
                                            .display()
                                            .to_string()
                                            .replace('\'', "''")
                                    ),
                                    [],
                                )
                            })
                            .expect("VACUUM INTO 导出独立证据库");
                        println!(
                            "[it] 证据已写 {} + music.db（VACUUM INTO 自包含副本）",
                            dir.join("evidence.json").display()
                        );
                    }
                    None => println!("[it] PODCAST_IT_EVIDENCE_DIR 未设置，不保存证据文件"),
                }
            }
            Err(payload) => std::panic::resume_unwind(payload),
        }
    }
}
