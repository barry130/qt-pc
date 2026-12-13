/**
 * 源 ID。**清单由数据包注册表声明**（`__qtEntries.sourceRegistry()` →
 * stores/sourceRegistry.ts），本端不内置音源列表；`"local"` 是保留值（本地
 * 曲库，不走在线接口，由宿主硬编码实现）。
 *
 * 2026-10 全开放：Rust 侧 `provider::types::SourceId` 已是开放字符串
 * （`#[serde(transparent)]` newtype，只要求非空且不含 `:`——因为库表主键是
 * `platform:id`）。**新增在线音源只需数据包在 registry.ts 加一行**，两端
 * 宿主即刻可搜、可播、可收藏，无需发版；下线某源只需数据包不再声明，
 * UI 随之消失（存量收藏/歌单里的孤儿行由 db/store/tracks.rs 静默跳过）。
 */
export type SourceId = string;

/**
 * 音质 id。档位清单同样由数据包注册表声明；可播值由 Rust 侧开放接受
 * （`Quality` 同为新type 字符串，非空即合法），判定口径见 lib/quality.ts
 * 的 isQuality —— 那里只做形状校验，不再持有白名单。
 */
export type Quality = string;

export type PlaybackStatus =
  | "stopped"
  | "loading"
  | "buffering"
  | "playing"
  | "paused"
  | "error";

/** 对齐 Rust `Track`（serde rename_all = "camelCase"） */
export interface Track {
  id: string;
  platform: SourceId;
  title: string;
  singer: string;
  album: string;
  picUrl: string;
  /** 秒（移动端同口径） */
  duration: number;
  musicId?: string | null;
  version?: string;
  isrc?: string;
  durationReliable?: boolean;
  /** 本地曲目：文件大小（字节）；在线曲目无。供本地库按大小排序 */
  fileSize?: number | null;
  /** 本地曲目：文件修改时间（秒）；在线曲目无。供本地库按修改时间排序 */
  mtime?: number | null;
  /** 本地曲目：Rust 扫描器记录的小写容器扩展名；在线曲目无。 */
  format?: string | null;
  /** CUE 分轨在原始文件中的起点/终点（毫秒）；普通歌曲为空。 */
  startMs?: number | null;
  endMs?: number | null;
}

/** 由本机收藏和收听记录生成，不依赖在线推荐服务。 */
export interface LocalMixSummary {
  key: string;
  title: string;
  subtitle: string;
  coverUrls: string[];
}

/** 播放历史条目，对齐 Rust `HistoryItem`（serde rename_all = "camelCase"，DESIGN §5.3） */
export interface HistoryItem {
  track: Track;
  /** 播放时间，Unix 毫秒 */
  playedAt: number;
}

/** 下载任务，对齐 Rust `DownloadTask`（DESIGN §5.3） */
export interface DownloadTask {
  id: string;
  track: Track;
  /** **请求**档位：用户点下载时选的 */
  quality: Quality;
  /**
   * **实测**档位：取址时按「实测字节 ÷ 时长」重标的结果（只降不升）。
   * `null` = 这次没测出来，显示时退回 `quality`。
   */
  actualQuality?: Quality | null;
  /** pending / downloading / paused / done / failed / canceled */
  status: "pending" | "downloading" | "paused" | "done" | "failed" | "canceled";
  /** 0 ~ 1 */
  progress: number;
  filePath: string | null;
  fileSize: number | null;
  error: string | null;
  /** 断点续传的临时文件路径（`.part`） */
  partPath?: string | null;
  /** 服务端声明的总字节数（写完后校验用） */
  totalBytes?: number | null;
  createdAt: number;
  updatedAt: number;
}

/** Astral 会话的只读安全视图，对齐 Rust `SessionStatus`；凭据不进入 WebView。 */
export interface AuthSession {
  /** 过期时间，Unix 毫秒 */
  expiresAt: number;
  /** 系统安全仓库可用时持久化，否则仅在本次进程内有效。 */
  persistence: "secure" | "memory-only";
}

/** 听歌统计概览，对齐 Rust `PlayOverview`（DESIGN §5.3） */
export interface PlayOverview {
  /** 有效播放次数：播完，或听满曲目一半且不少于 30 秒 */
  totalPlays: number;
  /** 真实累计收听时长（毫秒；暂停与拖动跳过的不算） */
  totalMs: number;
  /** 有统计的曲目数，不是总播放次数 */
  trackCount: number;
  /** 其中完整听完的次数（≤ totalPlays） */
  finishedPlays: number;
  lastPlayedAt: number | null;
  /**
   * 有记录的本地自然日天数（去重，全零的一天不算）。
   * 只统计 V18 起写入 `play_days` 的播放，老库升级前的历史次数不反推。
   */
  activeDays: number;
}

/** 单曲统计，对齐 Rust `PlayStatItem` */
export interface PlayStatItem {
  track: Track;
  playCount: number;
  lastPlayedAt: number;
  totalPlayedMs: number;
}

/** 歌手统计，对齐 Rust `SingerStat` */
export interface SingerStat {
  singer: string;
  /** 该歌手统计里出现过的一个音源（分组只按歌手名，音源取其一） */
  platform: string;
  playCount: number;
}

/** 听歌报告明细查询的分组维度 */
export type ListenReportKind = "tracks" | "singers" | "sources";
/** 听歌报告明细排序方式 */
export type ListenReportOrder = "count" | "duration";

export interface ListenReportQuery {
  kind: ListenReportKind;
  order: ListenReportOrder;
  offset: number;
  limit: number;
  singer?: string | null;
  platform?: string | null;
  /**
   * 只看最近 N 天（1 = 今天、7、30）；省略 = 全部累计。
   * 带上它时明细读按天明细表，分组与排序口径和累计榜一致。
   */
  days?: number | null;
}

/** 日榜查询：窗口天数 + 分组维度 + 排行条数（一次只取前 N 条，不分页） */
export interface ListenDayReportQuery {
  kind: ListenReportKind;
  order: ListenReportOrder;
  /** 窗口天数：1 = 今天、7 = 近 7 天、30 = 近 30 天 */
  days: number;
  /** 排行条数 */
  limit: number;
}

/** 窗口内某一天的汇总；没有记录的日子也会出现，值为 0（趋势轴因此不会缺格） */
export interface ListenDayPoint {
  /** 本地自然日 `YYYY-MM-DD` */
  day: string;
  playCount: number;
  totalPlayedMs: number;
}

/** 日榜一次性汇总：逐日趋势 + 窗口总量 + 前 N 条排行 */
export interface ListenDayReport {
  /** 窗口内逐日汇总，升序 */
  daily: ListenDayPoint[];
  /** 窗口内有记录的天数 */
  activeDays: number;
  /** 窗口内总有效播放次数（不受 limit 截断） */
  totalPlays: number;
  /** 窗口内总实际收听时长（毫秒） */
  totalPlayedMs: number;
  /** 窗口内去重曲目数 */
  trackCount: number;
  /** 排行前 limit 条，口径与 `days` 窗口下的 listenReport 明细一致 */
  items: ListenReportEntry[];
}

/** 听歌报告的聚合明细；歌手/音源分组没有单一曲目，因此 track 为 null */
export interface ListenReportEntry {
  id: string;
  name: string;
  platform: string;
  playCount: number;
  totalPlayedMs: number;
  trackCount: number;
  lastPlayedAt: number;
  track: Track | null;
}

export interface ListenReportPage {
  items: ListenReportEntry[];
  total: number;
}

/** 我的歌单摘要，对齐 Rust `PlaylistSummary`（DESIGN §5.3） */
export interface MyPlaylistSummary {
  id: string;
  /**
   * 歌单的永久全局唯一标识（UUID，创建后不再变化）：
   * 收藏歌曲 / 查询歌单 / 删除歌单 / 上送云端登记全按它走。
   * 在线歌单的 pid 就是收藏时的歌单 id。
   */
  pid: string;
  name: string;
  /**
   * 来源：`local` 是本地自建歌单，其余（qq / wyy / kw / kg）是在线收藏的歌单。
   * 两类共存于「我的歌单」，但可做的操作不同：在线歌单不能重命名，
   * 「移除」的语义是取消收藏而不是删除。
   */
  platform: string;
  /** 封面。在线歌单是音源 URL，本地歌单是本地路径（可能为空） */
  picUrl: string;
  /** 歌单内曲目数。在线歌单曲目不落本地，恒为 0 */
  trackCount: number;
  createdAt: number;
  updatedAt: number;
  /** 是否本地自建（可改名/删除）；false = 云端同步卡片（「移除」= 取消收藏） */
  isLocal: boolean;
  /** 是否智能歌单（A5）：曲目按规则现算，不存成员，不能手动增删 */
  isSmart?: boolean;
}

/** 智能歌单的一条规则，对齐 Rust `SmartRule`（A5，对照分析文档 §4.5） */
export interface SmartRule {
  /**
   * 字段：
   * - 文本：`title` / `singer` / `album` / `genre` / `format`
   * - 数字：`year` / `bitrate`（kbps）/ `duration`（秒）/ `playCount` / `rating`
   * - 天数：`lastPlayed` / `added`
   * - 布尔：`liked`
   */
  field: string;
  /**
   * 运算符，按字段类型取：
   * - 文本：`contains` / `not_contains` / `is` / `is_not`
   * - 数字：`gte` / `lte` / `eq`
   * - 天数：`within`（最近 N 天内）/ `older_than`（超过 N 天）
   * - 布尔：`is`（值 `true` / `false`）
   */
  op: string;
  /** 值一律按字符串传，后端按字段类型解析；解析不了就忽略这条规则 */
  value: string;
}

/** 智能歌单规则集合：一层 AND / OR，不做嵌套 */
export interface SmartRules {
  /** true = 所有条件都满足（AND）；false = 满足任意一条（OR） */
  matchAll: boolean;
  rules: SmartRule[];
}

/** 智能歌单元信息，对齐 Rust `SmartPlaylistMeta` */
export interface SmartPlaylistMeta {
  pid: string;
  name: string;
  rules: SmartRules;
  /** 最多返回多少首；null = 不限 */
  limit: number | null;
  /** 排序键：added_desc / added_asc / title / singer / album / play_count / last_played / rating / random */
  sort: string;
  updatedAt: number;
}

/** 对齐 Rust `PlayUrl` */
export interface PlayUrl {
  url: string;
  quality: Quality;
  /** epoch ms */
  fetchedAt: number;
  /** epoch ms，= fetchedAt + 10min */
  expiresAt: number;
}

/**
 * 对齐 Rust `Lyric`（Rust 侧是 commands.rs 里的临时结构，字段同名 camelCase）。
 *
 * 2026-10-06 追加两个**可选**面（与音源包契约 `ContractLyric` 同构）：
 * - `wordByWord`：逐字歌词（QRC 行内格式 `[行起点ms,行时长ms]词(词起点ms,词时长ms)…`，
 *   词起点相对行首）。有它播放页就逐字染色（卡拉 OK），没有就按整行高亮——纯装饰，
 *   取不到绝不影响普通歌词显示。
 * - `romanization`：罗马音 / 假名注音，普通 LRC 格式。日文歌才有，中文歌恒空串。
 */
export interface Lyric {
  lrc: string;
  translation: string;
  /** 逐字歌词；无则空串 */
  wordByWord?: string;
  /** 罗马音歌词；无则空串 */
  romanization?: string;
}

/** 对齐 Rust `db::store::LyricRecord`：落库的歌词正文，多带一个来源音源 */
export interface LyricRecord extends Lyric {
  /** 取词时的音源（换源兜底后是目标源） */
  source: string;
  /**
   * 是不是用户在播放页「搜索歌词」手动挑的（V13 起）。
   * true 时取词链路直接回读它、不打源站 —— 否则联网重取会拿回源站那份错词，
   * 用户等于白换（桌面歌词窗口独立取词，表现就是「播放页换了、桌面歌词没换」）。
   */
  manual?: boolean;
}

// ---------- 不喜欢列表（对齐 Rust `db::store::DislikeRule`） ----------

/** 屏蔽粒度：`song` = 这一首，`singer` = 这个人的所有歌 */
export type DislikeKind = "song" | "singer";

/**
 * 一条屏蔽规则。
 *
 * `name` / `singer` 是 Rust 侧归一化后的**匹配键**（全角折叠 + 去标点），
 * `nameRaw` / `singerRaw` 才是用户当初看到的那串字 —— 设置页要回显后者。
 */
export interface DislikeRule {
  id: number;
  kind: DislikeKind;
  /** 归一化后的歌名 / 歌手名（`singer` 类型的规则用 name 存歌手词） */
  name: string;
  nameRaw: string;
  singer: string;
  singerRaw: string;
  createdAt: number;
}

// ---------- 发现类统一模型（DESIGN §6.6） ----------

/** 歌单广场分类；group 为音源侧分组名（如 wyy 的“语种/风格/场景”），无分组时为 null */
export interface PlaylistCategory {
  id: string;
  name: string;
  group: string | null;
}

/** 歌单（广场卡片 / 详情）。playCount 是音源已格式化的字符串（如 "1.2万"） */
export interface Playlist {
  id: string;
  platform: SourceId;
  name: string;
  picUrl: string;
  playCount: string;
  description: string | null;
  /** 仅详情接口填充 */
  tracks?: Track[];
  complete?: boolean;
}

/** 歌手（搜索歌手结果） */
export interface Artist {
  id: string;
  platform: SourceId;
  name: string;
  picUrl: string;
}

/** 专辑（搜索专辑结果） */
export interface Album {
  id: string;
  platform: SourceId;
  name: string;
  artist: string;
  picUrl: string;
}

/** 榜单（排行榜列表项） */
export interface Chart {
  id: string;
  platform: SourceId;
  name: string;
  picUrl: string;
  description: string | null;
  contentType?: "music" | "programs";
}

/** QQ 有声榜中的节目容器 */
export interface AudioProgram {
  id: string;
  platform: SourceId;
  name: string;
  artist: string;
  picUrl: string;
  description: string | null;
  chapterCount: number;
}

/** 原生已提交播放动作的目标；代次与跨源身份共同约束后续 seek/pause。 */
export interface PlayTarget {
  generation: number;
  platform: Track["platform"];
  id: string;
}

/** 原生引擎的队列提交回执；接受空目标和拒绝旧动作不是同一件事。 */
export interface QueueCommitReply {
  applied: boolean;
  target: PlayTarget | null;
  /** Applied structural queue ownership; omitted by legacy/rejected receipts. */
  queueRevision?: number;
}

/** 对齐 Rust `PlaybackState`（DESIGN §7.2 全量快照） */
export interface PlaybackState {
  restoredQueueRevision?: number;
  cast?: DlnaCastState | null;
  trackId: string | null;
  /** 实际已挂载且仍受当前原生代次授权的目标；Loading 不代表已挂载。
   * 原生新快照始终携带该字段，可选仅兼容旧快照/测试替身。 */
  playTarget?: PlayTarget | null;
  sourceId: SourceId | null;
  status: PlaybackStatus;
  positionMs: number;
  durationMs: number;
  bufferedMs: number;
  streamCacheComplete?: boolean | null;
  volume: number;
  muted: boolean;
  playMode: "listLoop" | "oneLoop" | "random";
  quality: Quality;
  queueIndex: number | null;
  queueLen: number;
  isLocal: boolean;
  urlFetchedAt: number | null;
  /** 当前实际播放地址（在线曲目才有）。换源兜底后指向目标源，歌词按它换源取词 */
  playUrl: string | null;
  error: string | null;
  /** 当前睡眠定时请求的毫秒数；null = 未定时。倒计时使用 sleepTimerEndAtMs。 */
  sleepTimerMs: number | null;
  /** Engine display deadline. Optional for older persisted/test snapshots. */
  sleepTimerEndAtMs?: number | null;
  /** 睡眠定时为「播完当前曲目后停止」模式 */
  sleepAfterTrack: boolean;
  /** 播放倍速（1.0 = 原速；进度/seek 均为内容时间域，与倍速无关） */
  speed: number;
  /** 当前曲目（Rust 侧冗余携带，前端渲染播放条直接用） */
  track: Track | null;
  /** 当前音频输出设备名（设置页显示用） */
  outputDevice: string;
  /** 本次实际播放码率（kbps，按流的真实字节数 ÷ 时长算）；null = 没测出来（流式 /
   *  无 Content-Length / 本地文件取不到），此时不显示码率而不是显示 0 */
  bitrateKbps: number | null;
}

export interface DlnaCapabilities {
  seek: boolean;
  volume: boolean;
  pause: boolean;
}

export interface DlnaDevice {
  id: string;
  name: string;
  capabilities: DlnaCapabilities;
}

export interface DlnaCastState {
  sessionId: number;
  generation: number;
  deviceId: string;
  deviceName: string;
  capabilities: DlnaCapabilities;
}

/** position-changed 事件负载 */
export interface PositionChanged {
  positionMs: number;
  durationMs: number;
  bufferedMs: number;
  /** 发送时刻单调时钟（原点 = 引擎启动），前端插值以本地接收时刻为基准，此字段用于漂移检测 */
  monotonicMs: number;
}

/** audio-error 事件负载 */
export interface AudioError {
  trackId: string | null;
  kind: string;
  message: string;
  /**
   * 本次失败只是环境问题（弱网 / 引擎卡），不是「这首歌坏了」。
   * 引擎据此不把曲目拉黑、不计入连续失败熔断（见 audio/engine.rs 的
   * `dispatch_load_failed`）。老版本后端不带这个字段，故可选。
   */
  stalled?: boolean;
}

/** queue-changed 事件负载 */
export interface QueueChanged {
  tracks: Track[];
  index: number | null;
}

export type { AccountFmSelection, AccountFmOption, AccountFmModeOption, AccountFmOptions } from "@/source-scripts/qt-contract/contract";

/** 数据包注册表声明的音源：展示名/短名/色值，数组顺序即 UI 展示顺序 */
export interface RegistrySource {
  id: string;
  name: string;
  short: string;
  color: string;
  /**
   * 能力自述（包侧 platforms/*.ts 声明，宿主不再硬编码源 id）：
   * latest() 的 offset 参数是否有分页语义（决定「最新音乐」是否透传 offset）。
   * 旧版数据包不下发该字段，读取处按 false 兜底。
   */
  latestUsesOffset?: boolean;
  /**
   * 能力自述：搜索类接口的每页条数上限。上游对超限请求的处理各不相同
   * （qq 要 100 会返回 0 条、酷狗恒给 30），宿主按此收敛每页条数，
   * 「满页 = 还有下一页」的推断才成立。旧版包不下发时按 50 兜底。
   */
  searchPageMax?: number;
  /**
   * 功能面自述（v4 契约起随 sourceRegistry 下发，包侧 registry.ts 的
   * SourceFeatures）：该源有没有排行榜 / 歌单载体 / 歌手页 / 专辑 / 新歌流。
   * 宿主据此显隐对应入口/区块/页签（stores/sourceRegistry.ts 的 useSourceSupports）。
   * 旧版包不下发时读取处按「支持」兜底——展示门控的保守方向是不隐藏，
   * 错误地隐藏入口比多显示一个空区块伤害大。
   */
  features?: {
    charts?: boolean;
    playlists?: boolean;
    artist?: boolean;
    album?: boolean;
    latest?: boolean;
  };
  /**
   * 该源播放/下载可用的音质档位（v5 契约；QUALITIES 的子集，按高到低排）。
   * 宿主据此收敛音质选项：声明里没有的档位不展示（如 B 站音频流没有真
   * 无损——flac 档只是最高档 AAC，就不展示 flac）。未声明（旧包）= 全部档位。
   */
  qualities?: string[];
  /** Account-specific upstream recommendations. Missing/false means unsupported (old packs). */
  accountRecommendations?: { daily?: boolean; fm?: boolean };
  accountFmOptions?: import("@/source-scripts/qt-contract/contract").AccountFmOptions;
  /** 歌单广场排序选项（v5 契约；id 原样透传给 recommendations；空 = 不支持） */
  playlistSorts?: { id: string; name: string }[];
  /**
   * 账号登录能力自述（v9 契约）：该源支不支持登录、用什么方式
   * （qrcode = 官方扫码；cookie = 手动导入 Cookie）。宿主据此显隐
   * 「音源平台管理」页（侧边栏，/source-accounts）里该源的登录入口；未声明（旧包）= 不支持，
   * 整个账号区块只显示已存账号的退出入口。domains 是凭据注入的域名范围，
   * 纯展示用途（真正的注入表在数据包内）。
   */
  auth?: {
    dailyCheckIn?: boolean;
    methods: string[];
    domains: string[];
    /**
     * 官方前置线路支持的音质档（v11 契约；按低到高排）。id = 官方 level 同名
     * （请求即发该 level），name = 官方展示名（标准/极高/无损/高解析度无损/
     * 高清臻音/超清母带），min = 拿到该档的最低会员档（none/vip/svip）。
     * 声明了 = 该源播放面登录态生效时，音质选择整体切换到这份官方清单并按
     * 账号会员档过滤（useSourceQualities / clampQualityForPlatform /
     * quality-fallback 三处消费点同步切换）；未声明（旧包/无官方线路的源）
     * = 登录与否都按普通档位子集展示。
     */
    officialQualities?: SourceOfficialQuality[];
    /**
     * 扫码提示文案（v16 契约；数据包 auth 自述下发）：该源二维码用哪个 App
     * 扫——QQ 的 ptlogin 通道只能用手机 QQ「扫一扫」（不是 QQ 音乐 App）。
     * 缺省 = 通用文案。
     */
    qrHint?: string;
    /**
     * 网页登录（v17 契约；数据包 auth 自述下发）：宿主内嵌 WebView 打开
     * url（官方登录页），用户走官方方式登录，宿主轮询 captureUrls（缺省回退
     * 按 domains 拼 https://{domain}/）读 Cookie（含 httpOnly，走 Rust
     * source_web_login_capture），命中任一 cookieMarkers 就走
     * authImportCookie 校验并入库（校验才是权威，marker 只决定何时开始试）。
     * 未声明（旧包）= 不显示网页登录入口。
     */
    webLogin?: { url: string; cookieMarkers: string[]; note?: string; captureUrls?: string[] };
  };
}

/** 官方线路的单个音质档（v11 契约；数据包 officialQualities 下发的条目） */
export interface SourceOfficialQuality {
  id: string;
  name: string;
  /** 拿到该档需要的最低会员档（2026-10-25 需求：VIP 展示到 VIP 级，SVIP 到 SVIP 级） */
  min: "none" | "vip" | "svip";
}

/**
 * 某源**当前生效**的音质档位清单（v12 契约；包侧 getSourceQualities 应答）。
 * mode="official" = 播放面登录态生效且包声明了官方清单（qualities 为按会员档
 * 过滤后的官方档，aliases 把存量第三方档名归一到官方 level id）；
 * mode="platform" = 官方清单未生效（未登录/包未声明），宿主继续用注册表的
 * 普通档位子集。判定逻辑在数据包内，宿主只缓存与展示。
 */
export interface SourceQualityProfile {
  mode: "official" | "platform";
  qualities: SourceOfficialQuality[];
  aliases: Record<string, string>;
}

/** 数据包注册表声明的音质档位 */
export interface RegistryQuality {
  id: string;
  name: string;
}

/** 数据包注册表（source-scripts 的 getSourceRegistry 解析产物） */
export interface SourceRegistry {
  sources: RegistrySource[];
  qualities: RegistryQuality[];
  sourcePolicyVersion?: number;
}

/** 外观偏好（DESIGN §9.2 AppearancePreference，存 SQLite settings 表） */
export type FontStyleId = "studio" | "system" | "light" | "serif" | "custom";
export type AppearanceCardStyle = "flat" | "outlined";
export type AppearanceAccentStyle = "skin" | "mono" | "crimson" | "brass";
export type AppearanceCoverRadius = "sharp" | "soft";
export type AppearanceWallpaperOpacity = "light" | "medium" | "strong";

export interface AppearanceColorSet {
  accent: string;
  background: string;
  surface: string;
  text: string;
  textMuted: string;
  border: string;
}

export interface CustomAppearancePalette {
  light: AppearanceColorSet;
  dark: AppearanceColorSet;
}

export interface AppearancePreference {
  uiTheme: "default" | "codex";
  /** 亮暗模式：浅色 / 深色 / 跟随系统 */
  mode: "light" | "dark" | "system";
  /** 皮肤 ID：内置皮肤 ID 或 "custom"（自定义） */
  skinId: string;
  /** 自定义主色（skinId="custom" 时生效） */
  customColor: string;
  /** 额外皮肤偏好 */
  cardStyle: AppearanceCardStyle;
  accentStyle: AppearanceAccentStyle;
  coverRadius: AppearanceCoverRadius;
  wallpaperOpacity: AppearanceWallpaperOpacity;
  /** 浅色与深色模式各自的自定义色板；旧设置没有此字段时沿用 customColor */
  customPalette?: CustomAppearancePalette;
  /** 跟随封面取色（开启后皮肤主色被封面色覆盖） */
  followCoverColor: boolean;
  /** 减弱动效（跟随系统"减少动态效果"之外的显式开关） */
  reduceMotion: boolean;
  /** 字体缩放倍率（0.85–1.25） */
  fontScale: number;
  /** 全局字体风格（默认 studio = 内置 QtStudioSans，与 qt-uniappx 一致） */
  fontStyle: FontStyleId;
  /** 已导入的自定义字体展示名（fontStyle="custom" 或预留展示用） */
  customFontName: string;
  /** 背景图片（data URL，留空则不显示） */
  bgImage: string;
}

/** 外观默认值（与 Rust 侧 default_appearance 保持一致） */
export const DEFAULT_APPEARANCE: AppearancePreference = {
  uiTheme: "default",
  mode: "system",
  skinId: "default",
  customColor: "#6366f1",
  cardStyle: "outlined",
  accentStyle: "skin",
  coverRadius: "soft",
  wallpaperOpacity: "medium",
  followCoverColor: false,
  reduceMotion: false,
  fontScale: 1.0,
  fontStyle: "studio",
  customFontName: "",
  bgImage: "",
};

/** 后端 QtAppUpdate 更新信息（§15.3，字段对齐移动端 upgrade.ts） */
export interface AppUpdateInfo {
  versionCode: number;
  versionName: string;
  versionInfo: string;
  /** 1 弹窗 / 2 红点 / 3 无提示 */
  updateType: string;
  downloadUrl: string;
  browserUrl: string;
  isGithub: number;
  channel: string;
  /** 后端 Integer，0/1 */
  isForce: number;
  fileSize: number;
  md5: string;
}

/** 更新包下载进度（update-download-progress 事件负载） */
export interface UpdateDownloadProgress {
  percent: number;
  written: number;
  total: number;
}

/** 当前版本信息（单一真值 = Rust CARGO_PKG_VERSION，§15.7） */
export interface AppVersion {
  versionName: string;
  versionCode: number;
}

/** 数据目录快照（对齐 Rust AppPathsView，§8.2 便携模式） */
export interface AppPaths {
  /** exe 同目录有 `portable.txt`（或 `QUIETMUSIC_PORTABLE=1`）时为 true */
  portable: boolean;
  /** 数据根：`data/music.db`、`source-bundle/`、歌单封面都在其下 */
  dataRoot: string;
  /** 播放缓存根 */
  cacheRoot: string;
  /** 日志目录（未启用文件日志时是默认落点） */
  logsRoot: string;
}

/** `quietmusic://` 注册状态（对齐 Rust UriSchemeState，§4.13 / B4） */
export interface UriSchemeState {
  /** 当前平台是否支持注册（只有 Windows） */
  supported: boolean;
  /** 注册表里的四条记录是否与当前 exe 一致 */
  registered: boolean;
  /** 设置页展示的示例链接 */
  example: string;
}

/** 诊断包（对齐 Rust DiagnosticBundleView，§18 / B8） */
export interface DiagnosticBundle {
  /** 建议文件名（喂给「另存为」的默认名） */
  fileName: string;
  /** zip 内容的 base64（不含 `data:` 前缀） */
  base64: string;
  /** 条目数（含 README / summary / settings） */
  files: number;
  /** 字节数 */
  bytes: number;
}

/** 桌面歌词窗口状态（对齐 Rust LyricWindowState，§4.2） */
export interface DesktopLyricState {
  visible: boolean;
  /** 锁定 = 禁止拖动 + 鼠标穿透（锁定时窗口对鼠标透明，解锁走主窗口/托盘/快捷键） */
  locked: boolean;
  x: number;
  y: number;
  width: number;
  height: number;
  /** 总在最前 */
  alwaysOnTop: boolean;
  /** 字体家族，空串 = 系统默认 */
  fontFamily: string;
  fontSize: number;
  fontWeight: number;
  /** 字间距（px） */
  letterSpacing: number;
  /** 行间距（倍数） */
  lineGap: number;
  /** 当前行高亮渐变（两端色） */
  gradient: [string, string];
  /** 非当前行文字颜色（css 颜色串） */
  inactiveColor: string;
  opacity: number;
  stroke: boolean;
  /** 描边宽度（px） */
  strokeWidth: number;
  shadow: boolean;
  /** none / mask（半透明蒙版）/ solid（纯色） */
  backgroundMode: "none" | "mask" | "solid";
  backgroundColor: string;
  backgroundOpacity: number;
  /** 窗口圆角（px） */
  borderRadius: number;
  /** left / center / right */
  align: "left" | "center" | "right";
  /** single / two-lines / three-lines */
  lineMode: "single" | "two-lines" | "three-lines";
}

/** 桌面歌词样式补丁（字段级合并，Rust 侧逐字段校验夹紧） */
export interface DesktopLyricStylePatch {
  fontSize?: number;
  fontWeight?: number;
  fontFamily?: string;
  letterSpacing?: number;
  lineGap?: number;
  opacity?: number;
  backgroundOpacity?: number;
  stroke?: boolean;
  strokeWidth?: number;
  shadow?: boolean;
  alwaysOnTop?: boolean;
  backgroundMode?: "none" | "mask" | "solid";
  backgroundColor?: string;
  borderRadius?: number;
  align?: "left" | "center" | "right";
  lineMode?: "single" | "two-lines" | "three-lines";
  gradient?: [string, string];
  inactiveColor?: string;
}

// ---------- 音效（均衡器 / 响度归一化 / 淡入淡出，对齐 Rust audio::fx） ----------

/** 十段均衡器参数。gainsDb 与十段中心频率一一对应（±12dB） */
export interface EqParams {
  enabled: boolean;
  /** 前置放大（dB）。均衡器开启时引擎自动再叠加 -max(正增益) 防削波 */
  preampDb: number;
  gainsDb: number[];
}

/** 淡入淡出参数：恢复播放淡入 / 暂停淡出 */
export interface FadeParams {
  enabled: boolean;
  /** 单次淡入 / 淡出时长（ms） */
  durationMs: number;
}

/** 当前音效设置（设置页「音效」分区回读） */
export interface FxState {
  eq: EqParams;
  loudnorm: boolean;
  fade: FadeParams;
  /** 播放条频谱背景（引擎侧 FFT 推 spectrum 事件，前端画方块） */
  spectrum: boolean;
  /** ReplayGain 静态增益模式（A1）：off / track / album */
  replayGain: "off" | "track" | "album";
  /** 独立变调，整数半音，-12..+12；不改变播放速度 */
  pitchSemitones: number;
}

/** 缓存统计：audio = 播放流缓存，web = 网页缓存（WebView2 封面/脚本等可再生内容） */
export interface AudioCacheStats {
  totalBytes: number;
  fileCount: number;
  webBytes: number;
  webCount: number;
}

/** 播放缓存清理结果 */
export interface AudioCacheClearResult {
  freedBytes: number;
  failedCount: number;
}

/** 进程内可再生缓存清理结果（不涉及磁盘用户数据）。 */
export interface RuntimeCacheClearResult {
  clearedCount: number;
}

/** 网络配置（设置页「网络」分区回读/保存；Rust commands.rs NetConfigView 的 camelCase 投影） */
export interface NetConfigView {
  /** "system" 跟随系统 / "none" 直连 / "custom" 自定义（Rust 侧是自由字符串，以字面量对齐） */
  proxyMode: string;
  /** 仅 custom 模式生效；http/https/socks5/socks5h */
  proxyUrl: string;
  /** 单源兜底超时毫秒（Rust 侧钳制 2000–60000） */
  sourceTimeoutMs: number;
}

/** 代理试连结果（设置页「测试连接」按钮；按表单值临时构建客户端，不动全局配置） */
export interface NetTestResult {
  ok: boolean;
  status: number | null;
  elapsedMs: number;
  error: string | null;
}

/** 迷你播放器状态（toggle_mini_player 的回执；true = 迷你窗当前可见） */
export interface MiniPlayerState {
  visible: boolean;
}

export interface FileAssociationState {
  supported: boolean;
  registered: boolean;
  extensions: string[];
  defaultExtensions: string[];
}

// ---------- 客户端直连模型（Rust ai_local.rs 的 camelCase 投影） ----------

/**
 * 一套接口配置档的展示视图：**永远不含 Key 明文**，只有 `hasKey`。
 *
 * 为什么要多档（用户 m01818）：「本地模型精选」可能同时有多套可用接口
 * （官方 API、自建网关、本机 Ollama），每套的地址/模型/Key 都不同，
 * 让用户每次改一遍不现实 —— 存成多档，选一套生效即可。
 */
/**
 * 接口协议：直接决定 Rust 侧用哪种请求体与端点。
 *
 * - `openai`：OpenAI 兼容（`POST /chat/completions`），绝大多数中转站都走这个；
 * - `openai-responses`：OpenAI Responses API（`POST /responses`），新版官方接口；
 * - `anthropic`：Anthropic 兼容（`POST /v1/messages` + `x-api-key`）；
 * - `gemini`：Gemini（`POST /models/{model}:generateContent` + `x-goog-api-key`）。
 */
export type AiProviderProtocol = "openai" | "openai-responses" | "anthropic" | "gemini";

export interface AiProfileView {
  id: string;
  /** 展示名；留空时 Rust 侧用地址里的主机名顶上 */
  name: string;
  baseUrl: string;
  protocol: AiProviderProtocol;
  /** 当前生效模型 = `models[0]`（兼容旧字段） */
  model: string;
  /** 详情页里选中的模型（chips 多选；第一项生效） */
  models: string[];
  /** 是否至少存了一把 Key */
  hasKey: boolean;
  /**
   * 每一把 Key 的掩码（第一项 = 使用中）。前端拿不到明文，
   * 设置页只用来在列表/详情里展示「••••••ab」。
   */
  keyMasks: string[];
  /** = `keyMasks[0]`，没有 Key 时为空串（列表行直接用它） */
  keyMask: string;
  /** 内置图标名 / data URL / 空串（首字母方块） */
  icon: string;
  /** 跳过 HTTPS 证书校验（自签证书的内网网关） */
  skipCertVerify: boolean;
}

/** 设置页整体视图：全部配置档 + 当前生效档 id */
export interface AiLocalConfigView {
  profiles: AiProfileView[];
  activeId: string;
}

/** 提交给 `aiLocalSaveConfig` 的一档配置 */
export interface AiProfileInput {
  /** 空串 = 新建（Rust 侧生成 id） */
  id: string;
  name: string;
  baseUrl: string;
  protocol: AiProviderProtocol;
  /** 生效模型 = `models[0]`；models 为空时用这个 */
  model: string;
  /** 详情页选中的模型（第一项生效） */
  models: string[];
  icon: string;
  skipCertVerify: boolean;
  /**
   * `undefined` = 沿用已存的 Key；`""` = 清空；非空 = 覆盖。
   * 前端永远拿不到旧 Key 明文，所以「不改」只能靠不传表达。
   */
  apiKey?: string;
  /**
   * 整份覆盖 Key 列表（第一把使用中）。
   * 只在前端确实拿到了全部明文时才用；否则优先用下面三个增量字段。
   */
  keys?: string[];
  /** 追加若干把新 Key（追加到列表末尾） */
  addKeys?: string[];
  /** 按当前已存列表的下标删除若干把 Key */
  removeKeyIndexes?: number[];
  /** 把当前已存列表的第 i 把移到最前（= 设为使用中） */
  activeKeyIndex?: number;
}

/** 一条对话消息（OpenAI 兼容格式） */
export interface AiLocalMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

/** 一次生成的回执 */
export interface AiLocalReply {
  content: string;
  /** 服务端回传的实际模型名（部分网关会改写） */
  model: string;
  elapsedMs: number;
  promptTokens: number | null;
  completionTokens: number | null;
}

/** 「测试连接」结果：ok 时带 HTTP 状态与模型回的第一句话 */
export interface AiLocalTestResult {
  ok: boolean;
  status: number | null;
  elapsedMs: number;
  reply: string | null;
  error: string | null;
}

// ---------- 外部收听上报（A8）：Last.fm / ListenBrainz ----------

/** 最近一条队列记录（设置页「最近上报」列表） */
export interface ScrobbleRecentView {
  /** `lastfm` | `listenbrainz` */
  target: string;
  artist: string;
  title: string;
  /** unix 秒 */
  playedAt: number;
}

/** 上报队列概览 */
export interface ScrobbleQueueView {
  pending: number;
  sent: number;
  /** 放弃重试的条数（鉴权类错误 / 超过重试上限） */
  dead: number;
  lastError: string | null;
  recent: ScrobbleRecentView[];
}

/** Last.fm 连接状态 */
export interface LastfmView {
  connected: boolean;
  /** 是否已填 api key / secret（连不上时先要它） */
  hasCredentials: boolean;
  enabled: boolean;
  user: string;
  /** 已拿到 token 但还没换成 session（授权页开着 / 用户没回来点完成） */
  awaitingAuth: boolean;
}

/** ListenBrainz 连接状态 */
export interface ListenBrainzView {
  connected: boolean;
  enabled: boolean;
  user: string;
}

/** 「听歌上报」设置页一次读齐的视图 */
export interface ScrobbleView {
  lastfm: LastfmView;
  listenbrainz: ListenBrainzView;
  queue: ScrobbleQueueView;
}

/** 一次立即重试的结果 */
export interface ScrobbleFlushOutcome {
  sent: number;
  retrying: number;
  dead: number;
  error: string | null;
}

/** 播客订阅（B9），对齐 Rust `podcast::PodcastShow`（serde camelCase） */
export interface PodcastShow {
  id: string;
  url: string;
  title: string;
  author: string;
  description: string;
  image: string;
  /** 上次成功刷新的 unix 毫秒；0 = 还没刷过 */
  lastFetchedAt: number;
  episodeCount: number;
}

/** 播客单集（B9），对齐 Rust `podcast::PodcastEpisode` */
export interface PodcastEpisode {
  id: string;
  showId: string;
  title: string;
  description: string;
  /** 音频直链：播放时它就是 `Track.id`（平台 `podcast`） */
  audioUrl: string;
  durationMs: number;
  publishedAt: number;
  played: boolean;
  /** 上次听到哪（毫秒），起播后 seek 回去 */
  positionMs: number;
}
