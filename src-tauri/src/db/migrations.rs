//! 版本号迁移（DESIGN §8.4）：schema_migrations 记录已应用版本，
//! 逐版本在事务内执行；失败即回滚并报错，不半途应用。
//!
//! v1 = DESIGN §8.3 全部表（含 R1 修订：tracks 不含 url / url_fetched_at）。

use rusqlite::Connection;

use super::store::{get_setting, set_setting};

/// (版本号, SQL)。按版本升序追加，永不修改已发布条目。
/// v2：收藏的**在线歌单**（DESIGN §5.3）。
/// 之前只有 liked_songs，歌单收藏没有落脚点，跨端同步也就无从谈起。
/// 存的是歌单元信息的快照（不存曲目），点进去再向音源取详情。
const V2: &str = r#"
CREATE TABLE IF NOT EXISTS liked_playlists (
  id          TEXT PRIMARY KEY,
  pid         TEXT NOT NULL,
  platform    TEXT NOT NULL,
  name        TEXT NOT NULL,
  pic_url     TEXT,
  play_count  TEXT,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_liked_playlists_time ON liked_playlists(created_at DESC);
"#;

/// v3：收藏歌曲与歌单绑定（DESIGN §5.3）。
///
/// 规则：歌单由 `(platform, pid)` 唯一定位 —— `platform = "local"` 是本地歌单，
/// `pid` 用 `playlists.id`；其余是在线收藏的歌单。收藏歌曲通过 `liked_songs.pid`
/// 归属到某个歌单，散装收藏统一挂在默认歌单「我喜欢的音乐」（pid = `favorite`）下。
///
/// 这里只插默认歌单这一行：补列、回填、存量迁移都要引用 `liked_songs.pid`，
/// 而全新库跑完 v1 时还没有这一列，写进 SQL 会直接报错 ——
/// 那些步骤放在 `run()` 的列补齐阶段做（见 `bind_liked_songs_to_playlists`）。
///
/// id 与 platform 都取 `"local"`：和 qt-uniappx 的 `LIKED_PLAYLIST_ID` 对齐，
/// 云端同步回来的「我喜欢的歌曲」卡片也是 (platform=local, pid=local)。
const V3: &str = r#"
INSERT OR IGNORE INTO playlists (id, name, description, is_smart, sort_order, is_favorite, created_at, updated_at)
VALUES ('local', '我喜欢的歌曲', '散装收藏的默认归属歌单', 0, 0, 1,
        strftime('%s','now') * 1000, strftime('%s','now') * 1000);
"#;

/// v4：歌单的 id 与 pid 分离。
///
/// pid 是歌单的**永久全局唯一标识**（UUID v4，创建后不再变化）：
/// 新建歌单时生成并上送云端登记，收藏歌曲 / 查询歌单 / 删除歌单全部按 pid 走；
/// `id` 退化为纯本地主键（playlist_tracks 老表的外键还指着它）。
/// 只 ALTER 加列 + 唯一索引；UUID 回填、默认歌单 pid 定档、liked_songs.pid
/// 存量映射都在 `run()` 的列补齐阶段做（见 `ensure_playlists_pid`）。
const V4: &str = r#"
ALTER TABLE playlists ADD COLUMN pid TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS uk_playlists_pid ON playlists(pid);
"#;

/// v5：取消「默认歌单」概念。
///
/// 歌单只有两个来源：**云端同步回来的卡片**（liked_playlists，含
/// platform=local 的「我喜欢的歌曲」）和**本地自建**（playlists）。
/// 收藏歌曲的 pid 若找不到对应歌单（或云端根本没给 pid）→ 不加载。
/// 这里只清掉本地自造的默认歌单行；孤儿归属清理要引用 `liked_songs.pid`，
/// 全新库此时还没有该列，所以放到 `run()` 的列补齐阶段做（见 `purge_orphan_likes`），
/// 并重置全量导入，下次同步按新规则用云端返回的 pid 重建归属。
const V5: &str = r#"
DELETE FROM playlist_tracks WHERE playlist_id = 'local';
DELETE FROM playlists WHERE id = 'local';
DELETE FROM playlist_tracks WHERE playlist_id IN (
  SELECT id FROM playlists WHERE name = '云端歌单'
);
DELETE FROM playlists WHERE name = '云端歌单';
DELETE FROM settings WHERE key = 'like.imported';
"#;

/// v6：一首歌可以同时在多个歌单（收藏选择器多选）。
///
/// 之前 `liked_songs` 一首歌一行、`pid` 单值，天然单归属；
/// 现在归属关系拆到独立的**多对多关联表** `liked_song_playlists`，
/// `liked_songs.pid` 保留为"主归属"（上送云端用 —— 云端 qt_like_song 仍是
/// (uid,sid,platform) 唯一、pid 单值，多端只同步主归属）。
/// 回填存量要引用 `liked_songs.pid`，全新库此时还没有该列，
/// 所以回填放到 `run()` 的列补齐阶段做（见 `backfill_song_playlist_links`）。
const V6: &str = r#"
CREATE TABLE IF NOT EXISTS liked_song_playlists (
  song_id  TEXT NOT NULL,
  pid      TEXT NOT NULL,
  added_at INTEGER NOT NULL,
  PRIMARY KEY (song_id, pid)
);
CREATE INDEX IF NOT EXISTS idx_lsp_pid ON liked_song_playlists(pid);
"#;

/// v7：下载 2.0 —— 断点续传所需的 `.part` 临时路径与文件总字节数。
///
/// 有这两列，暂停 / 继续 / 重试才能在应用重启后接着写同一个临时文件：
/// `part_path` 在任务创建时定档（含任务 id，天然唯一），`total_bytes` 用于
/// 校验「写完的字节数 == 服务端声明的长度」，避免把半截文件或错误页当作成品。
const V7: &str = r#"
ALTER TABLE download_tasks ADD COLUMN part_path TEXT;
ALTER TABLE download_tasks ADD COLUMN total_bytes INTEGER;
"#;

/// v8：歌单的「云端确认点」（LIKE_SYNC_DESIGN.md §5 机制 B）。
///
/// `cloud_seq` = 该歌单在云端被确认存在的最后 updated_seq：
/// 推送 add 成功 / 对账、拉取见到云端有它时记录。启动对账据此三分：
/// NULL → 从未上送，补推；有值但游标已越过它而云端集合没有 → 他端已删，
/// 本地跟随删除（否则本机建、他端删的歌单会被对账无限复活）。
/// 老库回填规则：自建歌单一律置 NULL（宁可多补推一次，upsert 幂等无害），
/// 服务器见过它们与否本地无从考证，补推后即拿到真实确认点。
const V8: &str = r#"
ALTER TABLE playlists ADD COLUMN cloud_seq INTEGER;
"#;

/// 酷狗时长单位混乱（毫秒/秒混用）导致的历史脏数据修复。
///
/// 只处理 kg，`duration_ms` 正常落在 60000–3600000（1–60 分钟）。
/// 值 < 3000 的属「秒被当成毫秒存」（如 214 实为 214 秒），×1000 还原；
/// 值 > 20_000_000 的属「毫秒被当秒再 ×1000」（如 197098000），÷1000 还原。
/// 两个区间与正常值都不重叠，幂等；修完的值不会再落进任一区间。
const V9: &str = r#"
UPDATE tracks
   SET duration_ms = duration_ms * 1000
 WHERE platform = 'kg'
   AND duration_ms > 0
   AND duration_ms < 3000;
UPDATE tracks
   SET duration_ms = duration_ms / 1000
 WHERE platform = 'kg'
   AND duration_ms > 20000000;
"#;

/// 补齐 V9：早期版本的 V9 用的是「> 5_000_000 才 ÷1000」的粗糙规则，
/// 漏掉了「秒被当毫秒存」这一类（值落在 165–403，例如 214 实为 214 秒）。
/// 这里按与 V9 相同的数量级规则重跑一遍——对已按新规则修过的库是空操作，
/// 对只跑过旧 V9 的库则补上缺失的修正。幂等：修完的值不再落进这两个区间。
const V10: &str = r#"
UPDATE tracks
   SET duration_ms = duration_ms * 1000
 WHERE platform = 'kg'
   AND duration_ms > 0
   AND duration_ms < 3000;
UPDATE tracks
   SET duration_ms = duration_ms / 1000
 WHERE platform = 'kg'
   AND duration_ms > 20000000;
"#;

/// 酷狗 hash 大小写不敏感，但各接口回的大小写不一致（playInfo 回大写、
/// 部分搜索接口回小写），同一首歌因此落成两条 `tracks`
/// （`kg:37a8f50a…` 与 `kg:37A8F50A…`）。这里合并重复并把所有 kg id 统一大写。
///
/// 顺序：先合并大小写重复（引用改指保留行 → 删重复行），再把剩余小写 id 连同
/// 引用一起改成大写。`track_id` 作主键的引用表（play_stats / lyrics /
/// lyric_settings / playlist_tracks / liked_song_playlists）要先删掉「目标已存在」
/// 的冲突行，否则 UPDATE 撞主键；liked_songs 存的是裸 hash，单独处理。
/// 父行改 id 时子引用必须同时改，SQLite 的外键是即时校验，故用
/// `defer_foreign_keys` 把校验推迟到 COMMIT（事务内该 pragma 才生效）。
const V11: &str = r#"
PRAGMA defer_foreign_keys = ON;

CREATE TEMP TABLE kg_dup AS
SELECT t.id AS dupe, u.id AS keep
  FROM tracks t
  JOIN tracks u
    ON u.platform = 'kg'
   AND u.id = 'kg:' || upper(substr(t.id, 4))
 WHERE t.platform = 'kg'
   AND t.id <> u.id;

DELETE FROM playlist_tracks
 WHERE track_id IN (SELECT dupe FROM kg_dup)
   AND EXISTS (SELECT 1 FROM playlist_tracks k
                WHERE k.playlist_id = playlist_tracks.playlist_id
                  AND k.track_id = (SELECT keep FROM kg_dup WHERE dupe = playlist_tracks.track_id));
DELETE FROM liked_song_playlists
 WHERE song_id IN (SELECT dupe FROM kg_dup)
   AND EXISTS (SELECT 1 FROM liked_song_playlists k
                WHERE k.pid = liked_song_playlists.pid
                  AND k.song_id = (SELECT keep FROM kg_dup WHERE dupe = liked_song_playlists.song_id));
DELETE FROM play_stats
 WHERE track_id IN (SELECT dupe FROM kg_dup)
   AND EXISTS (SELECT 1 FROM play_stats k
                WHERE k.track_id = (SELECT keep FROM kg_dup WHERE dupe = play_stats.track_id));
DELETE FROM lyrics
 WHERE track_id IN (SELECT dupe FROM kg_dup)
   AND EXISTS (SELECT 1 FROM lyrics k
                WHERE k.track_id = (SELECT keep FROM kg_dup WHERE dupe = lyrics.track_id));
DELETE FROM lyric_settings
 WHERE track_id IN (SELECT dupe FROM kg_dup)
   AND EXISTS (SELECT 1 FROM lyric_settings k
                WHERE k.track_id = (SELECT keep FROM kg_dup WHERE dupe = lyric_settings.track_id));

UPDATE play_history   SET track_id = (SELECT keep FROM kg_dup WHERE dupe = play_history.track_id)   WHERE track_id IN (SELECT dupe FROM kg_dup);
UPDATE play_stats     SET track_id = (SELECT keep FROM kg_dup WHERE dupe = play_stats.track_id)     WHERE track_id IN (SELECT dupe FROM kg_dup);
UPDATE play_queue     SET track_id = (SELECT keep FROM kg_dup WHERE dupe = play_queue.track_id)     WHERE track_id IN (SELECT dupe FROM kg_dup);
UPDATE download_tasks SET track_id = (SELECT keep FROM kg_dup WHERE dupe = download_tasks.track_id) WHERE track_id IN (SELECT dupe FROM kg_dup);
UPDATE lyrics         SET track_id = (SELECT keep FROM kg_dup WHERE dupe = lyrics.track_id)         WHERE track_id IN (SELECT dupe FROM kg_dup);
UPDATE lyric_settings SET track_id = (SELECT keep FROM kg_dup WHERE dupe = lyric_settings.track_id) WHERE track_id IN (SELECT dupe FROM kg_dup);
UPDATE playlist_tracks SET track_id = (SELECT keep FROM kg_dup WHERE dupe = playlist_tracks.track_id) WHERE track_id IN (SELECT dupe FROM kg_dup);
UPDATE liked_song_playlists SET song_id = (SELECT keep FROM kg_dup WHERE dupe = liked_song_playlists.song_id) WHERE song_id IN (SELECT dupe FROM kg_dup);
UPDATE liked_songs SET sid = upper(sid)
 WHERE platform = 'kg'
   AND sid <> upper(sid)
   AND NOT EXISTS (SELECT 1 FROM liked_songs k
                    WHERE k.platform = 'kg' AND k.uid = liked_songs.uid
                      AND k.sid = upper(liked_songs.sid) AND k.id <> liked_songs.id);

DELETE FROM tracks WHERE id IN (SELECT dupe FROM kg_dup);
DROP TABLE kg_dup;

CREATE TEMP TABLE kg_rename AS
SELECT t.id AS old_id, 'kg:' || upper(substr(t.id, 4)) AS new_id
  FROM tracks t
 WHERE t.platform = 'kg'
   AND t.id <> 'kg:' || upper(substr(t.id, 4));

UPDATE play_history   SET track_id = (SELECT new_id FROM kg_rename WHERE old_id = play_history.track_id)   WHERE track_id IN (SELECT old_id FROM kg_rename);
UPDATE play_stats     SET track_id = (SELECT new_id FROM kg_rename WHERE old_id = play_stats.track_id)     WHERE track_id IN (SELECT old_id FROM kg_rename);
UPDATE play_queue     SET track_id = (SELECT new_id FROM kg_rename WHERE old_id = play_queue.track_id)     WHERE track_id IN (SELECT old_id FROM kg_rename);
UPDATE download_tasks SET track_id = (SELECT new_id FROM kg_rename WHERE old_id = download_tasks.track_id) WHERE track_id IN (SELECT old_id FROM kg_rename);
UPDATE lyrics         SET track_id = (SELECT new_id FROM kg_rename WHERE old_id = lyrics.track_id)         WHERE track_id IN (SELECT old_id FROM kg_rename);
UPDATE lyric_settings SET track_id = (SELECT new_id FROM kg_rename WHERE old_id = lyric_settings.track_id) WHERE track_id IN (SELECT old_id FROM kg_rename);
UPDATE playlist_tracks SET track_id = (SELECT new_id FROM kg_rename WHERE old_id = playlist_tracks.track_id) WHERE track_id IN (SELECT old_id FROM kg_rename);
UPDATE liked_song_playlists SET song_id = (SELECT new_id FROM kg_rename WHERE old_id = liked_song_playlists.song_id) WHERE song_id IN (SELECT old_id FROM kg_rename);
UPDATE liked_songs SET sid = upper(sid) WHERE platform = 'kg' AND sid <> upper(sid);

UPDATE tracks SET id = (SELECT new_id FROM kg_rename WHERE old_id = id) WHERE id IN (SELECT old_id FROM kg_rename);
DROP TABLE kg_rename;
"#;

/// v21：标签编辑的撤销清单（A2）。
///
/// 写文件标签是破坏性操作，分析文档要求「写前留存原值以便撤销」：每写一个
/// 文件之前把它的标签整份存成 JSON，撤销时按 `batch` 取回、逐字段写回。
/// `batch` 是一次「保存」共用的标识（单曲编辑就是一个文件一条）。
const V21: &str = r#"
CREATE TABLE IF NOT EXISTS tag_edits (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  batch       TEXT NOT NULL,
  path        TEXT NOT NULL,
  before_json TEXT NOT NULL,
  at          INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_tag_edits_batch ON tag_edits(batch);
CREATE INDEX IF NOT EXISTS idx_tag_edits_at ON tag_edits(at DESC);
"#;

/// v22：智能歌单（A5）+ 曲目流派/年份（筛选字段）。
///
/// `smart_playlists` 只存**规则**，不存曲目快照：打开时按规则现算，所以歌单
/// 永远跟着曲库变化，不需要在扫描/评分/播放之后去刷新任何一张成员表。
/// `id` 直接复用 `playlists.id`（一类歌单一行元数据，名字/封面/排序仍在
/// `playlists` 表里），级联删除保证删歌单时规则跟着走。
///
/// `tracks.genre` / `tracks.year` 是扫描时从标签读出来的筛选字段（A2 编辑
/// 标签后单文件重扫也会同步）。两列可空、不回填：存量曲目要等下次扫描。
const V22: &str = r#"
CREATE TABLE IF NOT EXISTS smart_playlists (
  id         TEXT PRIMARY KEY,
  rules_json TEXT NOT NULL,
  limit_n    INTEGER,
  sort       TEXT NOT NULL DEFAULT 'added_desc',
  updated_at INTEGER NOT NULL,
  FOREIGN KEY (id) REFERENCES playlists(id) ON DELETE CASCADE
);
ALTER TABLE tracks ADD COLUMN genre TEXT;
ALTER TABLE tracks ADD COLUMN year INTEGER;
CREATE INDEX IF NOT EXISTS idx_tracks_genre ON tracks(genre);
"#;

/// V23：外部 scrobble 队列（A8）。
///
/// ## 为什么单独落库
/// Last.fm / ListenBrainz 都是第三方 HTTP 服务：断网、对方 5xx、token 过期都会
/// 失败。把「听过一首」先写进这张表，发送交给 `scrobble.rs` 的冲刷器按
/// `status = 'pending' AND next_at <= now` 取，播放链路就永远不会被网络拖住，
/// 失败的收听也不会丢。
///
/// ## `UNIQUE (target, track_id, played_at)`
/// 一次收听会话可能被引擎多次结算（每 30s 落一次库 + 暂停 + 结束），入队必须幂等，
/// 否则同一遍听歌会变成好几条 scrobble。开始时间相同的同曲同目标 = 同一次收听。
///
/// ## `next_at` / `attempts` / `reason`
/// 退避重试用：失败一次 `next_at` 往后推指数分钟数，`attempts` 到 `MAX_ATTEMPTS`
/// 就转 `dead` 不再重试；`reason` 只留最后一次失败原因，给设置页显示。
const V23: &str = r#"
CREATE TABLE IF NOT EXISTS scrobbles (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  target      TEXT NOT NULL,
  track_id    TEXT NOT NULL,
  artist      TEXT NOT NULL,
  title       TEXT NOT NULL,
  album       TEXT NOT NULL DEFAULT '',
  duration_ms INTEGER NOT NULL DEFAULT 0,
  played_at   INTEGER NOT NULL,
  status      TEXT NOT NULL DEFAULT 'pending',
  attempts    INTEGER NOT NULL DEFAULT 0,
  next_at     INTEGER NOT NULL DEFAULT 0,
  reason      TEXT,
  UNIQUE (target, track_id, played_at)
);
CREATE INDEX IF NOT EXISTS idx_scrobbles_due ON scrobbles(status, next_at);
"#;

/// V24：曲目 BPM（B10）。
///
/// ## 只存标签里已有的值
/// 自己分析 BPM（起拍检测）是另一档工作量，且对变速 / 无鼓点的曲子准确率很难看；
/// 分析文档里 B10 的结论就是「先读标签，不自己分析」。所以这一列只做**搬运**：
/// 扫描时读 `TBPM` / Vorbis `BPM`，读不到就留 0（= 未知），之后按 `bpm > 0` 过滤。
///
/// ## 为什么不建索引
/// 曲库在这台机器上是万级，`WHERE bpm BETWEEN ?` 全表扫也就毫秒级；等真出现
/// 十万级曲库、且用户拿 BPM 当主筛选项时再加索引不迟（A5 的 `genre` 同理）。
const V24: &str = r#"
ALTER TABLE tracks ADD COLUMN bpm INTEGER NOT NULL DEFAULT 0;
"#;

/// 库体检的「忽略」清单（B11）。
///
/// 体检本身是只读查询，唯一需要落库的就是「这条我不想再看到」——
/// 没有这张表，用户每次打开体检页都会被同一批整轨文件和零播放曲目糊一脸。
///
/// ## 为什么主键是两列而不是只记 track_id
/// 同一首歌可能既超长又零播放。只按 `track_id` 记，用户在「超长」组点一次
/// 忽略，「零播放」组的这一首也一起消失——等于用一次点击顺手改掉一个他没看过
/// 的结论。`(track_id, kind)` 让三组各记各的。
///
/// ## 为什么不放在 tracks 上加标记列
/// 忽略是**体检页面的显示偏好**，不是曲目属性：它不该跟着曲目同步到别处，
/// 曲目被删/重新扫描后旧标记也就是一条孤儿记录，整表清空即可，无需级联约束。
const V25: &str = r#"
CREATE TABLE IF NOT EXISTS library_health_ignored (
    track_id   TEXT NOT NULL,
    kind       TEXT NOT NULL,
    created_at INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (track_id, kind)
);
"#;

/// 播客订阅（B9）。
///
/// ## 为什么单集单独一张表
/// 一个订阅动辄几百集，塞进 `tracks` 会和「能不能播」的曲目表混在一起：
/// 曲库统计、去重、整理都会被播客污染，而这些能力对播客毫无意义。
/// 播客只在**播放链路**上借用曲目结构（见 `audio/engine.rs` 的播客分支），
/// 元数据始终留在自己的表里。
///
/// ## `position_ms` / `played` 归属播放进度
/// 刷新订阅时用 `ON CONFLICT(id) DO UPDATE` 只覆盖标题/描述/时长/发布时间，
/// 这两列不出现在更新列表里——否则每次刷新都会把「听到一半」擦回 0。
///
/// ## 为什么 `url` 唯一而 `id` 是哈希
/// 用户反复粘贴同一地址不该出现两条订阅（`url UNIQUE` 兜底）；
/// `id` 用地址的 sha1 好处是「取消订阅再重新订阅」拿回同一个 id，
/// 进度不会因为一次误删就全部作废。
const V26: &str = r#"
CREATE TABLE IF NOT EXISTS podcast_shows (
    id              TEXT PRIMARY KEY,
    url             TEXT NOT NULL UNIQUE,
    title           TEXT NOT NULL DEFAULT '',
    author          TEXT NOT NULL DEFAULT '',
    description     TEXT NOT NULL DEFAULT '',
    image           TEXT NOT NULL DEFAULT '',
    last_fetched_at INTEGER NOT NULL DEFAULT 0,
    created_at      INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS podcast_episodes (
    id           TEXT PRIMARY KEY,
    show_id      TEXT NOT NULL,
    title        TEXT NOT NULL DEFAULT '',
    description  TEXT NOT NULL DEFAULT '',
    audio_url    TEXT NOT NULL,
    duration_ms  INTEGER NOT NULL DEFAULT 0,
    published_at INTEGER NOT NULL DEFAULT 0,
    played       INTEGER NOT NULL DEFAULT 0,
    position_ms  INTEGER NOT NULL DEFAULT 0,
    created_at   INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_podcast_episodes_show
    ON podcast_episodes(show_id, published_at DESC);
"#;

pub(crate) const MIGRATIONS: &[(i64, &str)] = &[
    (1, V1),
    (2, V2),
    (3, V3),
    (4, V4),
    (5, V5),
    (6, V6),
    (7, V7),
    (8, V8),
    (9, V9),
    (10, V10),
    (11, V11),
    (12, V12),
    (13, V13),
    (14, V14),
    (15, V15),
    (16, V16),
    (17, V17),
    (18, V18),
    (19, V19),
    (20, V20),
    (21, V21),
    (22, V22),
    (23, V23),
    (24, V24),
    (25, V25),
    (26, V26),
    (27, V27),
    (28, V28),
    (29, V29),
    (30, V30),
    (31, V31),
    (32, V32),
];

const V1: &str = r#"
CREATE TABLE tracks (
  id            TEXT PRIMARY KEY,
  platform      TEXT NOT NULL,
  title         TEXT NOT NULL,
  singer        TEXT NOT NULL,
  album         TEXT NOT NULL,
  pic_url       TEXT,
  duration_ms   INTEGER,
  music_id      TEXT,
  local_path    TEXT,
  file_size     INTEGER,
  format        TEXT,
  sample_rate   INTEGER,
  bit_rate      INTEGER,
  mtime         INTEGER,
  content_hash  TEXT,
  title_pinyin  TEXT,
  title_initial TEXT,
  missing       INTEGER NOT NULL DEFAULT 0,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL
);
CREATE INDEX idx_tracks_platform ON tracks(platform);
CREATE INDEX idx_tracks_singer   ON tracks(singer);
CREATE INDEX idx_tracks_album    ON tracks(album);
CREATE INDEX idx_tracks_missing  ON tracks(missing);
CREATE UNIQUE INDEX uk_tracks_local_path ON tracks(local_path) WHERE local_path IS NOT NULL;

CREATE TABLE playlists (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT,
  cover_path TEXT,
  is_smart INTEGER DEFAULT 0,
  sort_order INTEGER DEFAULT 0,
  is_favorite INTEGER DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE playlist_tracks (
  playlist_id TEXT NOT NULL,
  track_id TEXT NOT NULL,
  position INTEGER NOT NULL,
  added_at INTEGER NOT NULL,
  PRIMARY KEY (playlist_id, track_id),
  FOREIGN KEY (playlist_id) REFERENCES playlists(id) ON DELETE CASCADE,
  FOREIGN KEY (track_id) REFERENCES tracks(id) ON DELETE CASCADE
);
CREATE INDEX idx_playlist_tracks_position ON playlist_tracks(playlist_id, position);

CREATE TABLE liked_songs (
  id TEXT PRIMARY KEY,
  uid INTEGER NOT NULL,
  sid TEXT NOT NULL,
  platform TEXT NOT NULL,
  name TEXT NOT NULL,
  singer TEXT NOT NULL,
  album TEXT NOT NULL,
  hash TEXT,
  deleted_at INTEGER,
  updated_seq INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER,
  created_at INTEGER NOT NULL,
  UNIQUE(uid, platform, sid)
);
CREATE INDEX idx_liked_songs_uid_seq ON liked_songs(uid, updated_seq);

CREATE TABLE liked_playlists (
  id TEXT PRIMARY KEY,
  uid INTEGER NOT NULL,
  pid TEXT NOT NULL,
  platform TEXT NOT NULL,
  name TEXT NOT NULL,
  pic_url TEXT,
  is_import INTEGER DEFAULT 0,
  deleted_at INTEGER,
  updated_seq INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER,
  created_at INTEGER NOT NULL,
  UNIQUE(uid, platform, pid)
);
CREATE INDEX idx_liked_playlists_uid_seq ON liked_playlists(uid, updated_seq);

CREATE TABLE play_history (
  id TEXT PRIMARY KEY,
  track_id TEXT NOT NULL,
  played_at INTEGER NOT NULL,
  played_duration_ms INTEGER NOT NULL,
  completed INTEGER DEFAULT 0,
  FOREIGN KEY (track_id) REFERENCES tracks(id) ON DELETE CASCADE
);
CREATE INDEX idx_play_history_time ON play_history(played_at DESC);

CREATE TABLE play_stats (
  track_id TEXT PRIMARY KEY,
  play_count INTEGER NOT NULL DEFAULT 0,
  last_played_at INTEGER NOT NULL,
  total_played_ms INTEGER NOT NULL DEFAULT 0,
  FOREIGN KEY (track_id) REFERENCES tracks(id) ON DELETE CASCADE
);
CREATE INDEX idx_play_stats_count ON play_stats(play_count DESC);

CREATE TABLE download_tasks (
  id TEXT PRIMARY KEY,
  track_id TEXT NOT NULL,
  platform TEXT NOT NULL,
  quality TEXT NOT NULL,
  status TEXT NOT NULL,
  progress REAL NOT NULL DEFAULT 0,
  file_path TEXT,
  file_size INTEGER,
  error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  FOREIGN KEY (track_id) REFERENCES tracks(id) ON DELETE CASCADE
);
CREATE INDEX idx_download_tasks_status ON download_tasks(status);

CREATE TABLE scan_dirs (
  id TEXT PRIMARY KEY,
  path TEXT NOT NULL UNIQUE,
  enabled INTEGER DEFAULT 1,
  last_scan_at INTEGER,
  created_at INTEGER NOT NULL
);

CREATE TABLE providers (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  type TEXT NOT NULL,
  enabled INTEGER DEFAULT 1,
  config TEXT,
  status TEXT DEFAULT 'disconnected',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE pending_like_ops (
  id TEXT PRIMARY KEY,
  uid INTEGER NOT NULL,
  type TEXT NOT NULL,
  action TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  retry_count INTEGER NOT NULL DEFAULT 0,
  next_retry_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_pending_like_ops_retry ON pending_like_ops(uid, next_retry_at);

CREATE TABLE like_sync_state (
  uid INTEGER PRIMARY KEY,
  cursor INTEGER NOT NULL DEFAULT 0,
  last_sync_at INTEGER,
  last_error TEXT
);

CREATE TABLE themes (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  path TEXT,
  is_active INTEGER DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE lyrics (
  track_id     TEXT PRIMARY KEY,
  lrc          TEXT,
  word_lrc     TEXT,
  translation  TEXT,
  romaji       TEXT,
  source       TEXT NOT NULL,
  fetched_at   INTEGER NOT NULL,
  FOREIGN KEY (track_id) REFERENCES tracks(id) ON DELETE CASCADE
);

CREATE TABLE lyric_settings (
  track_id   TEXT PRIMARY KEY,
  offset_ms  INTEGER NOT NULL DEFAULT 0,
  lyric_path TEXT,
  updated_at INTEGER NOT NULL
);

CREATE TABLE play_queue (
  position   INTEGER PRIMARY KEY,
  track_id   TEXT NOT NULL,
  FOREIGN KEY (track_id) REFERENCES tracks(id) ON DELETE CASCADE
);

CREATE TABLE search_history (
  keyword     TEXT PRIMARY KEY,
  scope       TEXT NOT NULL,
  searched_at INTEGER NOT NULL
);

CREATE TABLE stat_queue (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  payload    TEXT NOT NULL,
  retry      INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
"#;

/// v12：不喜欢列表（屏蔽规则）。
///
/// 对齐 lx-music-desktop 的 `dislike_list`，但修掉它两个坑：
/// - LX 的 delete / update / clear dbHelper 被整体注释掉了，规则**只能追加或整体覆盖**，
///   用户无法逐条删除；这里 `id` 是真主键，逐条删除是一等公民；
/// - LX 的匹配是纯 `lower + trim`，没有任何归一化，全角/繁体/多歌手写法差一点就漏匹配；
///   这里 `name` / `singer` 两列存**归一化后的匹配键**（算法见 `db/store/dislikes.rs`
///   的 `normalize_key`），`*_raw` 列只用于设置页回显用户当初看到的那串字。
///
/// 这里**刻意不加** `REFERENCES tracks(id)`：屏蔽规则描述的是「这首歌我不想听」，
/// 与它有没有进过曲库无关；跟着 tracks 级联会在曲目被清理时把用户的偏好一起删掉。
const V12: &str = r#"
CREATE TABLE dislike_rules (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  kind       TEXT NOT NULL CHECK (kind IN ('song', 'singer')),
  name       TEXT NOT NULL,
  name_raw   TEXT NOT NULL,
  singer     TEXT NOT NULL DEFAULT '',
  singer_raw TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  UNIQUE (kind, name, singer)
);
"#;

/// V13：歌词正文的「用户手动挑的」标记。
///
/// 背景：自动取词只认当前源（或跨源兜底目标源）上同一首歌的词，源站把词挂到别的
/// 版本（live / 翻唱 / 专辑版）时就会拿到空词或错词，此时用户会在播放页手动搜一个
/// 候选换上。换上的词落库后有个缺口：`lyrics` 表原来只有正文和 `source`，看不出
/// 这行是「自动取的」还是「用户挑的」，取词链路因此只能把库里的词当断网兜底——
/// 联网时照旧打源站，拿回源站那份错词，用户的选择等于白换（桌面歌词窗口是独立
/// WebView，自己走一遍取词链路，表现就是「播放页换了、桌面歌词没换」）。
///
/// 加一列 `manual` 把两类行分开：手动挑的写 1，自动取的写 0。取词链路开头先看这列，
/// 是 1 就直接回读、连源站都不打——用户的选择优先级高于源站，且跨会话/跨窗口一致。
///
/// `NOT NULL DEFAULT 0`：老行自动归为「自动取的」，语义不变。
const V13: &str = r#"
ALTER TABLE lyrics ADD COLUMN manual INTEGER NOT NULL DEFAULT 0;
"#;

/// V14：下载任务的「实测档位」。
///
/// 背景：`download_tasks.quality` 存的是**请求**档位（用户点下载时选的），
/// 但取址时请求 flac 而线路只给 320k mp3 是常态（酷我 `format=flac` 无无损源
/// 时回退 mp3）。包侧的 `snapQualityToMeasured` 已按「实测字节 ÷ 时长」重标
/// 且只降不升，宿主也一直用它给落盘文件命名 —— 可这结果只活在内存里，
/// 落库的仍是请求档，下载列表于是把 320k 的 mp3 标成 `flac24bit`（虚标）。
///
/// 加一列 `actual_quality` 把实测档位存下来，下载列表直接显示它。
/// 可空：NULL = 这次取址没测出档位（`ResolvedPlayUrl.actual_quality` 为空串），
/// UI 据此退回请求档，与旧行为一致。已有的历史行也是 NULL。
const V14: &str = r#"
ALTER TABLE download_tasks ADD COLUMN actual_quality TEXT;
"#;

/// V15：听歌统计的「完播次数」。
///
/// 背景：统计的老口径是**起播即结算** —— 次数 +1、`total_played_ms` 直接加上整曲
/// 时长，点开听 3 秒跳过的歌与完整听完的歌在报告里一模一样（累计时长因此虚高）。
/// 改成按真实收听结算后，「有效播放次数」和「完整听完的次数」是两件事，
/// 需要单独一列把完播记下来，报告页才能给出完播率。
///
/// 默认 0：老数据的完播情况无从考证（那时根本没记），归零比编一个数诚实；
/// 新库由 V1 建表后紧跟这条 ALTER，列一定在。
const V15: &str = r#"
ALTER TABLE play_stats ADD COLUMN finished_count INTEGER NOT NULL DEFAULT 0;
"#;

/// V16：清掉「建了却从来没写过」的死列与死表。
///
/// 1) `liked_playlists.play_count`：V1 建表时没有这一列，是后来按老库补上的
///    （见 `ensure_liked_playlists_columns`），而 Rust 侧**从来没有写过它** ——
///    `add_liked_playlist` 明确不落播放数，`list_liked_playlists` 干脆把它
///    硬编码成空串。留着只会让「歌单播放数」看起来像已经实现的功能。
///
///    没有用 `ALTER TABLE ... DROP COLUMN`：SQLite 不支持条件删列，而只跑到
///    v1 的老库上这列可能根本不存在（补列在 `run()` 末尾、晚于迁移执行），
///    删一个不存在的列会直接把启动打挂。改成按 V1 的列清单**整表重建**，
///    老库有没有 play_count 都能跑通。
///    `UNIQUE(uid, platform, pid)` 必须原样保留 —— `add_liked_playlist` 的
///    `ON CONFLICT(uid, platform, pid)` 依赖它，丢了会在收藏歌单时直接报
///    "ON CONFLICT clause does not match any PRIMARY KEY or UNIQUE constraint"。
///
/// 2) 四张 V1 建了就没人用过的空表：`providers`（音源统一走设置里的 source
///    配置）、`themes`（外观跟随 config）、`search_history`（搜索历史没做）、
///    `stat_queue`（统计直接落 play_stats）。它们只会让人误以为有数据可查。
const V16: &str = r#"
CREATE TABLE liked_playlists_v16 (
  id          TEXT PRIMARY KEY,
  uid         INTEGER NOT NULL,
  pid         TEXT NOT NULL,
  platform    TEXT NOT NULL,
  name        TEXT NOT NULL,
  pic_url     TEXT,
  is_import   INTEGER DEFAULT 0,
  deleted_at  INTEGER,
  updated_seq INTEGER NOT NULL DEFAULT 0,
  updated_at  INTEGER,
  created_at  INTEGER NOT NULL,
  UNIQUE(uid, platform, pid)
);
INSERT INTO liked_playlists_v16
  (id, uid, pid, platform, name, pic_url, is_import, deleted_at, updated_seq, updated_at, created_at)
SELECT id, uid, pid, platform, name, pic_url, is_import, deleted_at, updated_seq, updated_at, created_at
  FROM liked_playlists;
DROP TABLE liked_playlists;
ALTER TABLE liked_playlists_v16 RENAME TO liked_playlists;
CREATE INDEX IF NOT EXISTS idx_liked_playlists_uid_seq ON liked_playlists(uid, updated_seq);
CREATE INDEX IF NOT EXISTS idx_liked_playlists_time ON liked_playlists(created_at DESC);

DROP TABLE IF EXISTS providers;
DROP TABLE IF EXISTS themes;
DROP TABLE IF EXISTS search_history;
DROP TABLE IF EXISTS stat_queue;
"#;

/// CUE children share a physical file; identity remains the tracks primary key.
/// Intervals are nullable so existing whole-file and online tracks are unchanged.
const V17: &str = r#"
ALTER TABLE tracks ADD COLUMN start_ms INTEGER CHECK (start_ms IS NULL OR start_ms >= 0);
ALTER TABLE tracks ADD COLUMN end_ms INTEGER CHECK (end_ms IS NULL OR (start_ms IS NOT NULL AND end_ms > start_ms));
ALTER TABLE tracks ADD COLUMN cue_path TEXT;
DROP INDEX IF EXISTS uk_tracks_local_path;
CREATE INDEX IF NOT EXISTS idx_tracks_local_path ON tracks(local_path) WHERE local_path IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_tracks_cue_path ON tracks(cue_path) WHERE cue_path IS NOT NULL;
"#;

/// V18：听歌统计的「按天明细」（对齐 qt-uniappx `stores/listen-stats.ts` 的按天存档）。
///
/// 背景：`play_stats` 只有每首歌的**累计值**，`last_played_at` 只留最后一次的时刻，
/// 历史分布无从还原 —— 报告页因此只能给累计榜，做不出「今天 / 近 7 天 / 近 30 天」
/// 这个口径（移动端 `pages/stats` 有，桌面端一直缺，见 DESIGN §5.3）。
/// 这里另开一张按 `(track_id, day)` 聚合的表，每次结算顺带累加一行，
/// 与 `play_stats` 同一时刻、同一份入参写入，两个口径不会漂移。
///
/// `day` 用 **SQLite 的本地日期**（`date(ts / 1000, 'unixepoch', 'localtime')`）：
/// 时区换算交给 SQLite，Rust 侧不引 chrono，也不用自己处理跨时区 / 夏令时。
/// 「近 N 天」窗口的下界在查询侧用**同一个表达式**推出，读写两侧必然同口径
/// （见 `listen_report.rs` 的 `SOURCE_CTE`）。
///
/// 迁移本身不回填历史：老数据的按天分布没有任何依据（`play_stats` 连每次播放的时刻
/// 都没存），在迁移里编一个分布比留空更不诚实。存量播放改由**报告页首次打开时**
/// 调用 `db::store::seed_play_days` 统一归到「今天」—— 一个诚实的近似值，
/// 且只补差额、天然幂等，不需要额外的持久化标记。设置页的统计说明已写明这个口径。
const V18: &str = r#"
CREATE TABLE play_days (
  track_id        TEXT NOT NULL,
  day             TEXT NOT NULL,
  play_count      INTEGER NOT NULL DEFAULT 0,
  total_played_ms INTEGER NOT NULL DEFAULT 0,
  last_played_at  INTEGER NOT NULL,
  PRIMARY KEY (track_id, day),
  FOREIGN KEY (track_id) REFERENCES tracks(id) ON DELETE CASCADE
);
CREATE INDEX idx_play_days_day ON play_days(day DESC);
"#;

/// V19：本地优先播放——「文件账本」`download_files` 与「孤儿索引」`orphan_files`。
///
/// 背景（DESIGN §7.13 本地优先播放）：下载列表的行会随「清空列表 / 删除任务」
/// 消失，但文件还留在磁盘上；行没了之后 `download_tasks` 再也查不到这首歌
/// 「其实已经有文件」，播放只能回落在线。账本把「哪个身份有哪个文件」从
/// 下载列表的生命周期里解耦出来：
///
/// - `download_files`：键 = 曲目库主键（`platform:music_id`，与 `tracks.id`
///   同口径），值 = 文件绝对路径 + 冗余元数据。下载完成写、文件被删时清、
///   播放前查（身份级命中，零误判）。
/// - `orphan_files`：下载目录里**不属于任何已完成任务**的音频文件（账本
///   上线前就被清掉记录的存量、用户手动拷进来的文件），只有标签元数据
///   没有身份。启动对账时读内嵌标签建索引，播放前按「标题+歌手+时长」
///   严格匹配（元数据级命中，见 `local_first::matcher`）。
///
/// 迁移本身只建表不回填：存量救援（done 任务补进账本、孤儿文件扫描）由
/// 启动对账 `local_first::reconcile` 完成——那是 IO + 标签读取的重活，
/// 放迁移里会把冷启动卡住。
const V19: &str = r#"
CREATE TABLE download_files (
  key         TEXT PRIMARY KEY,
  file_path   TEXT NOT NULL UNIQUE,
  title       TEXT,
  singer      TEXT,
  duration_ms INTEGER,
  size        INTEGER,
  saved_at    INTEGER NOT NULL
);
CREATE INDEX idx_download_files_meta ON download_files(title, singer);

CREATE TABLE orphan_files (
  file_path   TEXT PRIMARY KEY,
  title       TEXT,
  singer      TEXT,
  duration_ms INTEGER,
  size        INTEGER,
  indexed_at  INTEGER NOT NULL
);
CREATE INDEX idx_orphan_files_meta ON orphan_files(title, singer);
"#;

/// V20：评分（A6）与 ReplayGain 静态增益（A1）。
///
/// ## `track_ratings`：为什么单独一张表、键是 `platform:id`
/// 评分是**用户偏好**，和曲目是否还在库里没有关系：本地文件被移走、在线曲目
/// 被清出 `tracks`，用户打的五星不该跟着消失（所以不挂 `REFERENCES tracks(id)`）。
/// 键用 `platform:id` 与 `tracks.id` / `download_files.key` 同一口径 —— 同一首歌
/// 换源后 platform 会变，评分不跨源继承，这一点与收藏的取舍一致（跨源合并只会
/// 制造"我在 QQ 打了五星，WYY 也五星"的假数据）。
///
/// 行数上限是「用户真正打过分的曲目数」，与曲库规模无关，所以不需要额外索引：
/// `rating` 上的索引留给「按星级筛选 / 智能歌单」这类查询。
///
/// ## `tracks.track_gain_db` 等三列：ReplayGain 标签
/// 扫描时从文件标签里读出的**静态增益**（dB）：`track_gain_db` / `track_peak`
/// 来自 `REPLAYGAIN_TRACK_GAIN` / `REPLAYGAIN_TRACK_PEAK`，`album_gain_db` 来自
/// `REPLAYGAIN_ALBUM_GAIN`。NULL = 文件没写增益（绝大多数存量文件），播放时
/// 回落到原有的运行时 RMS 归一（`audio::fx` 的 `loudnorm`），行为与升级前一致。
///
/// 三列都可空，不需要回填：增益只能从文件标签里读，没有标签就没有值；下次扫描
/// （含监听触发的增量扫描）会补齐。
const V20: &str = r#"
CREATE TABLE track_ratings (
  key        TEXT PRIMARY KEY,
  rating     INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX idx_track_ratings_rating ON track_ratings(rating);

ALTER TABLE tracks ADD COLUMN track_gain_db REAL;
ALTER TABLE tracks ADD COLUMN track_peak REAL;
ALTER TABLE tracks ADD COLUMN album_gain_db REAL;
"#;

/// 当前程序支持的最新 schema 版本。
const V27: &str = r#"
ALTER TABLE podcast_episodes ADD COLUMN transcripts_json TEXT NOT NULL DEFAULT '[]';
CREATE TABLE podcast_subtitles (
  episode_id TEXT PRIMARY KEY REFERENCES podcast_episodes(id) ON DELETE CASCADE,
  revision INTEGER NOT NULL,
  document_json TEXT NOT NULL
);
"#;

const V28: &str =
    "ALTER TABLE podcast_episodes ADD COLUMN subtitle_audio_path TEXT NOT NULL DEFAULT '';";

const V29: &str = "ALTER TABLE tracks ADD COLUMN recording_version TEXT;
ALTER TABLE tracks ADD COLUMN isrc TEXT;
ALTER TABLE tracks ADD COLUMN duration_reliable INTEGER;";

const V30: &str = r#"
CREATE TABLE track_styles (
  track_key       TEXT PRIMARY KEY,
  platform        TEXT NOT NULL,
  track_id        TEXT NOT NULL,
  style           TEXT NOT NULL,
  style_label     TEXT NOT NULL,
  candidates_json TEXT,
  bpm             INTEGER NOT NULL DEFAULT 0,
  bpm_source      TEXT,
  bpm_score       REAL,
  confidence      REAL NOT NULL DEFAULT 0.6,
  source          TEXT NOT NULL,
  vocal           TEXT NOT NULL DEFAULT 'unknown',
  vocal_source    TEXT,
  vocal_score     REAL,
  language        TEXT,
  language_source TEXT,
  feature_version TEXT,
  model_id        TEXT,
  model_version   TEXT,
  sample_json     TEXT,
  acoustic_json   TEXT,
  raw_tags_json   TEXT,
  report_id       TEXT,
  updated_at      INTEGER NOT NULL
);
CREATE INDEX idx_track_styles_style ON track_styles(style);

CREATE TABLE recommend_upload_queue (
  item_id      TEXT PRIMARY KEY,
  kind         TEXT NOT NULL,
  account_id   TEXT NOT NULL DEFAULT '',
  platform     TEXT NOT NULL,
  track_id     TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at   INTEGER NOT NULL
);
CREATE INDEX idx_recommend_upload_queue_account_created ON recommend_upload_queue(account_id, created_at);
"#;

const V31: &str = r#"
ALTER TABLE track_styles ADD COLUMN model_attempted_version TEXT;
ALTER TABLE track_styles ADD COLUMN model_attempt_status TEXT;
"#;

const V32: &str = r#"
CREATE TABLE recommend_qualified_track_account (
  platform      TEXT NOT NULL,
  track_id      TEXT NOT NULL,
  account_id    TEXT NOT NULL,
  qualified_at  INTEGER NOT NULL,
  PRIMARY KEY (platform, track_id, account_id)
);
CREATE INDEX idx_recommend_qualified_track_account
  ON recommend_qualified_track_account(platform, track_id);

CREATE TABLE recommend_track_feature_cache (
  platform      TEXT NOT NULL,
  track_id      TEXT NOT NULL,
  report_id     TEXT NOT NULL,
  payload_json  TEXT NOT NULL,
  updated_at    INTEGER NOT NULL,
  PRIMARY KEY (platform, track_id)
);

CREATE TABLE recommend_feature_upload_receipt (
  account_id  TEXT NOT NULL,
  report_id   TEXT NOT NULL,
  PRIMARY KEY (account_id, report_id)
);

INSERT OR IGNORE INTO recommend_qualified_track_account(platform, track_id, account_id, qualified_at)
SELECT json_extract(payload_json, '$.play.platform'),
       json_extract(payload_json, '$.play.trackId'),
       account_id,
       MAX(created_at)
  FROM recommend_upload_queue
 WHERE kind='play'
   AND account_id<>''
   AND json_valid(payload_json)
   AND COALESCE(json_extract(payload_json, '$.play.platform'), '')<>''
   AND COALESCE(json_extract(payload_json, '$.play.trackId'), '')<>''
 GROUP BY json_extract(payload_json, '$.play.platform'),
          json_extract(payload_json, '$.play.trackId'), account_id;
"#;

pub(crate) const CURRENT_VERSION: i64 = 32;

/// 建表 schema_migrations 并把所有未应用版本按序执行。
pub(crate) fn run(conn: &Connection) -> Result<(), rusqlite::Error> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS schema_migrations (
           version INTEGER PRIMARY KEY,
           applied_at INTEGER NOT NULL
         );",
    )?;
    let current: i64 = conn
        .query_row(
            "SELECT COALESCE(MAX(version), 0) FROM schema_migrations",
            [],
            |row| row.get(0),
        )
        .unwrap_or(0);
    for &(version, sql) in MIGRATIONS {
        if version <= current {
            continue;
        }
        conn.execute_batch(&format!(
            "BEGIN;
             {sql}
             INSERT INTO schema_migrations (version, applied_at) VALUES ({version}, strftime('%s','now') * 1000);
             COMMIT;"
        ))?;
        log::info!("[db] 迁移 v{version} 已应用");
    }
    ensure_liked_playlists_columns(conn)?;
    ensure_liked_songs_columns(conn)?;
    bind_liked_songs_to_playlists(conn)?;
    ensure_playlists_pid(conn)?;
    backfill_song_playlist_links(conn)?;
    purge_orphan_likes(conn)?;
    Ok(())
}

/// 存量收藏的多归属关联回填（v6 的收尾工作，一次性）：
/// 把 `liked_songs.pid` 里的主归属搬进关联表。
fn backfill_song_playlist_links(conn: &Connection) -> Result<(), rusqlite::Error> {
    let done = get_setting(conn, "db.songPlaylistLinksBackfilled")?
        .as_deref()
        .map(|v| v == "1")
        .unwrap_or(false);
    if done {
        return Ok(());
    }
    let n = conn.execute(
        "INSERT OR IGNORE INTO liked_song_playlists (song_id, pid, added_at)
         SELECT id, pid, COALESCE(updated_at, strftime('%s','now') * 1000)
           FROM liked_songs
          WHERE deleted_at IS NULL AND pid IS NOT NULL AND pid <> ''",
        [],
    )?;
    set_setting(conn, "db.songPlaylistLinksBackfilled", "1")?;
    if n > 0 {
        log::info!("[db] 收藏归属 {n} 条已回填进多归属关联表");
    }
    Ok(())
}

/// 孤儿收藏清理（v5 的收尾工作，"无归属不加载"）：软删那些
/// pid 找不到歌单（云端卡片或本地自建都没有）或没带 pid 的收藏。
/// 幂等：一次清理后不再产生新的孤儿（新收藏落库前都会查歌单存在）。
fn purge_orphan_likes(conn: &Connection) -> Result<(), rusqlite::Error> {
    let has_pid: bool = conn
        .prepare("PRAGMA table_info(liked_songs)")?
        .query_map([], |r| r.get::<_, String>(1))?
        .collect::<Result<Vec<_>, _>>()?
        .iter()
        .any(|c| c == "pid");
    if !has_pid {
        return Ok(());
    }
    let n = conn.execute(
        "UPDATE liked_songs SET deleted_at = strftime('%s','now') * 1000
          WHERE deleted_at IS NULL
            AND (pid IS NULL OR pid = '')
            AND id NOT IN (SELECT song_id FROM liked_song_playlists)
            AND id NOT IN (SELECT track_id FROM playlist_tracks)",
        [],
    )?;
    if n > 0 {
        log::info!("[db] 清理无归属收藏 {n} 条（歌单不存在或未指定 pid）");
    }
    Ok(())
}

/// 歌单 pid 回填（v4/v5 的收尾工作）。所有步骤幂等，可重复执行：
/// 1. 每个**缺 pid 的自建歌单行**生成一个 UUID v4 回填（默认歌单行已被 v5 删除）；
/// 2. `liked_songs.pid` 的存量按 `playlists.id → pid` 映射迁移
///    （v3 时代里存的是歌单行 id）。
fn ensure_playlists_pid(conn: &Connection) -> Result<(), rusqlite::Error> {
    let has_playlists: bool = conn
        .query_row(
            "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='playlists'",
            [],
            |r| r.get::<_, i64>(0),
        )
        .map(|n| n > 0)
        .unwrap_or(false);
    if !has_playlists {
        return Ok(());
    }
    let has_pid: bool = conn
        .prepare("PRAGMA table_info(playlists)")?
        .query_map([], |r| r.get::<_, String>(1))?
        .collect::<Result<Vec<_>, _>>()?
        .iter()
        .any(|c| c == "pid");
    if !has_pid {
        return Ok(());
    }

    // 1) 逐行补 pid（默认歌单行已被 v5 删除，这里只服务自建歌单）
    let rows: Vec<String> = conn
        .prepare("SELECT id FROM playlists WHERE pid IS NULL OR pid = ''")?
        .query_map([], |r| r.get(0))?
        .collect::<Result<Vec<_>, _>>()?;
    for id in rows {
        let pid = new_uuid_v4();
        conn.execute(
            "UPDATE playlists SET pid = ?1 WHERE id = ?2",
            rusqlite::params![pid, id],
        )?;
    }
    // 老库若之前手工产生过重复，唯一索引兜底（V4 里的 CREATE UNIQUE INDEX 幂等）
    conn.execute_batch("CREATE UNIQUE INDEX IF NOT EXISTS uk_playlists_pid ON playlists(pid);")?;

    // 2) liked_songs.pid 的存量映射：id → pid
    conn.execute_batch(
        "UPDATE liked_songs
            SET pid = (SELECT p.pid FROM playlists p WHERE p.id = liked_songs.pid)
          WHERE pid IN (SELECT id FROM playlists);",
    )?;
    Ok(())
}

/// UUID v4 形态（8-4-4-4-12，32 位随机 + 版本号 4 + 变体位），与
/// qt-uniappx `generateGlobalPid` 同构：本地歌单上送云端的全局唯一 pid 就用它。
pub(crate) fn new_uuid_v4() -> String {
    use std::fmt::Write;
    let mut buf = [0u8; 16];
    fastrand::fill(&mut buf);
    buf[6] = (buf[6] & 0x0f) | 0x40; // version 4
    buf[8] = (buf[8] & 0x3f) | 0x80; // variant 10xx
    let mut out = String::with_capacity(36);
    for (i, b) in buf.iter().enumerate() {
        if matches!(i, 4 | 6 | 8 | 10) {
            out.push('-');
        }
        let _ = write!(out, "{b:02x}");
    }
    out
}

/// 收藏歌曲绑定歌单（v3 的收尾工作）。
///
/// 三步都在**列补齐阶段**做，因为新库跑 v1 时 `liked_songs` 还没有 `pid` 列：
/// 1. 建 `pid` 索引（按歌单取曲目是现在的主查询路径）；
/// 2. 老数据回填：`pid` 为空或历史值 `local` 的一律归到默认歌单 `favorite`；
/// 3. `playlist_tracks` 的存量一次性迁进 `liked_songs`，之后歌单曲目只认 `liked_songs`。
fn bind_liked_songs_to_playlists(conn: &Connection) -> Result<(), rusqlite::Error> {
    let has_pid: bool = conn
        .prepare("PRAGMA table_info(liked_songs)")?
        .query_map([], |r| r.get::<_, String>(1))?
        .collect::<Result<Vec<_>, _>>()?
        .iter()
        .any(|c| c == "pid");
    if !has_pid {
        return Ok(());
    }

    conn.execute_batch("CREATE INDEX IF NOT EXISTS idx_liked_songs_pid ON liked_songs(pid);")?;

    // 存量只迁一次：迁移完 playlist_tracks 就是历史遗留表，
    // 再迁会把用户后来手动移出去的歌又搬回来。
    // 老数据的 pid 归位也只做这一次 —— v5 起无归属的歌不再加载，
    // 每次启动都回填会把孤儿歌反复挂到某个歌单上。
    let migrated = get_setting(conn, "db.playlistTracksMigrated")?
        .as_deref()
        .map(|v| v == "1")
        .unwrap_or(false);
    if migrated {
        return Ok(());
    }

    conn.execute_batch(
        "-- 默认歌单的 pid 一度写作 'favorite'，统一回 'local'
         UPDATE liked_songs SET pid = 'local'
          WHERE pid IS NULL OR pid = '' OR pid = 'favorite';
         UPDATE OR IGNORE playlists SET id = 'local' WHERE id = 'favorite';
         DELETE FROM playlists WHERE id = 'favorite';",
    )?;

    // tracks.id 形如 `<platform>:<sid>`；UNIQUE(uid, platform, sid) 决定
    // 一首歌只能属于一个歌单，重复的直接 IGNORE（先迁进来的那个歌单胜出）。
    let moved = conn.execute_batch(
        "INSERT OR IGNORE INTO liked_songs
             (id, uid, sid, platform, name, singer, album, hash, pid, updated_seq, updated_at, created_at)
         SELECT t.id, 0,
                CASE WHEN instr(t.id, ':') > 0 THEN substr(t.id, instr(t.id, ':') + 1) ELSE t.id END,
                CASE WHEN instr(t.id, ':') > 0 THEN substr(t.id, 1, instr(t.id, ':') - 1) ELSE 'local' END,
                t.title, t.singer, t.album, t.music_id,
                pt.playlist_id, 0, pt.added_at, pt.added_at
           FROM playlist_tracks pt
           JOIN tracks t ON t.id = pt.track_id;",
    );
    match moved {
        Ok(()) => {
            set_setting(conn, "db.playlistTracksMigrated", "1")?;
            let n: i64 = conn
                .query_row("SELECT changes()", [], |r| r.get(0))
                .unwrap_or(0);
            if n > 0 {
                log::info!("[db] playlist_tracks 存量 {n} 条已迁入 liked_songs");
            }
        }
        Err(e) => log::warn!("[db] playlist_tracks 存量迁移失败（不影响启动）: {e}"),
    }
    Ok(())
}

/// liked_songs 补 pid 列：歌曲归属哪个歌单，散装收藏为 'local'（「我喜欢的歌曲」）。
/// 与 liked_playlists 同理 —— 表在 pid 之前就建好了，只能按实际列清单补。
fn ensure_liked_songs_columns(conn: &Connection) -> Result<(), rusqlite::Error> {
    let exists: bool = conn
        .query_row(
            "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='liked_songs'",
            [],
            |r| r.get::<_, i64>(0),
        )
        .map(|n| n > 0)
        .unwrap_or(false);
    if !exists {
        return Ok(());
    }

    let names: Vec<String> = conn
        .prepare("PRAGMA table_info(liked_songs)")?
        .query_map([], |r| r.get::<_, String>(1))?
        .collect::<Result<_, _>>()?;

    if !names.iter().any(|n| n == "pid") {
        conn.execute_batch(
            "ALTER TABLE liked_songs ADD COLUMN pid TEXT NOT NULL DEFAULT 'local';",
        )?;
        log::info!("[db] liked_songs 补上 pid 列");
    }
    Ok(())
}

/// 补齐 liked_playlists 后加的列。
///
/// `CREATE TABLE IF NOT EXISTS` 对**已经存在**的表什么都不做，
/// 而这张表在建表之后又加过列 —— 老库跑 v2 时表已存在、列却没有，
/// 插入就会报 "no column named ..."。只能按实际列清单补。
///
/// v16 起 `play_count` 不再是这张表的列（它从来没被写过，见 `V16`），
/// **不要往里加回来**：那样每次启动都会把刚删掉的列又补上。
fn ensure_liked_playlists_columns(conn: &Connection) -> Result<(), rusqlite::Error> {
    let exists: bool = conn
        .query_row(
            "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='liked_playlists'",
            [],
            |r| r.get::<_, i64>(0),
        )
        .map(|n| n > 0)
        .unwrap_or(false);
    if !exists {
        return Ok(());
    }

    let names: Vec<String> = conn
        .prepare("PRAGMA table_info(liked_playlists)")?
        .query_map([], |r| r.get::<_, String>(1))?
        .collect::<Result<_, _>>()?;

    // 只剩 pic_url 一列要补，所以直接写死而不是循环：循环单元素列表在
    // clippy 里是 single_element_loop（1.99 起默认 warn，-D warnings 直接红）。
    // 真要再加列时再改回列表。
    if !names.iter().any(|n| n == "pic_url") {
        conn.execute_batch("ALTER TABLE liked_playlists ADD COLUMN pic_url TEXT;")?;
        log::info!("[db] liked_playlists 补上 pic_url 列");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn migrations_are_idempotent_and_ordered() {
        let conn = Connection::open_in_memory().unwrap();
        run(&conn).unwrap();
        // 重复执行不报错（幂等）
        run(&conn).unwrap();
        let v: i64 = conn
            .query_row("SELECT MAX(version) FROM schema_migrations", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(v, CURRENT_VERSION);
    }

    #[test]
    fn podcast_v27_preserves_existing_episodes_and_progress() {
        let conn = Connection::open_in_memory().unwrap();
        for &(version, sql) in MIGRATIONS.iter().filter(|(v, _)| *v <= 26) {
            conn.execute_batch(sql)
                .unwrap_or_else(|e| panic!("v{version}: {e}"));
        }
        conn.execute_batch("CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL);
            INSERT INTO schema_migrations VALUES (26, 0);
            INSERT INTO podcast_shows VALUES ('s','https://fixture.test/rss','S','','','',0,0);
            INSERT INTO podcast_episodes VALUES ('e','s','E','','https://fixture.test/e.mp3',600000,0,0,123000,0);").unwrap();
        run(&conn).unwrap();
        run(&conn).unwrap();
        let row: (i64, String) = conn
            .query_row(
                "SELECT position_ms,transcripts_json FROM podcast_episodes WHERE id='e'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!(row, (123000, "[]".into()));
        conn.execute("INSERT INTO podcast_subtitles VALUES ('e',1,'{}')", [])
            .unwrap();
    }

    #[test]
    fn podcast_v28_keeps_saved_subtitles_and_defaults_local_audio_to_empty() {
        let conn = Connection::open_in_memory().unwrap();
        for &(version, sql) in MIGRATIONS.iter().filter(|(v, _)| *v <= 27) {
            conn.execute_batch(sql)
                .unwrap_or_else(|e| panic!("v{version}: {e}"));
        }
        conn.execute_batch("CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL);
            INSERT INTO schema_migrations VALUES (27,0);
            INSERT INTO podcast_shows VALUES ('s','https://fixture.test/rss','S','','','',0,0);
            INSERT INTO podcast_episodes VALUES ('e','s','E','','https://fixture.test/e.mp3',600000,0,0,123000,0,'[]');
            INSERT INTO podcast_subtitles VALUES ('e',2,'{\"revision\":2,\"source\":\"asr\",\"completedChunks\":[0]}');").unwrap();
        run(&conn).unwrap();
        run(&conn).unwrap();
        let row: (i64, String, String) = conn.query_row("SELECT e.position_ms,e.subtitle_audio_path,s.document_json FROM podcast_episodes e JOIN podcast_subtitles s ON s.episode_id=e.id WHERE e.id='e'", [], |r| Ok((r.get(0)?,r.get(1)?,r.get(2)?))).unwrap();
        assert_eq!(row.0, 123000);
        assert_eq!(row.1, "");
        let document: crate::podcast_subtitles::SubtitleDocument =
            serde_json::from_str(&row.2).unwrap();
        assert_eq!(document.revision, 2);
        assert_eq!(document.completed_chunks, vec![0]);
        assert!(document.recognizer.is_empty());
    }

    #[test]
    fn cue_v17_upgrades_existing_local_rows_and_allows_shared_audio_paths() {
        let conn = Connection::open_in_memory().unwrap();
        for &(version, sql) in MIGRATIONS.iter().filter(|(v, _)| *v <= 16) {
            conn.execute_batch(sql)
                .unwrap_or_else(|e| panic!("v{version}: {e}"));
        }
        conn.execute_batch("CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL);
            INSERT INTO schema_migrations VALUES (16, 0);
            INSERT INTO tracks (id,platform,title,singer,album,local_path,created_at,updated_at)
            VALUES ('local:/music/album.wav','local','Album','','','/music/album.wav',0,0);").unwrap();
        run(&conn).unwrap();
        run(&conn).unwrap();
        let original: (Option<i64>, Option<i64>) = conn
            .query_row(
                "SELECT start_ms,end_ms FROM tracks WHERE id='local:/music/album.wav'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!(original, (None, None));
        conn.execute_batch("INSERT INTO tracks
            (id,platform,title,singer,album,local_path,start_ms,end_ms,cue_path,created_at,updated_at)
            VALUES ('local:/music/album.wav#cue:1','local','One','','','/music/album.wav',0,5000,'/music/album.cue',0,0),
                   ('local:/music/album.wav#cue:2','local','Two','','','/music/album.wav',5000,12000,'/music/album.cue',0,0);").unwrap();
        let shared: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM tracks WHERE local_path='/music/album.wav'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(shared, 3);
        assert!(conn
            .execute(
                "UPDATE tracks SET end_ms=0 WHERE id='local:/music/album.wav#cue:1'",
                []
            )
            .is_err());
        assert!(conn
            .execute(
                "UPDATE tracks SET start_ms=-1 WHERE id='local:/music/album.wav#cue:1'",
                []
            )
            .is_err());
    }

    /// V11：酷狗 hash 大小写重复行的合并（含引用重定向与主键冲突场景）
    #[test]
    fn v11_merges_case_variant_kg_tracks() {
        let conn = Connection::open_in_memory().unwrap();
        run(&conn).unwrap();
        let lower = "kg:37a8f50a9ec3b267c3cc6bec633d9c4a";
        let upper = "kg:37A8F50A9EC3B267C3CC6BEC633D9C4A";
        let now = 1_700_000_000_000i64;
        for id in [lower, upper] {
            conn.execute(
                "INSERT INTO tracks (id, platform, title, singer, album, created_at, updated_at)
                 VALUES (?1, 'kg', '青花瓷', '周杰伦', '', ?2, ?2)",
                rusqlite::params![id, now],
            )
            .unwrap();
        }
        // 引用：一条历史挂在小写行、一条队列挂在小写行、播放统计两行都有（撞主键场景）
        conn.execute(
            "INSERT INTO play_history (id, track_id, played_at, played_duration_ms, completed)
             VALUES ('h1', ?1, ?2, 1000, 0)",
            rusqlite::params![lower, now],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO play_queue (position, track_id) VALUES (0, ?1)",
            rusqlite::params![lower],
        )
        .unwrap();
        for id in [lower, upper] {
            conn.execute(
                "INSERT INTO play_stats (track_id, play_count, last_played_at, total_played_ms)
                 VALUES (?1, 3, ?2, 9000)",
                rusqlite::params![id, now],
            )
            .unwrap();
        }
        conn.execute_batch(&format!(
            "BEGIN;
{V11}
COMMIT;"
        ))
        .unwrap();

        // 只剩大写那一条；引用全部改指过去，历史/队列没被级联删掉
        let n: i64 = conn
            .query_row("SELECT COUNT(*) FROM tracks WHERE platform='kg'", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(n, 1);
        let hist: String = conn
            .query_row("SELECT track_id FROM play_history WHERE id='h1'", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(hist, upper);
        let queued: String = conn
            .query_row(
                "SELECT track_id FROM play_queue WHERE position=0",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(queued, upper);
        let stats: i64 = conn
            .query_row("SELECT COUNT(*) FROM play_stats", [], |r| r.get(0))
            .unwrap();
        assert_eq!(stats, 1);

        // 幂等：再跑一次不报错、结果不变
        conn.execute_batch(&format!(
            "BEGIN;
{V11}
COMMIT;"
        ))
        .unwrap();
        let n2: i64 = conn
            .query_row("SELECT COUNT(*) FROM tracks WHERE platform='kg'", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(n2, 1);
    }

    /// V11 第二步：只有小写形态、没有大写孪生的行也要连引用一起改成大写
    /// （父行改 id 会即时触发外键校验，必须靠 defer_foreign_keys 推迟到 COMMIT）
    #[test]
    fn v11_uppercases_lone_kg_ids_with_references() {
        let conn = Connection::open_in_memory().unwrap();
        run(&conn).unwrap();
        let lower = "kg:16c8ab298231370293d16bcf9e5ff9b6";
        let upper = "kg:16C8AB298231370293D16BCF9E5FF9B6";
        let now = 1_700_000_000_000i64;
        conn.execute(
            "INSERT INTO tracks (id, platform, title, singer, album, created_at, updated_at)
             VALUES (?1, 'kg', '测试', '歌手', '', ?2, ?2)",
            rusqlite::params![lower, now],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO play_history (id, track_id, played_at, played_duration_ms, completed)
             VALUES ('h1', ?1, ?2, 1000, 0)",
            rusqlite::params![lower, now],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO play_stats (track_id, play_count, last_played_at, total_played_ms)
             VALUES (?1, 1, ?2, 100)",
            rusqlite::params![lower, now],
        )
        .unwrap();
        conn.execute_batch(&format!(
            "BEGIN;
{V11}
COMMIT;"
        ))
        .unwrap();

        let track_id: String = conn
            .query_row("SELECT id FROM tracks WHERE platform='kg'", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(track_id, upper);
        let hist: String = conn
            .query_row("SELECT track_id FROM play_history WHERE id='h1'", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(hist, upper);
        let stat: String = conn
            .query_row("SELECT track_id FROM play_stats", [], |r| r.get(0))
            .unwrap();
        assert_eq!(stat, upper);
    }

    /// 跑完全部迁移后，程序用到的表都得在。
    /// （v16 删掉的那四张空表不在清单里，它们的「不存在」由 v16 那个测试断言。）
    #[test]
    fn v1_contains_all_tables() {
        let conn = Connection::open_in_memory().unwrap();
        run(&conn).unwrap();
        let mut stmt = conn
            .prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
            .unwrap();
        let names: Vec<String> = stmt
            .query_map([], |r| r.get(0))
            .unwrap()
            .filter_map(|r| r.ok())
            .collect();
        for table in [
            "tracks",
            "playlists",
            "playlist_tracks",
            "liked_songs",
            "liked_playlists",
            "play_history",
            "play_stats",
            "play_days",
            "download_tasks",
            "scan_dirs",
            "pending_like_ops",
            "like_sync_state",
            "settings",
            "schema_migrations",
            "lyrics",
            "lyric_settings",
            "play_queue",
            "dislike_rules",
        ] {
            assert!(names.iter().any(|n| n == table), "缺少表 {table}");
        }
    }

    /// v16：删掉从来没写过的 `liked_playlists.play_count`（整表重建）＋ 四张零引用空表。
    ///
    /// 重建表最容易踩的坑是把 `UNIQUE(uid, platform, pid)` 一起丢掉 —— 丢了以后
    /// `add_liked_playlist` 的 `ON CONFLICT(uid, platform, pid)` 会在运行时直接报
    /// "ON CONFLICT clause does not match any PRIMARY KEY or UNIQUE constraint"，
    /// 表现是收藏歌单整个失效。所以这里真的收藏两次验一下。
    #[test]
    fn v16_drops_dead_column_and_tables_without_losing_conflict_target() {
        let conn = Connection::open_in_memory().unwrap();
        run(&conn).unwrap();

        let cols: Vec<String> = conn
            .prepare("PRAGMA table_info(liked_playlists)")
            .unwrap()
            .query_map([], |r| r.get::<_, String>(1))
            .unwrap()
            .filter_map(|r| r.ok())
            .collect();
        assert!(
            !cols.iter().any(|c| c == "play_count"),
            "play_count 应被删掉：{cols:?}"
        );
        for kept in [
            "id",
            "uid",
            "pid",
            "platform",
            "name",
            "pic_url",
            "is_import",
            "deleted_at",
            "updated_seq",
            "updated_at",
            "created_at",
        ] {
            assert!(
                cols.iter().any(|c| c == kept),
                "重建后丢了列 {kept}：{cols:?}"
            );
        }

        let tables: Vec<String> = conn
            .prepare("SELECT name FROM sqlite_master WHERE type='table'")
            .unwrap()
            .query_map([], |r| r.get::<_, String>(0))
            .unwrap()
            .filter_map(|r| r.ok())
            .collect();
        for dead in ["providers", "themes", "search_history", "stat_queue"] {
            assert!(!tables.iter().any(|t| t == dead), "死表 {dead} 应被清掉");
        }

        // v1 建的 uid_seq 与 v2 建的 time 都要重建（DROP TABLE 会连索引一起带走）
        let idx: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE type='index' AND name IN
                   ('idx_liked_playlists_uid_seq', 'idx_liked_playlists_time')",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(idx, 2, "重建后两个索引都应在");

        // UNIQUE 冲突目标还在：同一歌单收藏两次 → 走 UPDATE，只留一行
        crate::db::store::add_liked_playlist(&conn, "wyy", "p1", "第一次", None, "").unwrap();
        crate::db::store::add_liked_playlist(&conn, "wyy", "p1", "改名了", Some("http://c"), "")
            .unwrap();
        let rows: i64 = conn
            .query_row("SELECT COUNT(*) FROM liked_playlists", [], |r| r.get(0))
            .unwrap();
        assert_eq!(rows, 1, "重复收藏应命中 UNIQUE 冲突走 UPDATE");
        let (name, pic): (String, String) = conn
            .query_row("SELECT name, pic_url FROM liked_playlists", [], |r| {
                Ok((r.get(0)?, r.get(1)?))
            })
            .unwrap();
        assert_eq!((name.as_str(), pic.as_str()), ("改名了", "http://c"));

        // 重建是搬数据不是清库，而且「老库有没有 play_count」两种形态都得能升上来：
        // 只跑到 v1 的库没有这列（补列在 run() 末尾、晚于迁移），升级过的库有。
        for with_dead_column in [false, true] {
            let old = Connection::open_in_memory().unwrap();
            for &(version, sql) in MIGRATIONS {
                if version <= 15 {
                    old.execute_batch(sql).unwrap();
                }
            }
            if with_dead_column {
                old.execute_batch("ALTER TABLE liked_playlists ADD COLUMN play_count TEXT;")
                    .unwrap();
            }
            old.execute(
                "INSERT INTO liked_playlists
                   (id, uid, pid, platform, name, pic_url, is_import, deleted_at,
                    updated_seq, updated_at, created_at)
                 VALUES ('wyy:p9', 0, 'p9', 'wyy', '旧收藏', 'http://old', 0, NULL, 0, ?1, ?1)",
                rusqlite::params![1_700_000_000_000i64],
            )
            .unwrap();

            old.execute_batch(V16).unwrap();

            let kept: (String, String) = old
                .query_row(
                    "SELECT name, pic_url FROM liked_playlists WHERE id='wyy:p9'",
                    [],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .unwrap();
            assert_eq!(
                (kept.0.as_str(), kept.1.as_str()),
                ("旧收藏", "http://old"),
                "play_count 存在={with_dead_column}：重建把老数据搬丢了"
            );
            let total: i64 = old
                .query_row("SELECT COUNT(*) FROM liked_playlists", [], |r| r.get(0))
                .unwrap();
            assert_eq!(total, 1);
            let left: Vec<String> = old
                .prepare("PRAGMA table_info(liked_playlists)")
                .unwrap()
                .query_map([], |r| r.get::<_, String>(1))
                .unwrap()
                .filter_map(|r| r.ok())
                .collect();
            assert!(
                !left.iter().any(|c| c == "play_count"),
                "play_count 存在={with_dead_column}：升级后这列应该没了"
            );
        }
    }
}
