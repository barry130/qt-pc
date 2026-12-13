//! `db::store` 的单元测试。
//!
//! 由原 `db/store.rs` 末尾的 `#[cfg(test)] mod tests` 机械搬迁而来（P2-7）：
//! 去掉外层 mod 包裹、整体左移 4 空格，测试逻辑与断言一行未改；
//! `use super::*` 通过 store/mod.rs 的再导出拿到各域函数。
use rusqlite::Connection;

use crate::db::migrations;
use crate::provider::types::{SourceId, Track};

use super::*;
fn test_conn() -> Connection {
    let conn = Connection::open_in_memory().expect("open in-memory db");
    migrations::run(&conn).expect("migrations");
    conn
}

/// 供各域自己的 `#[cfg(test)]` 复用（当前 `tests.rs` 是被多个域共享的孩子列表）：
/// 不想把 `test_conn` 复制到每个域文件里。
pub(crate) fn new_conn() -> Connection {
    test_conn()
}

/// 构造一首指定歌名/歌手的曲目（ Preset 平台 wyy，其余字段与上方的 `track()` 一致）。
pub(crate) fn sample_track_with(title: &str, singer: &str) -> Track {
    Track {
        id: format!("sample-{title}"),
        platform: SourceId::new("wyy"),
        title: title.to_string(),
        singer: singer.to_string(),
        album: "测试专辑".to_string(),
        pic_url: String::new(),
        duration: 210.0,
        recording: Default::default(), music_id: None,
        start_ms: None,
        end_ms: None,
    }
}

fn track(id: &str, title: &str) -> Track {
    Track {
        id: id.to_string(),
        platform: SourceId::new("wyy"),
        title: title.to_string(),
        singer: "测试歌手".to_string(),
        album: "测试专辑".to_string(),
        pic_url: String::new(),
        duration: 210.0,
        recording: Default::default(), music_id: None,
        start_ms: None,
        end_ms: None,
    }
}

#[test]
fn recording_evidence_survives_persistence_and_legacy_sync() {
    let conn = test_conn();
    let mut t = track("recording", "Song");
    t.recording.version = Some("Live".into());
    t.recording.isrc = Some("TEST0001".into());
    t.recording.duration_reliable = Some(false);
    let pid = create_playlist(&conn, "Recordings").unwrap();
    add_tracks_to_playlist(&conn, &pid, std::slice::from_ref(&t)).unwrap();
    record_play_history(&conn, &t).unwrap();
    save_queue(&conn, std::slice::from_ref(&t)).unwrap();
    create_download_task(&conn, &t, "320", None, None).unwrap();
    let mut legacy = t.clone();
    legacy.recording = Default::default();
    upsert_tracks(&conn, &[&legacy]).unwrap();
    let results = [get_playlist_tracks(&conn, &pid).unwrap()[0].clone(),
        list_play_history(&conn, 10).unwrap()[0].track.clone(),
        load_session(&conn).unwrap().unwrap().tracks[0].clone(),
        list_download_tasks(&conn).unwrap()[0].track.clone()];
    for saved in results {
        let value = serde_json::to_value(&saved).unwrap();
        assert_eq!(value["version"], "Live");
        assert_eq!(value["isrc"], "TEST0001");
        assert_eq!(value["durationReliable"], false);
    }
}

/// CUE 子轨从扫描行进入各域后，不能退化成整张专辑。
#[test]
fn cue_intervals_survive_playlist_like_history_session_and_download() {
    let conn = test_conn();
    let mut t = track("C:\\album.flac#cue:2", "第二乐章");
    t.platform = SourceId::local();
    t.start_ms = Some(61_000);
    t.end_ms = Some(121_500);
    t.duration = 60.5;
    conn.execute(
        "INSERT INTO tracks (id, platform, title, singer, album, duration_ms, start_ms, end_ms, missing, created_at, updated_at)
         VALUES (?1, 'local', ?2, ?3, ?4, 60500, 61000, 121500, 0, 1, 1)",
        rusqlite::params![db_track_id(&t), t.title, t.singer, t.album],
    ).unwrap();
    let pid = create_playlist(&conn, "分轨测试").unwrap();
    add_tracks_to_playlist(&conn, &pid, std::slice::from_ref(&t)).unwrap();
    add_liked_song(&conn, &t, &pid).unwrap();
    record_play_history(&conn, &t).unwrap();
    save_queue(&conn, std::slice::from_ref(&t)).unwrap();
    create_download_task(&conn, &t, "flac", None, None).unwrap();
    let assert_interval = |got: &Track| {
        assert_eq!(got.id, t.id);
        assert_eq!(got.start_ms, Some(61_000));
        assert_eq!(got.end_ms, Some(121_500));
        assert_eq!(got.duration, 60.5);
    };
    assert_interval(&get_playlist_tracks(&conn, &pid).unwrap()[0]);
    assert_interval(&list_liked_songs(&conn, Some(&pid)).unwrap()[0]);
    assert_interval(&list_play_history(&conn, 10).unwrap()[0].track);
    assert_interval(&load_session(&conn).unwrap().unwrap().tracks[0]);
    assert_interval(&list_download_tasks(&conn).unwrap()[0].track);
}

/// 离线队列：入队去重（同目标键新操作覆盖旧操作）、ack、退避、计数。
/// LIKE_SYNC_DESIGN.md §3 的 PC 版语义。
#[test]
fn pending_like_ops_queue_roundtrip() {
    let conn = test_conn();
    enqueue_pending_like_op(&conn, "song", "add", "song:wyy:1001", r#"{"sid":"1001"}"#)
        .expect("enqueue add");
    // 同键第二条（remove）覆盖第一条：重放后只有 remove 生效
    enqueue_pending_like_op(
        &conn,
        "song",
        "remove",
        "song:wyy:1001",
        r#"{"sid":"1001","action":"remove"}"#,
    )
    .expect("enqueue remove");
    enqueue_pending_like_op(
        &conn,
        "playlist",
        "add",
        "playlist:local:p1",
        r#"{"pid":"p1"}"#,
    )
    .expect("enqueue playlist");

    let ops = list_pending_like_ops(&conn).expect("list");
    assert_eq!(ops.len(), 2, "同键去重后应只剩 2 条");
    assert_eq!(count_pending_like_ops(&conn).expect("count"), 2);
    // 同键留下的那条必须是后入队的 remove（新操作覆盖旧操作）
    let song_op = ops.iter().find(|o| o.kind == "song").expect("song op");
    assert_eq!(song_op.action, "remove");

    // ack 歌单条目：队列和去重键一起清掉
    let pl_op = ops
        .iter()
        .find(|o| o.kind == "playlist")
        .expect("playlist op");
    ack_pending_like_op(&conn, &pl_op.id).expect("ack");
    assert_eq!(count_pending_like_ops(&conn).expect("count"), 1);

    // 再入同键操作不会复活已 ack 的条目，而是新起一条
    enqueue_pending_like_op(
        &conn,
        "playlist",
        "add",
        "playlist:local:p1",
        r#"{"pid":"p1"}"#,
    )
    .expect("re-enqueue");
    assert_eq!(count_pending_like_ops(&conn).expect("count"), 2);
    // 歌单键现在只有新条目，旧的不会出现两条
    let pl_ops: Vec<_> = list_pending_like_ops(&conn)
        .expect("list")
        .into_iter()
        .filter(|o| o.kind == "playlist")
        .collect();
    assert_eq!(pl_ops.len(), 1);

    // 退避：retry_count 递增，next_retry_at 写入下次时间
    defer_pending_like_op(&conn, &pl_ops[0].id, pl_ops[0].retry_count).expect("defer");
    let deferred = list_pending_like_ops(&conn).expect("list");
    let d = deferred
        .iter()
        .find(|o| o.id == pl_ops[0].id)
        .expect("deferred");
    assert_eq!(d.retry_count, pl_ops[0].retry_count + 1);
    assert!(d.next_retry_at.is_some());
}

/// 账号切换清库：收藏歌曲/歌单卡片/自建歌单/多归属/离线队列全清 + 游标复位。
/// 登出重置：只清队列和游标，收藏数据保留（LIKE_SYNC_DESIGN §6）。
#[test]
fn like_clear_local_vs_reset_sync() {
    let conn = test_conn();
    let t = track("1001", "晴天");
    let pid = create_playlist(&conn, "换号测试").expect("create");
    add_liked_song(&conn, &t, &pid).expect("add");
    add_liked_playlist(&conn, "wyy", "pl1", "云卡", None, "").expect("pl");
    enqueue_pending_like_op(&conn, "song", "add", "song:wyy:1001", "{}").expect("enqueue");
    set_setting(&conn, "like.sync.seq", "42").expect("set seq");
    set_setting(&conn, "like.imported", "1").expect("set imported");

    // 登出：数据保留，队列/游标清掉
    reset_like_sync_state(&conn).expect("reset");
    assert!(is_liked_song(&conn, &t).expect("song kept"));
    assert_eq!(list_liked_playlists(&conn).expect("pl kept").len(), 1);
    assert_eq!(count_pending_like_ops(&conn).expect("count"), 0);
    assert_eq!(
        get_setting(&conn, "like.sync.seq").expect("seq").unwrap(),
        ""
    );

    // 换号：全清
    let n = clear_like_local(&conn).expect("clear");
    assert!(n > 0, "应清掉至少一行");
    assert!(!is_liked_song(&conn, &t).expect("song gone"));
    assert!(list_liked_playlists(&conn).expect("pl gone").is_empty());
    let pls = list_my_playlists(&conn).expect("my pls");
    assert!(pls.is_empty(), "自建歌单也应清掉");
    assert_eq!(
        get_setting(&conn, "like.imported")
            .expect("imported")
            .unwrap(),
        ""
    );
    assert_eq!(count_pending_like_ops(&conn).expect("count"), 0);
}

/// 收藏：写入 / 幂等 / 查询 / 取消（DESIGN §5.3）
#[test]
fn favorite_roundtrip_is_idempotent() {
    let conn = test_conn();
    let t = track("1001", "晴天");
    assert!(!is_liked_song(&conn, &t).expect("is_liked"));

    let pid = create_playlist(&conn, "收藏测试").expect("create");
    add_liked_song(&conn, &t, &pid).expect("add");
    assert!(is_liked_song(&conn, &t).expect("is_liked after add"));

    // 重复收藏不产生重复行
    add_liked_song(&conn, &t, &pid).expect("add again");
    let list = list_liked_songs(&conn, Some(&pid)).expect("list");
    assert_eq!(list.len(), 1);
    assert_eq!(list[0].title, "晴天");
    // 收藏会把曲目一并入库，因此时长应回得来
    assert!((list[0].duration - 210.0).abs() < 0.5);

    remove_liked_song(&conn, &t, None).expect("remove");
    assert!(!is_liked_song(&conn, &t).expect("is_liked after remove"));
    assert!(list_liked_songs(&conn, Some(&pid))
        .expect("list after remove")
        .is_empty());
}

/// 删除歌单必须把同 pid 的云端卡片一并清掉：
/// 登录建单会收到服务器 add 回声（liked_playlists 同 pid 行）。
/// 不清的话歌单里 0 首幽灵卡片残留在「我的歌单」的合并视图里
#[test]
fn delete_playlist_removes_ghost_cloud_card() {
    let conn = test_conn();
    let pid = create_playlist(&conn, "被删的歌单").expect("create");
    // 模拟服务器回声：同步回来一张同 pid 的 local 卡片
    add_liked_playlist(&conn, "local", &pid, "被删的歌单", None, "").expect("echo card");

    delete_playlist(&conn, &pid).expect("delete");

    let mine = list_my_playlists(&conn).expect("list");
    assert!(
        mine.iter().all(|p| p.pid != pid),
        "删除后同 pid 的幽灵卡片不能留在列表里"
    );
}

/// 多归属歌在主归属歌单删除后必须活着，且主归属重绑定
/// 云端按 (sid,pid) 行建模，主归属挂在被删歌单上时整首下线会误删
#[test]
fn delete_playlist_rebinds_main_pid_of_survivors() {
    let conn = test_conn();
    let t = track("3101", "多归属歌");
    let dying = create_playlist(&conn, "要删的歌单").expect("create");
    let alive = create_playlist(&conn, "幸存歌单").expect("create");
    add_liked_song(&conn, &t, &dying).expect("add dying");
    add_liked_song(&conn, &t, &alive).expect("add alive");

    delete_playlist(&conn, &dying).expect("delete");

    assert!(is_liked_song(&conn, &t).expect("歌必须活着"));
    assert_eq!(
        list_liked_songs(&conn, Some(&alive))
            .expect("幸存歌单")
            .len(),
        1
    );
    // 主归属重绑到幸存歌单
    assert_eq!(list_track_playlists(&conn, &t).expect("归属"), vec![alive]);
}

/// 云端确认点（v8 cloud_seq，机制 B 的界尺）。
/// NULL 表示从未上送过；mark 单调推进不回退
#[test]
fn playlist_cloud_seq_marks_monotonically() {
    let conn = test_conn();
    let pid = create_playlist(&conn, "确认点歌单").expect("create");
    let rows = list_playlist_sync_rows(&conn).expect("rows");
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].0, pid);
    assert!(rows[0].1.is_none(), "新歌单从未上送，确认点为 NULL");

    mark_playlist_cloud_seq(&conn, &pid, 42).expect("mark");
    mark_playlist_cloud_seq(&conn, &pid, 7).expect("mark lower");
    let rows = list_playlist_sync_rows(&conn).expect("rows");
    assert_eq!(rows[0].1, Some(42), "确认点只涨不跌");

    // 不存在的 pid 静默无操作
    mark_playlist_cloud_seq(&conn, "no-such-pid", 99).expect("mark unknown");
}

/// 跟随云端删除：与手动删除同构（自建行、归属、卡片全清）
#[test]
fn follow_cloud_delete_cleans_everything() {
    let conn = test_conn();
    let t = track("3201", "随歌单走的歌");
    let pid = create_playlist(&conn, "他端删的").expect("create");
    add_liked_song(&conn, &t, &pid).expect("add");
    add_liked_playlist(&conn, "local", &pid, "他端删的", None, "").expect("echo card");

    delete_playlist_follow_cloud(&conn, &pid).expect("follow delete");

    assert!(!is_liked_song(&conn, &t).expect("失去唯一归属，歌下线"));
    let mine = list_my_playlists(&conn).expect("list");
    assert!(mine.iter().all(|p| p.pid != pid), "歌单行和卡片都得清");
}

/// 一首歌可以同时挂在多个歌单（多归属），从其中一个移除不影响其他
#[test]
fn favorite_binds_to_playlist_by_pid() {
    let conn = test_conn();
    let a = track("3001", "稻香");
    let b = track("3002", "七里香");
    let pid = create_playlist(&conn, "开车听").expect("create");
    let other = create_playlist(&conn, "另一个").expect("create 2");

    // 同一首歌收藏进两个歌单（多归属）
    add_liked_song(&conn, &a, &pid).expect("add to pid");
    add_liked_song(&conn, &a, &other).expect("add to other");
    assert_eq!(
        list_liked_songs(&conn, Some(&pid)).expect("开车听").len(),
        1
    );
    assert_eq!(
        list_liked_songs(&conn, Some(&other)).expect("另一个").len(),
        1
    );
    // 归属清单两边都有
    assert_eq!(list_track_playlists(&conn, &a).expect("归属").len(), 2);

    // 从「开车听」摘掉后，「另一个」里的还在
    remove_liked_song(&conn, &a, Some(&pid)).expect("detach");
    assert!(list_liked_songs(&conn, Some(&pid))
        .expect("开车听")
        .is_empty());
    assert_eq!(
        list_liked_songs(&conn, Some(&other)).expect("另一个").len(),
        1
    );

    // 最后一个归属也摘掉 → 整首下线
    remove_liked_song(&conn, &a, Some(&other)).expect("detach last");
    assert!(!is_liked_song(&conn, &a).expect("整首下线"));

    // 歌单详情只看对应的 pid
    add_liked_song(&conn, &b, &other).expect("add b");
    assert!(get_playlist_tracks(&conn, &pid).expect("tracks").is_empty());
    assert_eq!(get_playlist_tracks(&conn, &other).expect("tracks").len(), 1);
    // 删歌单：b 因失去全部归属而下线
    delete_playlist(&conn, &other).expect("delete");
    assert!(get_playlist_tracks(&conn, &other)
        .expect("tracks")
        .is_empty());
    assert!(!is_liked_song(&conn, &b).expect("b 整首下线"));
}

/// 无默认歌单：歌单列表 = 本地自建 + 云端卡片，按 pid 去重
#[test]
fn playlist_list_merges_local_and_cloud_cards() {
    let conn = test_conn();
    // 本地自建一张
    let pid = create_playlist(&conn, "测试歌单").expect("create");
    // 云端同步回两张卡片（含一张 local「我喜欢的歌曲」）
    add_liked_playlist(&conn, "local", "local", "我喜欢的歌曲", None, "").expect("cloud card 1");
    add_liked_playlist(&conn, "qq", "5033052", "拯救歌荒", None, "").expect("cloud card 2");

    let all = list_my_playlists(&conn).expect("list");
    // 本地 1 张 + 云端 2 张，pid 各不相同
    assert_eq!(all.len(), 3);
    let mine = all.iter().find(|p| p.pid == pid).expect("自建歌单");
    assert!(mine.is_local);
    assert_eq!(mine.name, "测试歌单");
    let liked = all
        .iter()
        .find(|p| p.pid == "local")
        .expect("云端local卡片");
    assert!(!liked.is_local);
    assert_eq!(liked.name, "我喜欢的歌曲");
    assert_eq!(liked.track_count, 0);

    // 收藏进云端 local 卡片后，其曲目数实时更新
    add_liked_song(&conn, &track("7001", "晴天"), "local").expect("add to local");
    let all = list_my_playlists(&conn).expect("list");
    let liked = all
        .iter()
        .find(|p| p.pid == "local")
        .expect("云端local卡片");
    assert_eq!(liked.track_count, 1);
}

/// 历史：同曲目去重、按播放时间倒序、清空
#[test]
fn history_dedups_by_track_and_orders_desc() {
    let conn = test_conn();
    let a = track("2001", "A");
    let b = track("2002", "B");

    record_play_history(&conn, &a).expect("record a");
    record_play_history(&conn, &b).expect("record b");
    // 同一首再播一次：只保留最近一条
    record_play_history(&conn, &a).expect("record a again");

    let items = list_play_history(&conn, 0).expect("list");
    assert_eq!(items.len(), 2, "同一首歌应去重");
    assert_eq!(items[0].track.title, "A", "最近播放的排在最前");
    assert_eq!(items[1].track.title, "B");
    assert!(items[0].played_at >= items[1].played_at);

    clear_play_history(&conn).expect("clear");
    assert!(list_play_history(&conn, 0)
        .expect("list after clear")
        .is_empty());
}

/// 历史：limit 生效、默认 100 条；本地曲目未入库时静默跳过
#[test]
fn history_limit_and_untracked_local_track() {
    let conn = test_conn();
    for i in 0..5 {
        record_play_history(&conn, &track(&format!("300{i}"), &format!("T{i}"))).expect("record");
    }
    assert_eq!(list_play_history(&conn, 2).expect("limit 2").len(), 2);
    assert_eq!(list_play_history(&conn, 0).expect("default limit").len(), 5);
    let older = play_history_page(&conn, 3, 2).unwrap();
    assert_eq!(older.len(), 3);
    assert_eq!(older[0].track.id, "3002");
    assert!(play_history_page(&conn, 3, 5).unwrap().is_empty());

    // 本地曲目若未被扫描入库（tracks 无行、外键指向不存在），记历史应静默跳过
    let local = Track {
        id: "D:\\no-such-file.mp3".to_string(),
        platform: SourceId::local(),
        ..track("local-1", "本地")
    };
    record_play_history(&conn, &local).expect("本地未入库时不应报错");
    let items = list_play_history(&conn, 0).expect("list");
    assert!(items.iter().all(|it| !it.track.platform.is_local()));
}

/// 我的歌单：创建 / 加歌去重 / 顺序 / 移除 / 重命名 / 删除（DESIGN §5.3）
#[test]
fn my_playlist_crud_and_ordering() {
    let conn = test_conn();
    let id = create_playlist(&conn, "开车听").expect("create");

    let a = track("4001", "A");
    let b = track("4002", "B");
    let added = add_tracks_to_playlist(&conn, &id, &[a.clone(), b.clone()]).expect("add");
    assert_eq!(added, 2, "首次导入按全量计");
    // 重复添加不产生重复行、不改变原有顺序，也不计入新增
    let added_again =
        add_tracks_to_playlist(&conn, &id, std::slice::from_ref(&a)).expect("add again");
    assert_eq!(added_again, 0, "重复添加不应产生新增");

    let tracks = get_playlist_tracks(&conn, &id).expect("tracks");
    assert_eq!(tracks.len(), 2);
    let names: Vec<String> = tracks.iter().map(|t| t.title.clone()).collect();
    assert_eq!(
        names,
        vec!["A".to_string(), "B".to_string()],
        "应保持加入顺序"
    );

    let lists = list_playlists(&conn).expect("list");
    let mine = lists.iter().find(|p| p.pid == id).expect("找到刚建的歌单");
    assert_eq!(mine.name, "开车听");
    assert_eq!(mine.platform, LOCAL_PLATFORM);
    assert_eq!(mine.track_count, 2);
    assert!(mine.is_local);

    remove_track_from_playlist(&conn, &id, &a).expect("remove");
    assert_eq!(get_playlist_tracks(&conn, &id).expect("tracks").len(), 1);

    rename_playlist(&conn, &id, "改个名字").expect("rename");
    let lists = list_playlists(&conn).expect("list");
    assert_eq!(
        lists.iter().find(|p| p.pid == id).expect("找到歌单").name,
        "改个名字"
    );

    delete_playlist(&conn, &id).expect("delete");
    assert!(list_playlists(&conn)
        .expect("list")
        .iter()
        .all(|p| p.pid != id));
    assert!(get_playlist_tracks(&conn, &id).expect("tracks").is_empty());
}

/// 认领远程同步来的本地歌单卡片（adopt_card_playlist，2026-11-02）：
/// 补本地行、名字/确认点继承卡片、幂等；在线歌单与不存在的 pid 不认领。
#[test]
fn adopt_card_playlist_creates_local_row_from_synced_card() {
    let conn = test_conn();

    // 他端建的歌单：本机只有云端卡片（liked_playlists），没有本地行
    add_liked_playlist(&conn, "local", "pid-remote-1", "手机上的歌单", Some("https://cdn/x.png"), "")
        .expect("add card");
    assert_eq!(adopt_card_playlist(&conn, "pid-remote-1").expect("adopt"), 1);

    // 幂等：再认领仍是 1，且不重复建行
    assert_eq!(adopt_card_playlist(&conn, "pid-remote-1").expect("adopt"), 1);
    let n: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM playlists WHERE pid = 'pid-remote-1'",
            [],
            |r| r.get(0),
        )
        .expect("count");
    assert_eq!(n, 1);

    // 名字继承卡片；改名从此有地方落（rename 返回受影响行数）
    let name: String = conn
        .query_row(
            "SELECT name FROM playlists WHERE pid = 'pid-remote-1'",
            [],
            |r| r.get(0),
        )
        .expect("name");
    assert_eq!(name, "手机上的歌单");
    assert_eq!(
        rename_playlist(&conn, "pid-remote-1", "PC 改的名").expect("rename"),
        1
    );
    let renamed: String = conn
        .query_row(
            "SELECT name FROM playlists WHERE pid = 'pid-remote-1'",
            [],
            |r| r.get(0),
        )
        .expect("name");
    assert_eq!(renamed, "PC 改的名");

    // 在线音源卡片 / 完全不存在的 pid：不认领（返回 0）
    add_liked_playlist(&conn, "wyy", "pid-online-1", "在线歌单", None, "").expect("add card");
    assert_eq!(adopt_card_playlist(&conn, "pid-online-1").expect("adopt"), 0);
    assert_eq!(adopt_card_playlist(&conn, "pid-none").expect("adopt"), 0);
    let n: i64 = conn
        .query_row("SELECT COUNT(*) FROM playlists", [], |r| r.get(0))
        .expect("count");
    assert_eq!(n, 1);
}

/// 合并视图封面回退链（2026-11-02）：本地行没自设封面时显示同 pid 云端
/// 卡片的封面（远程同步来的本地歌单，封面在云端）；自设封面覆盖，清掉再回退。
#[test]
fn list_my_playlists_cover_falls_back_to_card_pic() {
    let conn = test_conn();

    add_liked_playlist(&conn, "local", "pid-card-cov", "云名", Some("https://cdn/card.png"), "")
        .expect("add card");
    adopt_card_playlist(&conn, "pid-card-cov").expect("adopt");

    let find = |conn: &Connection| {
        list_my_playlists(conn)
            .expect("list")
            .into_iter()
            .find(|p| p.pid == "pid-card-cov")
            .expect("merged row")
    };

    // 本地行赢合并视图（is_local），封面回退到云端卡片的 pic_url
    let p = find(&conn);
    assert!(p.is_local);
    assert_eq!(p.pic_url, "https://cdn/card.png");

    // 自设封面后本地封面赢
    set_playlist_cover_path(&conn, "pid-card-cov", "D:/covers/x.png").expect("set cover");
    assert_eq!(find(&conn).pic_url, "D:/covers/x.png");

    // 清掉自设封面 → 又回退到卡片封面
    assert_eq!(
        clear_playlist_cover_path(&conn, "pid-card-cov").expect("clear"),
        1
    );
    assert_eq!(find(&conn).pic_url, "https://cdn/card.png");
}

/// 清封面登记（clear_playlist_cover_path，2026-11-02）：只动设过封面的行，
/// 清完再清是 0；没设过封面的新建歌单也是 0。
#[test]
fn clear_playlist_cover_path_only_touches_covered_rows() {
    let conn = test_conn();
    let pid = create_playlist(&conn, "封面测试").expect("create");

    assert_eq!(
        clear_playlist_cover_path(&conn, &pid).expect("clear"),
        0,
        "没设过封面：0 行受影响"
    );
    set_playlist_cover_path(&conn, &pid, "D:/a.png").expect("set");
    assert_eq!(clear_playlist_cover_path(&conn, &pid).expect("clear"), 1);
    assert_eq!(playlist_cover_path(&conn, &pid).expect("read"), None);
    assert_eq!(
        clear_playlist_cover_path(&conn, &pid).expect("clear"),
        0,
        "清完再清：0 行受影响"
    );
    assert_eq!(playlist_cover_path(&conn, "pid-none").expect("read"), None);
}

/// like_apply 的改名跟随依赖这条语义：对没有本地行的 pid（纯云端卡片）
/// rename_playlist 是无害 no-op —— 不报错也不造行。
#[test]
fn rename_playlist_is_noop_without_local_row() {
    let conn = test_conn();
    add_liked_playlist(&conn, "local", "pid-only-card", "纯卡片", None, "").expect("add card");
    assert_eq!(
        rename_playlist(&conn, "pid-only-card", "新名").expect("rename"),
        0
    );
    let n: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM playlists WHERE pid = 'pid-only-card'",
            [],
            |r| r.get(0),
        )
        .expect("count");
    assert_eq!(n, 0, "no-op 改名不该把卡片认领成本地行");
}

/// 下载任务生命周期：创建 → 进度 → 完成 / 失败 → 删除（DESIGN §5.3）
#[test]
fn download_task_lifecycle() {
    let conn = test_conn();
    let t = track("5001", "下载用歌");

    // 请求 flac24bit、实测只给 320k —— 库里两档都存，UI 显示实测那档
    let id = create_download_task(
        &conn,
        &t,
        "flac24bit",
        Some("D:\\dl\\a.mp3.part"),
        Some("320"),
    )
    .expect("create task");
    let tasks = list_download_tasks(&conn).expect("list");
    assert_eq!(tasks.len(), 1);
    assert_eq!(tasks[0].status, "pending");
    assert_eq!(tasks[0].track.title, "下载用歌");
    assert_eq!(tasks[0].quality, "flac24bit");
    assert_eq!(tasks[0].actual_quality.as_deref(), Some("320"));
    assert_eq!(tasks[0].part_path.as_deref(), Some("D:\\dl\\a.mp3.part"));

    // 实测档位可后补（续传重新取址时会覆盖写）
    set_download_actual_quality(&conn, &id, Some("flac")).expect("set actual");
    let tasks = list_download_tasks(&conn).expect("list");
    assert_eq!(tasks[0].actual_quality.as_deref(), Some("flac"));

    update_download_progress(&conn, &id, 0.5).expect("progress");
    let tasks = list_download_tasks(&conn).expect("list");
    assert_eq!(tasks[0].status, "downloading");
    assert!((tasks[0].progress - 0.5).abs() < 1e-6);

    finish_download_task(&conn, &id, "D:\\dl\\a.mp3", 12345).expect("finish");
    let tasks = list_download_tasks(&conn).expect("list");
    assert_eq!(tasks[0].status, "done");
    assert_eq!(tasks[0].file_path.as_deref(), Some("D:\\dl\\a.mp3"));
    assert_eq!(tasks[0].file_size, Some(12345));
    // 完成即清掉临时路径，避免看起来还有半截文件
    assert!(tasks[0].part_path.is_none());
    // 收尾的 UPDATE 不能顺手把实测档位擦掉 —— 列表里绝大多数行都是 done，
    // 它们正是要显示实测档位的那批（用户截图里那条就是 done）。
    assert_eq!(tasks[0].actual_quality.as_deref(), Some("flac"));
    assert_eq!(tasks[0].quality, "flac24bit");

    // 失败态单独一条：part_path 传 None —— 「只入队」后新建任务还没轮到
    // 取址，没有 .part 可言（NULL = 还没取址，与空串分开，口径同 actual_quality）
    let id2 = create_download_task(&conn, &track("5002", "另一首"), "128", None, None)
        .expect("create 2");
    fail_download_task(&conn, &id2, "网络错误").expect("fail");
    let tasks = list_download_tasks(&conn).expect("list");
    let failed = tasks.iter().find(|x| x.id == id2).expect("找到失败任务");
    assert_eq!(failed.status, "failed");
    assert_eq!(failed.error.as_deref(), Some("网络错误"));
    assert!(failed.actual_quality.is_none());
    assert!(failed.part_path.is_none());
    // 写回 NULL 而不是空串：数据层要把「没测过」和「测出来是空」分开
    set_download_actual_quality(&conn, &id2, Some("320")).expect("set actual 2");
    assert_eq!(
        list_download_tasks(&conn)
            .expect("list")
            .iter()
            .find(|x| x.id == id2)
            .expect("找到")
            .actual_quality
            .as_deref(),
        Some("320")
    );
    set_download_actual_quality(&conn, &id2, None).expect("clear actual 2");
    assert!(list_download_tasks(&conn)
        .expect("list")
        .iter()
        .find(|x| x.id == id2)
        .expect("找到")
        .actual_quality
        .is_none());

    // 删除任务会返回它曾下载的文件路径（是否删文件由调用方决定）
    assert_eq!(
        delete_download_task(&conn, &id).expect("delete").as_deref(),
        Some("D:\\dl\\a.mp3")
    );
    assert_eq!(list_download_tasks(&conn).expect("list").len(), 1);
}

/// 批量删除：单事务删多条并回传各自文件路径，未选中的保留
#[test]
fn delete_download_tasks_batch_returns_paths_of_selected_only() {
    let conn = test_conn();
    let a =
        create_download_task(&conn, &track("7001", "甲"), "320", Some("a.part"), None).expect("a");
    let b =
        create_download_task(&conn, &track("7002", "乙"), "320", Some("b.part"), None).expect("b");
    let c =
        create_download_task(&conn, &track("7003", "丙"), "320", Some("c.part"), None).expect("c");
    finish_download_task(&conn, &a, "D:\\dl\\a.mp3", 10).expect("finish a");
    finish_download_task(&conn, &b, "D:\\dl\\b.mp3", 20).expect("finish b");

    // 空数组：不动任何数据
    assert!(delete_download_tasks(&conn, &[]).expect("empty").is_empty());
    assert_eq!(list_download_tasks(&conn).expect("list").len(), 3);

    let removed = delete_download_tasks(&conn, &[a.clone(), b.clone()]).expect("batch");
    assert_eq!(removed.len(), 2);
    // 完成的回传成品路径；未完成的回传临时路径
    let files: Vec<Option<String>> = removed.iter().map(|(f, _)| f.clone()).collect();
    assert!(files.contains(&Some("D:\\dl\\a.mp3".to_string())));
    assert!(files.contains(&Some("D:\\dl\\b.mp3".to_string())));
    let parts: Vec<Option<String>> = removed.iter().map(|(_, p)| p.clone()).collect();
    assert!(parts.iter().all(Option::is_none), "完成后临时路径应为空");

    let left = list_download_tasks(&conn).expect("list");
    assert_eq!(left.len(), 1, "只删选中的两条");
    assert_eq!(left[0].id, c);

    // 再删一次：已删的 id 不再返回，也不报错
    assert!(delete_download_tasks(&conn, &[a, b])
        .expect("again")
        .is_empty());
    assert_eq!(list_download_tasks(&conn).expect("list").len(), 1);
}

/// 批量暂停 / 取消：只动仍在进行（或暂停中）的任务，其余状态原样跳过；
/// 取消还要把被取消任务的 `.part` 路径回传给调用方删文件
///（用户 2026-11「批量暂停、批量取消等通用的下载管理」）
#[test]
fn download_batch_pause_and_cancel_filter_by_status() {
    let conn = test_conn();
    let a = create_download_task(&conn, &track("8001", "甲"), "320", Some("a.part"), None)
        .expect("a");
    let b = create_download_task(&conn, &track("8002", "乙"), "320", Some("b.part"), None)
        .expect("b");
    let c = create_download_task(&conn, &track("8003", "丙"), "320", Some("c.part"), None)
        .expect("c");
    let d = create_download_task(&conn, &track("8004", "丁"), "320", Some("d.part"), None)
        .expect("d");
    update_download_progress(&conn, &b, 0.3).expect("b -> downloading");
    finish_download_task(&conn, &c, "D:\\dl\\c.mp3", 10).expect("c -> done");
    fail_download_task(&conn, &d, "网络错误").expect("d -> failed");

    // 批量暂停：只有 pending / downloading 的甲、乙被置为 paused 并带上继续提示；
    // 已完成 / 失败的丙、丁原样不动
    let paused = pause_download_tasks(&conn, &[a.clone(), b.clone(), c.clone(), d.clone()])
        .expect("pause batch");
    assert_eq!(paused, 2);
    let tasks = list_download_tasks(&conn).expect("list");
    let status_of = |id: &str| tasks.iter().find(|x| x.id == id).expect("找到").status.clone();
    assert_eq!(status_of(&a), "paused");
    assert_eq!(status_of(&b), "paused");
    assert_eq!(status_of(&c), "done");
    assert_eq!(status_of(&d), "failed");
    assert!(
        tasks
            .iter()
            .find(|x| x.id == a)
            .expect("找到")
            .error
            .as_deref()
            .is_some_and(|e| e.contains("继续")),
        "暂停要带「继续」提示"
    );
    // 暂停不动 `.part`（续传要用）
    assert!(tasks.iter().find(|x| x.id == a).expect("找到").part_path.is_some());

    // 批量取消：暂停中的甲、乙被取消并回传 `.part`；done / failed 的丙、丁跳过
    let (canceled, parts) =
        cancel_download_tasks(&conn, &[a.clone(), b.clone(), c.clone(), d.clone()])
            .expect("cancel batch");
    assert_eq!(canceled, 2);
    let parts: Vec<String> = parts;
    assert!(parts.contains(&"a.part".to_string()));
    assert!(parts.contains(&"b.part".to_string()));
    assert!(!parts.iter().any(|p| p.contains("c.part")));
    let tasks = list_download_tasks(&conn).expect("list");
    let status_of = |id: &str| tasks.iter().find(|x| x.id == id).expect("找到").status.clone();
    assert_eq!(status_of(&a), "canceled");
    assert_eq!(status_of(&b), "canceled");
    assert_eq!(status_of(&c), "done");
    assert_eq!(status_of(&d), "failed");
    // 取消清错误列（不该留上一步的暂停提示）
    assert!(tasks.iter().find(|x| x.id == a).expect("找到").error.is_none());

    // 空数组：不动任何数据
    assert_eq!(pause_download_tasks(&conn, &[]).expect("pause empty"), 0);
    assert!(cancel_download_tasks(&conn, &[]).expect("cancel empty").0 == 0);
}

/// 下载 2.0：去重命中范围、离线文件查找、启动时把旧任务落成 paused（§5.3）
#[test]
fn download_dedupe_offline_lookup_and_stale_cleanup() {
    let conn = test_conn();
    let t = track("6001", "去重歌");
    let db_id = db_track_id(&t);

    // 没有任务时查不到
    assert!(find_download_task(&conn, &db_id, "320")
        .expect("find")
        .is_none());
    assert!(download_file_for(&conn, &db_id)
        .expect("ledger")
        .is_none());

    let id = create_download_task(&conn, &t, "320", Some("p.part"), None).expect("create");
    // 进行中的任务算去重命中
    let hit = find_download_task(&conn, &db_id, "320")
        .expect("find")
        .expect("命中");
    assert_eq!(hit.id, id);
    // 音质不同不算命中
    assert!(find_download_task(&conn, &db_id, "flac")
        .expect("find")
        .is_none());

    // 下载中（downloading）→ 旧任务清理落成 paused
    update_download_progress(&conn, &id, 0.3).expect("progress");
    let n = mark_stale_downloads_paused(&conn).expect("stale");
    assert_eq!(n, 1);
    let task = download_task_by_id(&conn, &id)
        .expect("by id")
        .expect("存在");
    assert_eq!(task.status, "paused");
    assert!(task.error.is_some(), "应给出中断原因");

    // 完成后：去重仍命中（done），账本（download_files）能按身份查到文件
    finish_download_task(&conn, &id, "D:\\dl\\x.flac", 999).expect("finish");
    assert!(find_download_task(&conn, &db_id, "320")
        .expect("find")
        .is_some());
    assert_eq!(
        download_file_for(&conn, &db_id)
            .expect("ledger")
            .map(|m| m.path),
        Some("D:\\dl\\x.flac".to_string())
    );
    // 任务删了（取消态不清账本之外的路径——文件还在用户盘上），账本仍能
    // 离线定位文件：这正是「行删了它还在」的账本价值。
    set_download_status(&conn, &id, "canceled", None).expect("cancel");
    assert_eq!(
        download_file_for(&conn, &db_id)
            .expect("ledger")
            .map(|m| m.path),
        Some("D:\\dl\\x.flac".to_string())
    );
    assert_eq!(
        downloaded_track_ids(&conn).expect("ids"),
        Vec::<String>::new()
    );
    // 取消态不再挡新任务
    assert!(find_download_task(&conn, &db_id, "320")
        .expect("find")
        .is_none());
}

/// 播放统计：真实收听累计 / 概览 / 排名（DESIGN §5.3）
///
/// 口径与老版本的区别就在这几个数上：老口径每次起播都 play_count+1 且把整曲
/// 时长记满；现在是「听了多久记多久」，次数只在有效播放时 +1（见 counts_as_play）。
#[test]
fn play_stats_accumulate_overview_and_rank() {
    let conn = test_conn();
    let a = track("1001", "晴天");
    let b = track("1002", "稻香");

    // a：先听 60 秒（够一半 → 算一次播放，但还没播完），再听 30 秒并播完
    //（完播 +1，次数不再重复 +1）
    record_listen(&conn, &a, 60_000, 1, 0).expect("stat 1");
    record_listen(&conn, &a, 30_000, 0, 1).expect("stat 2");
    // b：完整听完两次
    record_listen(&conn, &b, 200_000, 1, 1).expect("stat 3");
    record_listen(&conn, &b, 200_000, 1, 1).expect("stat 4");

    let overview = play_overview(&conn).expect("overview");
    assert_eq!(overview.total_plays, 3);
    assert_eq!(overview.total_ms, 490_000);
    assert_eq!(overview.track_count, 2);
    assert_eq!(overview.finished_plays, 3);
    assert!(overview.last_played_at.is_some());

    let top = list_top_tracks(&conn, 10).expect("top tracks");
    assert_eq!(top.len(), 2);
    // 播放 2 次的排前面
    assert_eq!(top[0].track.title, "稻香");
    assert_eq!(top[0].play_count, 2);
    assert_eq!(top[0].total_played_ms, 400_000);
    // 听满一半算一次播放、播完只补完播不补次数
    assert_eq!(top[1].play_count, 1);
    assert_eq!(top[1].total_played_ms, 90_000);

    let singers = list_top_singers(&conn, 10).expect("top singers");
    assert_eq!(singers.len(), 1);
    assert_eq!(singers[0].singer, "测试歌手");
    assert_eq!(singers[0].play_count, 3);
}

/// 有效播放的口径（DESIGN §5.3）：播完一定算；没播完要听满一半且不少于 30 秒。
/// 这条规则是「累计时长 / 次数要考虑一首歌是不是听完了」的落点（用户 m05920）。
#[test]
fn counts_as_play_needs_half_the_track_or_a_finish() {
    // 播完：再短也算（试听片段 / 前奏型曲目）
    assert!(counts_as_play(true, 3_000, 30_000));
    // 起播就跳过：不算 —— 老口径在这里记满整曲时长 + 一次播放
    assert!(!counts_as_play(false, 3_000, 210_000));
    // 听满一半：算；差一点：不算
    assert!(counts_as_play(false, 105_000, 210_000));
    assert!(!counts_as_play(false, 100_000, 210_000));
    // 长曲：听满 30 秒但远不到一半，仍不算
    assert!(!counts_as_play(false, 60_000, 600_000));
    // 短曲：一半不足 30 秒也照样要 30 秒
    assert!(!counts_as_play(false, 10_000, 40_000));
    assert!(counts_as_play(false, 30_000, 40_000));
    // 时长未知（0）：只认 30 秒门槛
    assert!(!counts_as_play(false, 29_000, 0));
    assert!(counts_as_play(false, 30_000, 0));
}

/// 没被扫描进库的本地曲目：跳过统计而不是撞外键报错（统计不能影响播放）
#[test]
fn play_stats_skips_local_track_missing_from_library() {
    let conn = test_conn();
    let local = Track {
        id: "D:/music/未知.mp3".to_string(),
        platform: SourceId::local(),
        title: "本地歌".to_string(),
        singer: String::new(),
        album: String::new(),
        pic_url: String::new(),
        duration: 180.0,
        recording: Default::default(), music_id: None,
        start_ms: None,
        end_ms: None,
    };
    record_listen(&conn, &local, 1000, 1, 1).expect("本地曲目统计不该报错");
    assert_eq!(play_overview(&conn).expect("overview").total_plays, 0);
}

/// 封面要能随曲目读回来：收藏 / 历史 / 歌单 / 统计这几个列表都从 tracks.pic_url 取。
/// 之前这些查询把 pic_url 写死成空串，列表页就全是空白封面 —— 这里盯住别再退化。
#[test]
fn lists_keep_track_cover_url() {
    const COVER: &str = "https://img.example.com/cover.jpg";
    let conn = test_conn();
    let t = Track {
        id: "1001".to_string(),
        platform: SourceId::new("wyy"),
        title: "晴天".to_string(),
        singer: "测试歌手".to_string(),
        album: "测试专辑".to_string(),
        pic_url: COVER.to_string(),
        duration: 210.0,
        recording: Default::default(), music_id: None,
        start_ms: None,
        end_ms: None,
    };

    let pid = create_playlist(&conn, "测试歌单").expect("建歌单");
    add_liked_song(&conn, &t, &pid).expect("收藏");
    record_play_history(&conn, &t).expect("历史");
    record_listen(&conn, &t, 210_000, 1, 1).expect("统计");
    add_tracks_to_playlist(&conn, &pid, std::slice::from_ref(&t)).expect("加歌");

    assert_eq!(
        list_liked_songs(&conn, Some(&pid)).expect("收藏列表")[0].pic_url,
        COVER
    );
    assert_eq!(
        list_play_history(&conn, 10).expect("历史列表")[0]
            .track
            .pic_url,
        COVER
    );
    assert_eq!(
        list_top_tracks(&conn, 10).expect("统计列表")[0]
            .track
            .pic_url,
        COVER
    );
    assert_eq!(
        get_playlist_tracks(&conn, &pid).expect("歌单曲目")[0].pic_url,
        COVER
    );
}

/// 回归：**手机端收藏的本地歌要能落进 PC 的「我喜欢的歌曲」**。
///
/// 用户实测场景：手机端把一首「本地音乐」（手机上的音频文件）收藏后，
/// PC 的「我喜欢的歌曲」里没有这首，而 PC 端收藏的本地歌手机上却有 —— 单向。
/// 根因是收藏变更落库（`cmd_like_apply`）与启动对账（`cmd_like_reconcile`）
/// 把 `platform = "local"` 当未知平台整条 `continue` 掉了，行根本没入库，
/// 所以歌单查询自然查不到（而不是查询/展示层把它过滤了）。
///
/// 本地曲目的 `id` 是设备自己的标识（PC 是绝对路径、Android 是 `local_<MediaStoreId>`），
/// 所以跨设备这条曲目只保证「显示得出来」（标题/歌手/专辑来自 liked_songs），
/// 不保证能播放 —— 这与手机端展示 PC 的本地歌是同一口径。
#[test]
fn foreign_local_song_lands_in_liked_playlist() {
    let conn = test_conn();
    // 手机端本地曲目的 id 形态（Android MediaStore id），且 pid 指向「我喜欢的歌曲」
    let phone_local = Track {
        id: "local_12345".to_string(),
        platform: SourceId::local(),
        title: "人生路慢慢".to_string(),
        singer: "某某".to_string(),
        album: "某专辑".to_string(),
        pic_url: String::new(),
        duration: 0.0,
        recording: Default::default(), music_id: None,
        start_ms: None,
        end_ms: None,
    };

    add_liked_song(&conn, &phone_local, LOCAL_PLATFORM).expect("落库不应报错");

    // 主键口径必须是 local:<原始 id>，且能拆回去（否则最新收藏会串音源）
    let db_id = db_track_id(&phone_local);
    assert_eq!(db_id, "local:local_12345");
    assert_eq!(
        split_db_track_id(&db_id),
        Some((SourceId::local(), "local_12345".to_string()))
    );

    // 歌单查询（PC「我喜欢的歌曲」页走的就是这条）必须能查到
    let songs = get_playlist_tracks(&conn, LOCAL_PLATFORM).expect("歌单曲目");
    assert_eq!(songs.len(), 1, "手机端收藏的本地歌应出现在我喜欢的歌曲里");
    assert_eq!(songs[0].title, "人生路慢慢");
    assert!(songs[0].platform.is_local());

    // 收藏列表（按 pid）同样要带上它
    assert_eq!(
        list_liked_songs(&conn, Some(LOCAL_PLATFORM))
            .expect("收藏列表")
            .len(),
        1
    );

    // 本地曲目不写 tracks 表（扫描器负责），所以没封面/时长也不该丢行
    let track_rows: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM tracks WHERE platform = 'local'",
            [],
            |r| r.get(0),
        )
        .expect("count tracks");
    assert_eq!(track_rows, 0, "外部本地曲目不应污染 tracks 表");
}

// ---------- 歌词域：lyric_settings.offset_ms 与 lyrics 落库 ----------

/// 偏移读写往返 + 越界夹紧 + 未入库曲目静默跳过。
#[test]
fn lyric_offset_roundtrip() {
    let conn = test_conn();
    let t = track("1001", "偏移测试");
    upsert_tracks(&conn, &[&t]).expect("upsert track");
    let id = db_track_id(&t);

    // 没设过 → 0
    assert_eq!(get_lyric_offset(&conn, &id).expect("read"), 0);

    set_lyric_offset(&conn, &id, 500).expect("set 500");
    assert_eq!(get_lyric_offset(&conn, &id).expect("read"), 500);

    // 负偏移（歌词提前）
    set_lyric_offset(&conn, &id, -800).expect("set -800");
    assert_eq!(get_lyric_offset(&conn, &id).expect("read"), -800);

    // 越界夹紧到 ±MAX，不报错也不原样存
    set_lyric_offset(&conn, &id, MAX_OFFSET_MS + 50_000).expect("set over");
    assert_eq!(get_lyric_offset(&conn, &id).expect("read"), MAX_OFFSET_MS);
    set_lyric_offset(&conn, &id, -MAX_OFFSET_MS - 50_000).expect("set under");
    assert_eq!(get_lyric_offset(&conn, &id).expect("read"), -MAX_OFFSET_MS);

    // 曲目未入库（本地文件不写 tracks）：撞外键会炸，必须静默跳过
    let ghost = "local:/mnt/music/ghost.mp3";
    set_lyric_offset(&conn, ghost, 300).expect("set ghost must not error");
    assert_eq!(
        get_lyric_offset(&conn, ghost).expect("read ghost"),
        0,
        "未入库曲目的偏移不该留下脏行"
    );
}

/// 歌词正文落库与回读（取词失败的兜底来源），含逐字 / 罗马音两列。
#[test]
fn lyric_body_roundtrip() {
    let conn = test_conn();
    let t = track("1002", "落库测试");
    upsert_tracks(&conn, &[&t]).expect("upsert track");
    let id = db_track_id(&t);

    assert!(
        get_lyric(&conn, &id).expect("read").is_none(),
        "初始应无歌词"
    );

    upsert_lyric(
        &conn,
        &id,
        "[00:01.00]a",
        "[1000,500]a(0,500)",
        "[00:01.00]译文",
        "[00:01.00]a-romaji",
        "wyy",
        false,
    )
    .expect("upsert");
    let got = get_lyric(&conn, &id).expect("read").expect("应有歌词");
    assert_eq!(got.lrc, "[00:01.00]a");
    assert_eq!(got.word_lrc, "[1000,500]a(0,500)");
    assert_eq!(got.translation, "[00:01.00]译文");
    assert_eq!(got.romaji, "[00:01.00]a-romaji");
    assert_eq!(got.source, "wyy");
    assert!(!got.manual, "自动取的词不该带手动标记");

    // 再写一次是覆盖（换源后重取），不是追加。
    // 逐字 / 罗马音**必须跟着一起被覆盖成空**：它们的时间轴是跟主词配套的，
    // 换源后主词已换成另一份，留着旧源的逐字只会错位。
    upsert_lyric(&conn, &id, "[00:02.00]b", "", "", "", "kw", false).expect("upsert again");
    let got2 = get_lyric(&conn, &id).expect("read").expect("应有歌词");
    assert_eq!(got2.lrc, "[00:02.00]b");
    assert_eq!(got2.source, "kw", "来源应更新为换源后的目标源");
    assert_eq!(got2.word_lrc, "", "换源后旧逐字不得残留（时间轴会错位）");
    assert_eq!(got2.romaji, "");

    // 未入库曲目同样静默跳过
    upsert_lyric(&conn, "local:/ghost.mp3", "x", "", "", "", "local", false)
        .expect("ghost upsert");
    assert!(get_lyric(&conn, "local:/ghost.mp3")
        .expect("read")
        .is_none());
}

/// 手动挑的歌词带 `manual = 1`，且自动取词重新落库时把标记交回 0。
///
/// 这个标记决定取词链路要不要打源站（见 `fetchPlaybackLyric`）：手动挑过就一直回读它，
/// 于是**交回 0 这一步不能漏** —— 漏了等于用户的选择永久粘在这首歌上，以后再怎么
/// 换源、换版本都只能看到当年那份词。
#[test]
fn lyric_manual_flag_roundtrip() {
    let conn = test_conn();
    let t = track("1004", "手动换词");
    upsert_tracks(&conn, &[&t]).expect("upsert track");
    let id = db_track_id(&t);

    // 用户在播放页「搜索歌词」挑了一份 → manual = true
    upsert_lyric(&conn, &id, "[00:01.00]a", "", "", "", "kg", true).expect("manual upsert");
    let got = get_lyric(&conn, &id).expect("read").expect("应有歌词");
    assert!(got.manual, "手动挑的词应带 manual 标记");
    assert_eq!(got.source, "kg");

    // 换源后自动重取 → 必须交回 false，否则手动选择永久粘住
    upsert_lyric(&conn, &id, "[00:02.00]b", "", "", "", "wyy", false).expect("auto upsert");
    let got2 = get_lyric(&conn, &id).expect("read").expect("应有歌词");
    assert!(!got2.manual, "自动取词必须把 manual 交回 false");
    assert_eq!(got2.lrc, "[00:02.00]b");
}

/// 逐字 / 罗马音两列真的落库、且对外 JSON 字段名是 wordByWord / romanization。
///
/// 列名（`word_lrc` / `romaji`）是 V11 迁移定的，对外字段名跟音源包契约
/// `ContractLyric` 对齐 —— 这层改名靠 `#[serde(rename)]`，序列化错一个字母前端就静默拿不到，
/// 所以单独立一个测试钉住。
#[test]
fn lyric_record_serializes_word_by_word_and_romaji() {
    let conn = test_conn();
    let t = track("1003", "逐字序列化");
    upsert_tracks(&conn, &[&t]).expect("upsert track");
    let id = db_track_id(&t);

    upsert_lyric(
        &conn,
        &id,
        "[00:01.00]a",
        "[1000,500]a(0,500)",
        "",
        "[00:01.00]a-romaji",
        "qq",
        false,
    )
    .expect("upsert");
    let got = get_lyric(&conn, &id).expect("read").expect("应有歌词");
    let json = serde_json::to_value(&got).expect("serialize");
    assert_eq!(json["wordByWord"], "[1000,500]a(0,500)");
    assert_eq!(json["romanization"], "[00:01.00]a-romaji");
    assert_eq!(json["lrc"], "[00:01.00]a");
    assert!(
        json.get("word_lrc").is_none() && json.get("wordLrc").is_none(),
        "不该把库里的列名漏到前端契约里：{json}"
    );
}

/// 本地文件自带的词（2026-10-18）：落库带 `local-*` 来源、`manual` 恒为 0、
/// 且**不覆盖非本地来源的既有行**（用户手动挑过的词优先级更高）。
///
/// 这里钉三件事：
/// 1. `upsert_local_lyric` 写得进、来源与 `manual` 都对；
/// 2. 用户手动挑的词（source = 音源名）不会被下一次扫描冲掉，返回 false；
/// 3. `lyric_path`（V1 就建好、此前零读写的列）真的记下来了。
#[test]
fn local_file_lyric_roundtrip_and_keeps_picked_source() {
    let conn = test_conn();
    let t = track("2001", "本地自带词");
    upsert_tracks(&conn, &[&t]).expect("upsert track");
    let id = db_track_id(&t);

    // 1. 同名 .lrc 落库：来源 local-lrc、manual = 0、路径记进 lyric_settings
    assert!(
        upsert_local_lyric(&conn, &id, "[00:01.00]文件里的词", "local-lrc", Some("D:/m/a.lrc"))
            .expect("upsert local lyric"),
        "本地歌词应写入成功"
    );
    let got = get_lyric(&conn, &id).expect("read").expect("应有歌词");
    assert_eq!(got.lrc, "[00:01.00]文件里的词");
    assert_eq!(got.source, "local-lrc");
    assert!(!got.manual, "文件自带的词不是用户挑的，manual 必须为 0");
    let path: String = conn
        .query_row(
            "SELECT lyric_path FROM lyric_settings WHERE track_id = ?1",
            rusqlite::params![id],
            |r| r.get(0),
        )
        .expect("lyric_path 应已写入");
    assert_eq!(path, "D:/m/a.lrc");

    // 内嵌标签来源覆盖同一条本地行（同一首歌的文件里自带词换了）
    assert!(
        upsert_local_lyric(&conn, &id, "[00:02.00]内嵌的词", "local-tag", None)
            .expect("upsert embedded"),
        "本地来源之间可以互相覆盖"
    );
    let got2 = get_lyric(&conn, &id).expect("read").expect("应有歌词");
    assert_eq!(got2.source, "local-tag");
    assert_eq!(got2.lrc, "[00:02.00]内嵌的词");

    // 2. 用户手动挑过的词：本地扫描不得覆盖它
    upsert_lyric(&conn, &id, "[00:03.00]手动挑的", "", "", "", "kg", true).expect("manual upsert");
    assert!(
        !upsert_local_lyric(&conn, &id, "[00:04.00]扫描到的", "local-lrc", None)
            .expect("upsert after manual"),
        "既有行不是本地来源时必须原样不动"
    );
    let got3 = get_lyric(&conn, &id).expect("read").expect("应有歌词");
    assert_eq!(got3.lrc, "[00:03.00]手动挑的", "用户挑的词不该被扫描冲掉");
    assert_eq!(got3.source, "kg");
    assert!(got3.manual, "手动标记也不该被动");

    // 空正文 / 未入库曲目都静默跳过
    assert!(!upsert_local_lyric(&conn, &id, "   ", "local-lrc", None).expect("blank"));
    assert!(
        !upsert_local_lyric(&conn, "local:/ghost.mp3", "x", "local-lrc", None).expect("ghost")
    );
    assert!(get_lyric(&conn, "local:/ghost.mp3")
        .expect("read")
        .is_none());
}

/// 历史的单条 / 批量删除，以及「指向丢失文件」那部分记录的计数与清理。
///
/// 背景：历史页原来只能「清空」，而 `list_play_history` 又把 `missing = 1` 的行
/// 悄悄滤掉 —— 丢失文件的记录既删不掉、也在界面上看不见。
#[test]
fn history_remove_purge_and_missing_count() {
    let conn = test_conn();
    let a = track("5001", "A");
    let b = track("5002", "B");
    let c = track("5003", "C");
    for t in [&a, &b, &c] {
        record_play_history(&conn, t).expect("record");
    }

    // 单条删除：按 tracks 主键口径 `platform:id`
    assert!(remove_play_history(&conn, &db_track_id(&a)).expect("remove a"));
    let left: Vec<String> = list_play_history(&conn, 0)
        .expect("list")
        .iter()
        .map(|i| i.track.title.clone())
        .collect();
    assert_eq!(left, vec!["C".to_string(), "B".to_string()]);
    // 再删一次：不报错，也不谎报删到了
    assert!(!remove_play_history(&conn, &db_track_id(&a)).expect("remove a again"));

    // 空批量不能拼出 `IN ()` 这种非法 SQL
    assert_eq!(remove_play_history_many(&conn, &[]).expect("empty batch"), 0);

    let ids = vec![db_track_id(&b), db_track_id(&c), db_track_id(&a)];
    assert_eq!(
        remove_play_history_many(&conn, &ids).expect("batch"),
        2,
        "只有还在列表里的两条被删"
    );
    assert!(list_play_history(&conn, 0)
        .expect("list after batch")
        .is_empty());

    // 指向丢失文件的记录：列表里看不见，但计数查得到、也能一键清掉
    let gone = track("5004", "文件没了");
    record_play_history(&conn, &gone).expect("record gone");
    conn.execute(
        "UPDATE tracks SET missing = 1 WHERE id = ?1",
        rusqlite::params![db_track_id(&gone)],
    )
    .expect("mark missing");
    assert!(
        list_play_history(&conn, 0)
            .expect("list hides missing")
            .is_empty(),
        "丢失文件的记录本来就不出现在列表里"
    );
    assert_eq!(count_missing_play_history(&conn).expect("count"), 1);
    assert_eq!(purge_missing_play_history(&conn).expect("purge"), 1);
    assert_eq!(
        count_missing_play_history(&conn).expect("count after purge"),
        0
    );
}
