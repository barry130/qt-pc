# 轻听 PC 端需求文档

- 项目名称：轻听 PC 版
- 目标平台：Windows、Linux、macOS
- 技术定位：Tauri 2 + React + Tailwind CSS + shadcn/ui + Rust 音频核心
- 文档版本：v1.27
- 更新日期：2026-12-28
- 关联文档：`qt-pc/DESIGN.md`、`../UPDATE_DESIGN.md`、`docs/CONFIG.md`、`docs/PACKAGING.md`

---

## 当前实现补充（2026-12-28）

- 在线功能按平台独立安装、更新和管理。插件中心支持线路排序、跨平台换源、数据开关、HTTP 自定义和公开偏好同步。需求与验收以 §3.1 为准。此前修订表保留当时版本的历史记录。
- 播放页右上角提供经典唱片、歌词律动、专辑画廊与纯净歌词，背景独立配置；切换风格不改变队列与播放进度。
- 播客优先读取节目字幕，支持导入、云端转写和 whisper.cpp 离线识别。转写模型预设区分时间轴能力，供应商缺模型时明确提示；自定义保留不保证可用的说明与无时间轴文字稿回退。
- 本地引擎/模型可在应用内下载配置；轻量英译中使用专用 Argos 模型。播客播放后按设置自动启动短段识别，暂停等待、换集取消，字幕可定位当前行并同步到桌面歌词；处理速度取决于模型与硬件。详见 [播客字幕验收口径](docs/podcast-subtitles.md)。
- 收藏匹配按歌名/歌手/专辑相似度判断，短歌名严格匹配，Live / Remix 等版本由用户选择保留。版本选择弹层等待用户确认，播放页与播放条展示同一实际音源。详见 [收藏匹配规则](docs/collection-matching.md)。
- 更换头像后编辑页、标题栏与个人中心同步刷新；选图/上传期间防重复提交，换号后的旧回执不得更新新账号。原生凭据持久化失败需显示会话级状态。
- 新增普通 DLNA 投屏，按设备能力开放暂停、定位及音量，保持原生队列和自然结束判断。详见 [DLNA 使用与限制](docs/DLNA.md)。
- 提交门禁为 `pnpm check` 和 `pnpm check:native`，关联实现、回归测试、配置契约与文档必须一起更新；真实设备、云端供应商和跨系统验证不得由本机模拟测试替代。
- 外观设置现支持内置主题、自定义浅色与深色色板、强调色、卡片边框、封面圆角、壁纸显示强度、自定义字体和恢复默认；首页在线区块支持显示状态及顺序配置。
- 本地音乐支持直接添加音频文件、拼音检索、按曲库 / 下载 / 收藏筛选、歌手或专辑分组及缺失文件重新定位；本地首页显示最近播放、常听歌手、本地歌单和最近添加。
- 播放队列支持筛选、批量操作和撤销；最近播放支持关键词、音源、日期及时段筛选并续取更早记录，下载任务支持关键词和状态筛选。
- 在线分页列表边获取后续页边展示当前结果与进度；搜索页支持按关键词过滤已加载结果，后续加载失败可重试。没有接口分页语义的页面仍按其数据源能力处理。

## 0. 本次评审修订说明

对照 `astral` 源码与 `qt-uniappx` 实现逐条核对后，本版做了以下修订。技术层面的原因写在 `DESIGN.md §0.2`。

| # | 修订 | 位置 |
|---|---|---|
| A1 | 接口基线补充四条实测结论：认证头是 `satoken`；`/app/update` 的 `version` 传的是 **versionCode 数字串**（传 `1.0.0` 会被判格式错误）；`/app/version/check` 不过滤 `is_published`；`md5` / `file_size` / `browser_url` / `is_github` 字段后端**已存在** | §2.4.2.1 |
| A2 | 「逐字歌词」「音译歌词」改为**音源支持时可用**，不再作为无条件验收项（QQ 的 qrc、酷狗的 krc 需解密，第一版不做） | §3.9 |
| A3 | 删除「悬停解锁」与「锁定后鼠标穿透」的冲突表述，改为「穿透 + 外部解锁」，并补锁定/解锁快捷键 | §3.9、§3.12 |
| A4 | 主题需求区分「外观模式（用户偏好）」与「皮肤（可分享文件）」，皮肤必须同时包含浅色与深色两套色板；补背景图、令牌锁、对比度自动校正 | §3.8 |
| A5 | 音频格式补「不支持清单」（APE / WMA / DSD），避免验收时出现无法实现的项 | §3.3 |
| A6 | 明确「无缝播放 / 淡入淡出 / 均衡器 / 频谱」属增强项（P2），与 §6 优先级对齐，不计入首个可用版本的验收门槛 | §2.2 |
| A7 | 搜索的「高级过滤」限定为**本地音乐库**能力；在线搜索补拼音 / 首字母匹配 | §3.7 |
| A8 | 性能指标补测量口径（内存按全部进程私有工作集，启动时间按到首帧可交互） | §4.1 |
| A9 | 统一「更新包校验」表述为「MD5 必校验，签名可选」，与 §4.4 一致 | §3.20、§4.4 |
| A10 | 补 §3.21：每日推荐、听歌报告、睡眠定时、文件关联与拖拽播放、倍速、歌单导入导出、代理、迷你模式、右键菜单与应用内快捷键等常见能力（原文 §19.1 目录结构已含 `daily` / `stats`，但需求正文缺失） | §3.21 |
| A11 | 「播放增益」明确为 ReplayGain / R128 标签读取，不做实时 LUFS 分析 | §3.11 |
| A12 | 合并重复章节：原 §3.13「更新」与 §3.20「更新与版本校验」内容重叠，前者收敛为指向后者 | §3.13 |
| A13 | 「每日推荐」原文口径错位：原文对齐移动端 `pages/daily`（最新歌曲流），实际需求是按播放历史推荐。拆成 §3.21.1（每日推荐）+ §3.21.1.1（每日新歌），并新增 §3.21.9 客户端直连大模型 | §3.21.1、§3.21.9 |

### 0.2 实现现状修订（v1.4 · 2026-09-27）

| # | 说明 |
|---|---|
| B1 | 音源接入方式：**不再使用原生 Provider**，改为**音源脚本引擎（音源包）**在独立引擎窗口执行，支持热更新；Rust 侧只保留类型与取址缓存。技术原因见 `DESIGN.md §0.3-A` |
| B2 | 更新链路：生产后端改为 **HTTPS**，并新增调用来源校验与出网校验（`ipc_guard.rs` / `net_guard.rs`）；相关验收以 `docs/代码审查与优化报告-20260927.md` 的安全项为准 |
| B3 | 前端体验：路由代码分割、ErrorBoundary、全局错误改为可关闭浮层（不再整窗白屏）——「启动/异常时的可用性」验收口径随之收紧 |
| B4 | 「每日推荐」按实现重写（v1.5 · 2026-10-22）：原文「对齐移动端 `pages/daily`」描述的是**每日新歌**（最新歌曲流），已拆为 §3.21.1.1；§3.21.1 改为按本机播放历史 + 收藏的跨源推荐，新增规则 / 本地模型 / 服务端 AI 三种方式与三种口味。原因：原文口径与用户实际要的功能不是一回事，且「音源不提供该能力时隐藏入口」与实际实现相反 |
| B5 | 新增 §3.21.9「客户端直连大模型」（v1.5 · 2026-10-22）：设置页「AI」分节 + Rust `ai_local`，支持多套 OpenAI 兼容接口配置档，供每日推荐本地模型精选使用。原文档完全没有 AI 相关章节 |
| B6 | 「每日新歌」补能力位口径（v1.5 · 2026-10-22）：按音源 `latest` 能力显隐、滚动续页每页 50 首，与「每日推荐」入口相邻但分开 |
| B7 | 「每日推荐」排序口径重写（v1.6 · 2026-10-23）：从**按歌手**改为**按风格画像多维综合** —— 画像由语种 / 时长带 / 专辑 / 歌单名 / 真实收听质量推导，打分覆盖收藏、同专辑、语种、时长带、行为质量等多维，MMR 控多样性、配额两阶段放宽（先语种后歌手），推荐理由按事实分级（§3.21.1） |
| B8 | 「每日推荐」补**冷启动**（v1.7 · 2026-10-23）：原实现无播放记录也无收藏时返回空页面，新用户第一次打开就是死的。改为页头列出音源平台风格分类让用户点 2–4 个作为初始画像种子（`settings` 的 `dailyRecommend.styleSeeds`，并入画像 tags），跳过则用「分类歌单 + 最新流」铺一批兜底内容；冷启动不调本地模型（§3.21.1） |
| B9 | 跨源聚合搜索下沉到音源包（v1.8 · 2026-10-23）：qt-sources 新增 `searchMany` 入口（`META_REVISION` 6，一次调用搜 N 个关键词，包内并发 / 预算 / 逐词失败隔离），每日推荐的跨源取歌改走该入口；旧数据包缺入口时自动退回 app 侧扇出。理由：这三件事属音源层，各端各写一份必然漂移；后续还要支持其它 APP（§3.21.1 第 3 条） |
| B10 | 聚合搜索可按音源筛选（v1.9 · 2026-10-23）：设置 → 音源包新增「聚合搜索音源」开关（`settings` 的 `search.aggregateSources`，存源 id 数组，空 = 全部）。**未勾选的源在数据包侧就不发请求**（`searchAll` / `searchMany` 新增可选 `sources` 入参，非破坏性，`META_REVISION` 保持 6），qt-pc 门面收到应答后再按勾选集过滤一遍作答旧包兜底；覆盖搜索页「全部音源」/ AI 找歌 / 手动换源 / 每日推荐跨源四个入口，**单源搜索不受影响**（§3.7 功能点 15、验收 6） |
| B11 | 聚合搜索的合并去重下沉到音源包（v1.10 · 2026-10-23）：qt-sources 新增 `searchMerged` 入口（`META_REVISION` 7，包内合并多源结果、去重、按相关性排序，并回 `full`「是否有任一源满页」作分页依据），搜索页聚合模式改为**一条去重列表**、不再按源分组（行尾只留源标）；旧数据包缺入口时自动退回 app 侧本地合并。理由：合并规则属音源层知识（各平台标题写法、版本后缀、元数据完整度），各端各写一份必然漂移（§3.7.1 功能点 16、验收 7） |
| B12 | 音乐列表统一标出平台**简称**（v1.11 · 2026-10-23）：原文第 7 条只要求「显示来源音源标识」，未规定位置与形态，实现散在十几处且配色各写一份。改为全站唯一组件 `components/common/SourceTag.tsx`（正在播放页 `sm`=11px、列表行 `xs`=10px），统一放在**歌名右侧**，展示数据包下发的 `short` 简称（旧包回落全名），本地曲目不渲染；覆盖曲目列表、搜索页、队列、AI 卡片、统计页、榜单卡片、歌曲卡片、换源面板、歌词搜索、听歌记录（§3.7 功能点 7） |
| B13 | 公共实现去重合并（v1.12 · 2026-10-23）：用户要求「能公用的方法和代码全部合并，不要各写各的」。抽出 `lib/text.ts`（文本归一化 / 键 / 日期 / 抖动）、`lib/coerce.ts`（未知 JSON 取值，strict 与宽松两族）、`lib/format.ts`（`formatBytes`）、`lib/pending-cache.ts`（在飞去重缓存）、`components/mine/ListenReportBits.tsx`（听歌报告 `EntryPicture`）与 `tests/helpers/engine-client.ts`（引擎 mock）；`recommend-rank` 自带的 `durationBand` 与 `music-style` 边界不一致（180/270/420 vs 150/240/330）一并修正为同一份实现。**语义不同的同名函数明确不合并**（聚合合并的 `normText`/`songKey`、两种 `formatTime`、两个 `SectionTitle`/`CollectButton`、队列的片段级 `trackKey`），验收口径为全量 `tsc` / `vitest` / `build` / `eslint` 通过且界面行为不变 |
| B14 | 搜索改成独立整页（v1.13 · 2026-10-23）：原「顶部全局搜索入口」是一个就地输入框，回车才跳结果页，落地页（搜索历史 / 热门搜索 / 热门歌单）永远看不到。现在标题栏只保留**搜索入口按钮**（点击打开独立搜索页），搜索页在无关键词时呈现搜索首页：搜索历史（可单删 / 清空）+ 当前音源热门搜索，并自动聚焦输入框；页签栏与聚合开关只在搜过之后出现；歌曲页签右端加「播放全部」（已加载的整批入队起播）。首版曾补过「热门歌单」一块，用户当轮纠正「热门搜索，不是热门歌单」，已移除（§3.7 功能点 17、验收 8） |
| B15 | 本地模型精选与规则推荐拉不开差距（v1.14 · 2026-10-23）：用户反馈「目前没有感觉到用AI推荐和规则推荐有什么不同」。查 `settings` 表当天缓存发现 `requested=local` 但 `mode=rule`、`notice` 是「本地模型调用失败（模型返回的 JSON 无法解析）」，即当天页面上的「AI 推荐」其实是规则结果；更根本的是 `rankCandidates` 的 `target` 缺省 `DAILY_TARGET`（50），`rulePicked` 从不超过 50 首，`DAILY_AI_POOL_MAX` 实际是死代码 —— 模型永远拿「和规则逐首相同的 50 首」再挑 50 首，歌单必然相同。改为本地模型模式下规则排序目标放大到 `max(DAILY_TARGET, DAILY_AI_POOL_MAX)`=150（规则结果仍取前 50）、`pickAiPool` 前 90 必进 + 尾巴按 `variant` 轮转、回执三级容错 + 一次低温重试、结果多带 `model` 显示在页头；真实模型实测与规则歌单重合度从 100% 降至 26%–74%（§3.21.1 第 4 条、§7.1 测试清单） |
| B16 | AI 推荐「像随机选」（v1.15 · 2026-10-24）：用户连续三次反馈后查当天缓存，50 首里第 47–50 首是与「华语古风」画像无关的英文歌（`Everywhere We Go` / `One Last Time` / `Control` 等）。根因不是随机数，而是提示词在**主动要求凑风格拼盘**（「不要直接照抄前 50 首」「尽量分散在不同歌手和不同风格」）＋候选行只有歌名 / 歌手 / 专辑 / 语种，模型手上没有任何本地证据 → 只能按歌名猜。改为**求贴合、不求风格齐全**：①候选行带证据（已收藏 / 听过 N 次 / 常听歌手 / 收藏歌手 / 常听专辑 / 非主语种）与时长带；②画像主语种定得下来时给硬下限「50 首里至少 40 首是华语」；③规则改成「越靠前越贴合 / 非主语种不要选 / 整张歌单一个主题」，删掉凑风格的两句；④温度 0.8→0.4、重试 0.5→0.2；⑤结果侧 `filterAiPicks` 剔掉「本地零证据且非主语种」的歌并由规则补满 50 首；⑥`spreadItemsBySinger` 从贪心重排改为最小相邻交换（第一首永不动）；⑦只删凑风格指令会让模型改成照抄规则前 50 首（回到「AI 和规则一模一样」），所以提示词第 ⑤ 条让模型从第 51–90 首换进 6–10 首、顺序按听感曲线排，app 侧 `limitAiPicks` 再封顶 12 首且每首需有画像依据；实测 150 首合成池两轮最终 50 首全华语、0 首英文、与规则前 50 重合 38–42 首；`DAILY_RULE_VERSION` 7→8 让当天旧缓存重算（§3.21.1 第 12 条、§7.1 测试清单） |
| B17 | 风格更多变、推荐维度更多（v1.16 · 2026-10-24）：v1.15 把提示词从「求多样」改成「求贴合」后，用户反馈「风格能够在多变一点吧，而不是只有那么一个两个，推荐的维度可以在多一点。因为你的数据来源是历史和搜索出来的，AI 主要是在你的结果里面选歌，那么你的搜索维度和结果就非常重要」。查当天缓存：50 首里古风 16 + 华语抒情 14 + 冷门网络流行 11 + kg 古风 5，**两条主线吃掉 30 首**。根因不在提示词而在**候选池只有两条路**：`buildCandidatePool` 的 6 条路全从「种子歌手 + 收藏/歌单 + 风格分类歌单」长出来，同一个画像永远长回同一片歌。改为**先扩池、再按风格线配额**：①新增 `src/lib/recommend-dimensions.ts`（`planDimensionQueries` 用 画像标签 / 歌单名 / 次要语种（占比 ≥5%）/ 相邻风格 / 按 variant 轮换的兜底词 / 用户搜索历史 生成 ≤10 条查询；`collectDimensionLanes` 走**榜单**（榜单名天然带风格与年代语义）+ **关键词跨源搜索** + **风格歌单** 三路，每条结果挂「风格线」provenance）；②`buildCandidatePoolWithLanes()` 把维度层与原 6 路并行合并（`local` 源跳过、异常退化为空），按 `trackKey` 去重；③`diversifyByLanes()` 在规则排序后按「七成保贴合、三成给风格线」补齐（最多 5 条线、每条线 30% 份额、线内保序），`interleaveByLanes()` 再按线交织排展示顺序；④提示词 v9：候选行加 `风格线：X`、画像加「语种分布」、要求「覆盖 3–5 条线、主风格约一半、相邻线各 4–10 首」，`filterAiPicks` / `limitAiPicks` 对「画像里占比 ≥5% 的次要语种」与「有风格线依据」的歌放宽；⑤结果新增 `styleLanes`（最多 5 条、按条数降序），每日推荐页在「口味画像」下方显示「本期风格」chips；`DAILY_RULE_VERSION` 8→9。真实模型验证：合成池 5 条线两轮里首轮给出 4 条线（古风 18 / 华语流行 8 / 粤语 6 / 纯音乐 2），0 首画像外语种（§3.21.1 第 13 条、§7.1 测试清单） |
| B18 | 多源聚合接口一律下沉音源包（v1.17 · 2026-10-24）：用户要求「后面所有使用多个音源的聚合接口必须放到音源包里面」。逐处审计后确认上一轮（B17 维度层）没有新增宿主侧 fan-out，但历史遗留三处：①「最新歌曲」`getAllLatestSongs` 仍是宿主逐源扇出（根因：包 `allLatest` 返回的 `MusicInfo` 不带 `platform`，多源混批后取链无法归属）；②`searchMany` 缺入口时退回 app 侧 `fanOutSearch`（旧包降级）；③`searchMerged` 缺入口时退回 app 侧 `localMerge` + `mergeAggregateTracks`。改为「聚合一律住包内」：数据包 `META_REVISION` 7→8，`allLatest` 每条曲目盖 `platform` 并把交错展平抽成包内纯函数 `interleaveLatestBatches`；宿主 `getAllLatestSongs` 改成一次 `sourceCall("allLatest")` 的薄包装；删掉两处静默降级，缺入口一律抛「数据包版本过旧，请更新」（`fanOutSearch` / `searchManySupported` / `localMerge` / `searchMergedSupported` / `dropJunk` 全删）；`src/lib/aggregate-merge.ts` 整体删除，搜索页跨页去重仍需要的 `songKey` 迁到新叶子模块 `src/lib/song-key.ts`（口径与包侧 `merge-search.ts` 一致）；数据包重打为 v2026102401 并已覆盖安装。验收：qt-pc 全量 91 files / 886 tests 全绿、`tsc --noEmit` 0 错、eslint 干净；qt-sources 新增 `tests/aggregate-latest.test.ts` 6 条全过（另有 3 条真实外链可用性用例因网络环境失败，与本改动无关）（DESIGN R30 / §0.3-Q / §1.2） |
| B19 | 每日推荐页与歌单详情页 hero 统一为「左封面 176px、右内容」，右侧内容不得高于封面（v1.18 · 2026-10-24）：用户反馈「把每日推荐和歌单详情模板类似的，左边图片，右边内容，高度不要超过图片，内容全部往右边搭，否则很丑」。实现：两页封面 `h-36`→`h-44`；每日推荐「共 N 首」并入元信息行、摘要两行、口味画像与本期风格 chips 同一行、口味按钮与操作按钮同一行；歌单详情简介两行。验收：两页 hero 高度恒为封面高度，全量 91 files / 886 tests 全绿、tsc/eslint 干净（DESIGN R31 / §0.3-R） |
| B20 | AI 模式全局化：三种模式同时作用于「每日推荐」与「音乐助手」（v1.19 · 2026-10-24）：用户反馈「这个需要完全支持音乐助手，每日推荐。选择哪个全局都得使用这个模式」。原状：「推荐方式」只被每日推荐读取，且「服务端 AI」在每日推荐里被 `effectiveMode()` 降级成规则、只弹「当前页面不支持服务端 AI 精选」；音乐助手固定走 astral 会话，从不读这个设置。改为：①新增 `src/lib/ai-mode.ts` 作为唯一来源（`AiEngineMode` / 标签 / 说明 / `parseAiMode` / `readAiMode` / `saveAiMode`，键沿用 `dailyRecommend.mode`），`daily-recommend.ts` 只做别名 re-export、`effectiveMode` 恒等；②新增 `src/lib/ai-server-picks.ts`，每日推荐的服务端模式借 astral 音乐助手跑一次性会话（校验登录 → 取 MUSIC 智能体 → 建会话 → 发出 `buildPrompt()` 拼成的消息（前 150 首候选作上下文）→ 600ms 轮询到终态、总超时 90s → `parsePicks` 解析，失败时用 `song_list` 块按 `trackKey` 对回序号 → 删会话），运行时失败才退回规则并写 notice，失败落盘按 `requested` 命中缓存不反复重搜；③新增 `src/lib/ai-assistant-local.ts`，音乐助手补 rule / local 两种模式（rule 词表 + 点名 + 画像相似度，同歌手 ≤2 首取前 8；local 本地模型 JSON 契约，失败整体回退 rule，永不抛错），`useAiChat` 按模式分流并新增 `mode` / `modeHint`，非 server 不建会话、`send` 前重读模式；④助手页非 server 隐藏会话侧栏并显示模式横幅，设置页「推荐方式」改「AI 模式」逐项说明（服务端未登录提示会退回规则）。验收：全量 96 files / 937 tests 全绿、`tsc --noEmit` 0 错、eslint 干净（DESIGN R32 / §0.3-S） |
| B21 | 音乐助手本地模式补齐：左侧历史对话 + 默认/可指定 20 首（v1.20 · 2026-10-24）：用户反馈「规则模式怎么左边不显示历史对话，然后每次只有8首，我要20首也是8首」。原状：①`useAiChat.init()` 在非 server 模式直接 return 不填会话列表，页面又按 `serverMode` 隐藏侧栏；②`ai-assistant-local.ts` 的 `MAX_SONGS = 8` 写死且不解析数量；③同歌手配额 2 首让点名歌手只有 2 首。改为：①新增 `src/lib/ai-assistant-history.ts`（localStorage 持久化，30 会话 × 40 条，标题取首句、排序稳定），`useAiChat` 的 init/select/remove/sendLocal 接本地历史；②侧栏对三种模式都渲染，标题「历史对话」；③引擎 `MAX_SONGS = 20` + `DEFAULT_SONG_COUNT`，解析「20 首/二十首」并封顶 20，`count` 贯通取歌/prompt/解析，用户点名的歌手不受同歌手配额限制。验收：全量 97 files / 957 tests 全绿、tsc 0 错、eslint 干净；新增 `tests/ai-assistant-history.test.ts` 11 条（DESIGN R33 / §0.3-T） |
| B22 | **AI 接口配置改成「供应商列表 → 详情」主从 UI（多协议 / 多 Key / 模型多选 / 图标 / 跳过证书校验）** （v1.21 · 2026-10-24）：用户反馈「把本地模型精选下面 AI 配置的内容换成类似于截图这样的 UI，外面只展示一个列表，点进去进行配置 api 和密钥、模型等等内容」。设置页「接口配置」从平铺表单（下拉切生效 + 单 Key 明文 + 单模型字符串）改为两态：列表每行显示图标 / 名称 / 地址 / 协议 / N 个模型 / 掩码 Key / 生效开关 / 箭头，顶部按名称地址搜索、可添加供应商、行内切生效；详情页配置名称、ID、Base URL、协议四选一（OpenAI 兼容 / OpenAI Responses / Anthropic 兼容 / Gemini 兼容）并支持检测协议、多把 Key（第一把生效，可删除 / 设为使用中 / 追加）、内置图标与上传、跳过证书校验、模型 chips 多选（第一项为默认模型），底部移除 / 复制 / 取消 / 保存。Rust `ai_local.rs` 扩 `protocol`/`keys`/`models`/`icon`/`skipCertVerify` 并按协议分派请求体与鉴权，查看接口只回掩码；前端保存用 `addKeys`/`removeKeyIndexes`/`activeKeyIndex` 增量字段，拿到不到 Key 明文。验收：`ai_local.rs` 5 条单测（cargo check 0 warning）、`tests/settings-ai-providers.test.tsx` 10 条、全量 98 files / 968 tests、tsc/eslint 干净；**同日追加**「能改为弹窗模式吗」：设置页只留一行「接口配置」入口 + 「管理供应商…」按钮，列表/详情放进 `AiProvidersDialog`（遮罩 / Esc / 关闭按钮，`role="dialog"`），测试增至 11 条开关「关在左、开在右」：与设置页其它开关同一几何（轨道 36×20、小球 16px、`left-2px` / `left-18px`），供应商列表行生效开关与弹窗内开关共用该实现（2026-10-24 修复）。（DESIGN R34 / §0.3-U） |
| B23 | **所有歌曲列表页加「排序」（对标 qt-uniappx）** （v1.22 · 2026-10-24）：用户「所有歌曲列表的页面，需要和qt-uniappx一样，增加一个排序的功能，如歌单详情啊等等」。新增 `src/lib/track-sort.ts`（7 个合并选项：默认顺序 / 歌曲名正倒 / 专辑名正倒 / 歌手名正倒；`parseTrackSort` + `sortTracks`，`normText` 归一并按中文 collation 比较、并列稳定）与共享控件 `src/components/TrackSortSelect.tsx`；接入歌单/榜单/专辑详情、专辑页、歌手页、每日推荐、最近播放、我的混合，每页把播放全部 / 批量管理 / 列表三处统一用排序后的数组；搜索页、每日新歌、音频节目、下载任务、播放队列不接（分页/任务/顺序语义不同），本地曲库保持原 UI。排序只改展示顺序、不改数据与缓存。验收：`tests/track-sort.test.ts` 6 条、全量 99 files / 974 tests 全绿、tsc 0 错、eslint 干净（DESIGN R35 / §0.3-V） |
| B24 | **排序格式改成两个弹窗 + 每日新歌接入排序** （v1.23 · 2026-10-24）：用户「每日新歌也要支持排序。排序格式换一下，换成两个弹窗，上面显示按歌曲名、按专辑名、按歌手名，下面显示正序、倒序。默认顺序都不勾选」。`TrackSortSelect` 从单个 7 项 `<select>` 改为上下两个 `Popover` 弹层：上「排序字段」（按歌曲名 / 按专辑名 / 按歌手名）、下「排序方向」（正序 / 倒序，未选字段时置灰），默认 `none` 时两个按钮只显示占位「排序」/「方向」—— 即都不勾选；再点已选字段 = 取消回 `none`。`track-sort.ts` 增 `TRACK_SORT_FIELDS` / `TRACK_SORT_DIRECTIONS` / `trackSortValue()`，原 `TRACK_SORT_OPTIONS` / `parseTrackSort` / `sortTracks` 与 6 个既有页面签名不变。`DailyPage` 加 `sortValue` + `sortedSongs`，hero 右列竖排排序控件 + `BatchBar`，「播放全部 / 批量条 / `TrackList`」统一用排序后数组（只作用于已加载页，不改分页请求）。验收：`tests/track-sort.test.ts` 10 条、新增 `tests/track-sort-select.test.tsx` 6 条 / `tests/daily-page-sort.test.tsx` 3 条；全量 101 files / 990 tests 全绿、tsc 0 错、eslint 干净（DESIGN R36 / §0.3-W） |
| B25 | **音乐助手全量开放 + 「服务端 AI」仅管理员展示与使用** （v1.23 · 2026-10-24）：用户「音乐助手不再需要管理员权限了，但是服务端 AI 需要管理员权限才展示和允许使用（看后端是否满足控制条件，可以由后端建议，前端隐藏）」。① 侧栏「助手 → 音乐助手」对全部用户（含未登录）渲染，删除 `canUseMusicAssistant` / `MUSIC_ASSISTANT_PERM`；② `src/lib/ai-mode.ts` 增 `resolveAiMode(mode, canUseServer)` 与 `aiModeOptionsFor(canUseServer)`，设置页按 `isAdmin(profile)` 只显示 rule/local，并把库里残留的 server 收敛为 rule（提示「服务端 AI 仅管理员可用，当前按纯规则运行。」），同时修复 `AiSection` 从不回读已存模式的旧 bug；③ `useAiChat` 的 init/send 按管理员收敛，非管理员不拉智能体、走本地回合；④ 执行层 `askServerForPicks()` 非管理员直接拒绝，`daily-recommend` 的 `readMode()` 返回有效模式、`generateDailyRecommend` 再收敛并把 `requested` 记 rule 以保住当日缓存命中，规则分支 notice 说明。后端无该专用权限码（普通 App 用户默认持有全部 `user:%`），不改后端，仍按智能体权限码 + 客户端默认权限校验。验收：`tests/sidebar-assistant-entry.test.tsx` 重写为三种身份都展示、`tests/auth.store.test.ts` / `tests/ai-mode.test.ts` / `tests/use-ai-chat-modes.test.tsx` / `tests/daily-recommend-generate.test.ts` / `tests/ai-server-picks.test.ts` 同步管理员与非管理员用例；全量 101 files / 990 tests 全绿、tsc 0 错、eslint 干净（DESIGN R37 / §0.3-W） |
| B26 | **音源账号全面改造：后台保活 + 内嵌网页登录 + bili 官方刷新** （v1.23 · 2026-10-26）：用户「全都做一下吧」（P0-P3 全量）。① 后台保活：`useSourceAuthKeepalive`（启动 20s + 每 6h）→ `refreshAllSourceAccounts`（防重入锁、失效不删账号）→ `authCheckUser` 透传 extras、轮换结果（新 cookie + refresh_token）经 `mergeCredentialExtras` 落库——修复 QQ musickey 只在打开账号页才轮换导致的「登录后很快过期」；② 网页登录：契约 v17 `webLogin { url, cookieMarkers, captureUrls?, note? }`（wyy/qq/kw/bili 四平台，kg 不做），Rust `web_login.rs`（480×640 官方登录窗 + `cookies_for_url` 含 httpOnly，async 必须）+ `runWebLoginFlow`（轮询捕获→合并→marker 命中→官方校验→入库关窗，3min 超时三态反馈）+ 账号页「网页登录」按钮（互斥）；③ bili 扫码确认下发 refresh_token 并落库 extras，失效营救走包侧官方刷新链（RSA PKCS1 v1.5 + correspond/1 + cookie/refresh，离线冻结待真机联调）；④ 语义：refresh_token 必须持久化并在校验时经 extras 回传。qt-sources 同发 v2026102602（旧宿主忽略 webLogin 不受影响）。验收：qt-pc 新增 keepalive 7 条 / web-login 7 条、全量 104 files / 1022 tests 全绿、tsc/eslint/cargo check 干净；qt-sources auth.test.ts 58/58 + 新 9 用例、build + smoke 全过（DESIGN R38 / §0.3-W） |
| B27 | **账户歌单同步：登录自动对比 + 差集勾选收藏 + 同步开关** （v1.23 · 2026-10-26）：用户「登录源帐户时自动获取当前帐户的收藏歌单，然后和本地的在线收藏歌单进行对比，将结果展示出来供用户选择是否收藏未收藏的歌单……在音源帐户那里增加一个选项，供选择是否需要继续同步」。包侧契约 v18：meta 面新入口 `accountPlaylists(source)`（`AccountPlaylist{id,name,picUrl?,trackCount?,owned}`，五平台实现，wyy 把握最高、其余离线冻结待真机验证，失败全有人话报错；qt-sources v2026102603）。宿主：`accountPlaylists` 包装 + `source-playlist-sync`（与本地已收藏在线歌单 diff → missing 列表；勾选后逐个 `favoritePlaylist` 幂等收藏）；账号页每源第三开关「登录后同步歌单」（`syncPlaylists?` 缺省 true）+「同步歌单」按钮 + 弹窗（全选/单选/收藏所选/空态/错误展示）；四个登录成功点保存后自动拉 diff，missing>0 自动弹同步窗（异常静默）。验收：qt-pc 新增 20 条、全量 104 files / 1042 tests 全绿、tsc/eslint 干净；qt-sources auth.test.ts 64/64、tsc 0 错、build + smoke 全过（DESIGN R39 / §0.3-W） |
| B28 | **音源账号卡片改版：默认开启歌单同步 + 卡片可折叠 + 数据请求备注** （v1.23 · 2026-10-27）：用户「将截图红色的那个删掉，不需要展示这个，默认开启，上面的同步歌单已经足够了；绿色框改为一个可折叠的，折叠就是将这个容器下面几行收起来；数据请求使用登录态后面加个备注，只有启用时才能同步歌单」。① 删除每源「登录后同步歌单」开关及其持久化（`SourceAuthToggles.syncPlaylists` 字段、读写函数、`autoSyncMissingAfterLogin` 的开关门控、账号页开关行），登录成功一律自动对比平台侧歌单，missing>0 自动弹同步弹窗；旧记录里的该键读入即丢弃，不需要迁移。② 卡片标题行（源名 + 登录状态）点一下折叠下面的「数据请求/播放请求开关 + 播放/下载音质」四行，`ChevronDown` 指示方向（`aria-expanded` 同步），默认展开、只存内存不持久化。③ 「数据请求使用登录态」描述补一句「只有启用时才能同步歌单。」——同步依赖数据面开关，不做额外禁用逻辑。验收：`tests/source-playlist-sync.test.tsx` 22 条（含折叠与备注）、全量 **105 files / 1047 tests** 全绿、`tsc --noEmit` 0 错、eslint 干净（DESIGN R40 / §0.3-W） |
| B29 | **音源账号卡片默认收起 + 一键全部折叠/展开 + 两面开关缺省调整** （v1.23 · 2026-10-27）：用户「修改为默认折叠的，页面右上角加一个全部折叠/打开的按钮。页面里面的数据请求使用登录态默认为开，播放请求使用登录态为关」。① 卡片默认折叠（页面级 `allCollapsed=true` + 单卡覆盖），进页面只露标题行；② 页头右上角「全部折叠 / 全部展开」按钮按当前是否有卡片展开切换文案与图标，一点统一切换并清空单卡覆盖；③ 登录态缺省开关改为数据面开、播放面关（`effectiveTogglesFor` 与 `saveSourceAuthAccount` 首登物化只注 meta、clear play），`sourcePlayLoginActiveSync` 冷缓存兜底改为按关处理；未登录源也用同一缺省展示（开关行本就禁用）。验收：`tests/source-auth-toggles.test.ts` 与 `tests/source-playlist-sync.test.tsx`（折叠组 6 条）同步改断言，全量 105 files / 1050 tests 全绿、tsc 0 错、eslint 干净。另修：旧全局键 `sourceAuth.useMeta` / `sourceAuth.usePlay` 残留的 `true/true` 等于旧缺省、无用户意图，不再当继承源（否则永久盖住新缺省，未物化源全显示双开），仅任一面为 false 时才继承。（DESIGN R41 / §0.3-W） |
| B30 | **无缝播放预热时机提前**（v1.23 · 2026-10-27）：用户「能不能优化一下，改为当前音乐加载完成后就开始预热」→ 当前曲目挂载成功即预热下一首，不等播放圈轮询；`Seek` / `SetSpeed` 不再打断预载；预载失败当场换目标重试（同曲上限 2 次）。验收：`cargo test --lib audio::` 82 条全绿（含新增 `preload_gate_tests` 4 条）、`cargo check` 0 错（DESIGN R42 / §7.5） |
| B31 | **同步歌单改为返回全部歌单 + 已收藏标记 + 可取消收藏**（v1.24 · 2026-10-27）：用户「同步歌单改为返回全部的歌单，如果本地已经收藏了则显示已收藏，同时允许这些取消收藏」。① 预览从「只给缺失项」改为「平台侧全部歌单 + 逐行本地收藏态」（`AccountSyncPreview{rows,missing,total}`，`rows[i]={playlist,favorited}`），自动弹窗仍按 `missing>0` 判断。② 弹窗列出全部歌单，已收藏的行尾加「已收藏」徽标；勾选语义 = 「希望它在本地我的歌单里」，默认全勾，取消勾选已收藏项即取消收藏；底部按钮「应用更改（N）」一次提交「收藏 + 取消收藏」两侧差异，toast 汇总「已收藏 X 个，已取消收藏 Y 个歌单」。③ 新增 `uncollectAccountPlaylists(source, picks)`（逐个 `ipc.unfavoritePlaylist`，返回 `{removed,skipped,failed}`），**只取消本地收藏关系，不影响平台侧收藏**。验收：`tests/source-playlist-sync.test.tsx` 34 条、全量 **106 files / 1065 tests** 全绿、`tsc --noEmit` 0 错（DESIGN R43 / §0.3-W） |
| B32 | **「已登录但同步歌单报未登录」修复：数据面登录态前置检查 + 一键开启重试**（v1.24 · 2026-10-27）：用户「bili 已经登录了，点击同步歌单报错说未登录」。根因：宿主只在该源「数据请求使用登录态」（`useMeta`）开启时才把凭据注入数据包 meta 面，关着时包侧 `accountPlaylists` 必回「未登录」——账号页显示「已登录」与弹窗报「未登录」两句真话叠加成误导。① `src/lib/source-playlist-sync.ts` 新增 `AccountSyncNeedsMetaLoginError` / `isAccountSyncNeedsMetaLoginError` / `assertAccountSyncMetaLogin(source)`；`accountSyncPreview` 进包前先查（有账号且 `useMeta=false` → 抛可识别错误，不把包侧文案摊给用户；无账号不拦）；`autoSyncMissingAfterLogin` 对该错误静默返回 `[]`（显式关闭的开关不因登录成功弹窗）。② `SourcePlaylistSyncDialog` 预览改 `useRef` 序号守卫的 `load()`；捕获该错误 → 琥珀色可操作面板「该账户已登录，但「数据请求使用登录态」是关闭的…」+「开启并使用登录态同步」按钮，一键 `setSourceAuthToggle(source,"meta",true)` 后回调 `onMetaLoginEnabled` 并自动重试；该态底部只留「关闭」。③ `SourceAccountsPage`：同步按钮 `title` 区分数据面开/关；`onMetaLoginEnabled` 重读开关态刷新 `toggles`；数据请求备注改「同步歌单也依赖此项，关闭时同步会报「未登录」。」④ 明确不做「临时强制注入凭据绕过显式关闭」。验收：`tests/source-playlist-sync.test.tsx` 42 条（lib 前置检查 3 / autoSync 静默 1 / 弹窗面板 2 / 页面提示与开关态同步 1 / 包内「未登录」附失效提示 1）、全量 **106 files / 1073 tests** 全绿、`tsc --noEmit` 0 错、eslint 干净（DESIGN R44 / §0.3-W-Y） |
| B33 | **同步来的 bili 歌单点开为空：包侧收藏夹详情从恒空桩改为真读**（v1.24 · 2026-10-27）：用户「bilibili的歌单同步后其实打开也无任何内容」。根因在 qt-sources：`bili.ts` 的 `playlistDetail` 是「无歌单载体」恒空桩（匿名时代收藏夹 id 无从发现），但契约 v18 的 `accountPlaylists` 已把登录账户的收藏夹 id 交给宿主落成本地歌单。① 包侧新增 `biliFavPlaylistDetail`（`x/v3/fav/resource/list`，`media_id/pn/ps=20/platform=web`，meta 面 `SESSDATA`）：`<em>` 清洗、封面补协议、up 主落 `singer`、id 用裸 `bvid`，满 20 条续翻按 `media_count` 收敛（cap 50 页）、失效条目过滤；`-101` 提示开启数据面登录态，`-403`/`-404` 区分删除与私密。② `bili.ts` 委托实现并更正文件头、`bili-shared.ts` 新增 `songFromBiliFav`、`META_REVISION` 14→15、包版本 `2026102702` 已签名。验收：新增 `tests/bili-fav-playlist.test.ts` 9 条，`npx vitest run` 21 files / 403 passed（另 1 条真实网络 kg 用例 502 与本次无关）；需在宿主「从本地文件安装」新 meta 包后生效（DESIGN R45 / §0.3-W-Z） |
| B34 | **同步来的 bili 多 P 视频放不出来：取链守卫改用首 P 真实时长折算码率**（v1.24 · 2026-10-27）：用户「点开同步来的 bili 歌单里的一首放不出来」，日志 `[playurl] 取链失败 bili:BV1Cv411372m@128 — … bili-core=死链（Range 预检不过）`。根因：列表接口下发的是**合集聚合时长**（285164s ≈ 79 小时，宿主库 `duration_ms=285164000` 同值），而取链面只播第 1 P（627s）——预检按 `song.interval` 折算码率得 0.2kbps < 96kbps（`qualityFloorKbps("128")`），判「码率不足」，文案却写成「死链」。① qt-sources `bili-shared.ts` 新增首 P 时长登记表（`playedDurationCache`，cap 300）+ `biliPlayedDuration` / `biliRememberPlayedDuration`：`biliResolveCid` 的 view 分支取 `pages[0].duration`、pagelist 分支取 `list[0].duration`，`biliPlay.musicUrlCore` 与 `biliOfficialUrl` 用应答 `timelength` 登记（覆盖 id 自带 cid 的路径）。② `play-url.ts` 新增 `probeDurationSec(source, song)`，官方线/档内线/跨源兜底 6 处预检与实测折算全部改走它（bili 命中缓存用首 P 时长，其余源不变）。③ 不改宿主契约与库中聚合时长（那是平台真实值）。验收：新增 `tests/bili-multipart-duration.test.ts` 5 条，`tsc --noEmit` 0 错，全量 22 files / 408 passed（kg 真实网络用例 502 属上游 flake）；包版本 `2026102703` 已构建签名，需装新 meta 包后生效（DESIGN R46 / §0.3-W-AA） |
| B35 | **装完 2026102703 仍放不出来：bili 挑轨改按档位下限（v1.24 · 2026-10-27）**：用户复测同一首仍报 `bili-core=死链（Range 预检不过）`，与 B34 是两个叠加 bug。真因：`bili-play.ts` 的 `TARGET_BANDWIDTH["128"] = 100_000` 排除了 103k 的 `30232`（B 站真正的 ~128k AAC 轨，声明 103,150bps）而挑到 44k 的 `30216`；即便时长修对（627s），44k < 96k（`qualityFloorKbps("128")`）仍被判「码率不足」。修法：`pickAudioTrack(tracks, quality, timelengthMs)` 有 timelength 时按档位下限从低往高挑第一条够格者（128→96k、320→240k），一条都不够才交跨源/降档、绝不虚标；timelength 缺失退回带宽口径。新增 `trackKbps()`（优先 size×8/timelength，缺 size 用 bandwidth），`musicUrlCore` 的 timelength 提取前移。验收：`tests/bili-play.test.ts` 的「50k+229k 请求 128」由「空串」改为交付 229k；`tests/bili-multipart-duration.test.ts` 整链回归改用三条真轨（164k/103k/44k，改前失败改后通过）；真机 128 档取到 `30232` 直链、首 P 626.241s 入缓存；`tsc --noEmit` 0 错。包版本 meta `2026102704` + play `2026102702` 均已签名——挑轨代码在播放包，**两个包都要装**（只装 meta 拿不到修复），DESIGN R47 / §0.3-W-AB |
| B36 | **码率不再作为判死条件：能播放优先于档位诚实**（v1.24 · 2026-10-27）：用户「把码率不足这个校验去掉吧，我认为第一要义是能播放」。B34/B35 两轮都在补时长口径与挑轨阈值，但只要码率还能判死，就可能出现「算出来偏低 → 歌放不出来」。修法（qt-sources）：① `src/actions/play-guard.ts` 判定收敛为三道——结构、魔数、体积（占位/试听），删除「实测码率 < 请求档下限 → 判死」（`qualityFloorKbps`/`measuredKbps` 那段），`ProbeOptions.quality` 保留为兼容字段；② `src/platforms/bili-play.ts` 删除 `musicUrlCore` 的 `timelength` 自检，`pickAudioTrack` 一条都不够格时由 `return null` 改为交最高码率那条（44k 也好过静音，宿主降标重标）；③ `src/quality-floor.ts` 保留但只服务挑轨偏好与降标回显（`snapQualityToMeasured` 不变）。保留的拦截：占位音频、试听片段、错误页/密文页、加密档扩展名——这些是「确定放不了」。验收：`tests/play-guard-depth.test.ts` 新增 3 条（137kbps 请求 320 档放行、`probeMediaUrl` 同口径、降标仍回 128）、`tests/bili-play.test.ts` 改 1 增 1（320 档无 ≥240k → 交 229k；只有 50k → 照样交付），受影响 36 条全过、`tsc --noEmit` 0 错；全量 23 files / 413 条中 7 条失败均为真实网络（bili 本机连接被重置 `000`、kg 502）。包版本 meta `2026102705` + play `2026102703` 已签名构建，两个包都要装（DESIGN R48 / §0.3-W-AC） |
| B37 | **反馈里的系统版本显示成 Windows 10：按内部版本号改写产品名**（v1.24 · 2026-10-28）：用户「qt-pc我是要的是win11，为什么显示的是win10」（反馈详情显示「Windows 10 Home China 25H2 (26200)」）。根因：Windows 11 的注册表 `ProductName` 仍写「Windows 10 Home China」（微软为老程序兼容保留），`os_description()` 直接拼它，于是版本号 26200 / 25H2 与产品名自相矛盾。① 新增纯函数 `windows_family_of(product, build)`：`build ≥ 22000` 且产品名以「Windows 10」开头 → 改写为「Windows 11」（22000 以下不动、`Windows Server 2025`(26100) 不动、build 读不到不动）。② `os_description()` 改走它，`X-OS` 请求头随反馈上送正确版本；已提交的旧反馈记录存于服务端，不追改。验收：新增 `astral::tests::windows_family_follows_build_not_registry_product_name` 7 条断言、`cargo test --lib windows_family` 1 passed；本机实测 `ProductName=Windows 10 Home China` / `25H2` / `26200` → 输出「Windows 11 Home China 25H2 (26200)」（DESIGN R49 / §0.3-W-AD） |
| B38 | **bili 收藏歌单按章节（分 P）展开**（v1.24 · 2026-10-29）：用户「内容没有按照章节打开，导致一首歌显示的时长是总时长，但是播放的实际只是一节的」。根因：收藏夹接口对多 P 视频只下发聚合时长（《Java入门》200 P → `285164s`），`biliResolveCid` 的 view 应答 `data.cid` 是第 1 P（`627s`），显示与播放两个口径。包侧修法：收藏夹条目自带的 `page`（分 P 数）> 1 才多打一次 `x/player/pagelist`，把每 P 展开成一条曲目（`id = bvid@cid`、`interval = 该 P 时长`、`name = 章节 · 视频标题`、封面优先 `first_frame`）；单 P 零额外请求；pagelist 失败退回聚合条目；翻页收敛按条目数算。`META_REVISION` 15 → 16，`tests/bili-fav-multipart.test.ts` 4 条新增 + 原 9 条不回归，`tsc` 0 错，全量 24 files / 417（kg 502 上游 flake）；真机展开 200 条、末条 10524s。包版本 meta `2026102901`，只动数据包，装后需重新同步歌单（DESIGN R50 / §0.3-W-AE） |
| B39 | **设置里的「AI 模式」与「接口配置」合并为一页两步**（v1.24 · 2026-10-30）：用户「合并为一个页面，如果AI选择的本地模型精选则进行第二步接口配置(修改为模型配置)，否则现在看不出来这两个的联系性」。① qt-uniappx：`qt-settings-overview.uvue` 两行并一行「AI 与模型」（摘要 = 引擎 + 生效模型，删掉内联 `showAiMode`/`openSheet`）；`pages/ai-providers/index.uvue` 加「第 1 步 · 选 AI 引擎」单选卡 + 仅 `local` 展开的「第 2 步 · 模型配置」，非 `local` 显示收起说明与一键切换；标题/`pages.json`/服务层两处报错文案同改；`onShow` 对账模式。② qt-pc：`AiSection.tsx` 两行改两步、「推荐口味」移到两步之后、`SettingsPage.tsx` 导航标签改「AI 与模型」。验证 `tsc --noEmit` 0 错、`npm run check` 全绿（DESIGN R51 / §0.3-W-AF） |
| B40 | **qq word 线命中率低：上游 1QPS 限流被当成「这首没有」**（v1.24 · 2026-10-30）：用户「那按照上面的把word根据mid的放宽松些吧」。真因不是检索键太严，而是 `https://a.aa.cab/qq.music` 在 200ms 内连发会回 `code=1 请求过于频繁`（带 `data.retry_after_ms`），而声明式执行器 `runHttpLine` 只发一次、`require` 不满足就换下一级。修法：`src/lines/declarative.ts` 新增 `busyWaitMs`/`sleepMs`/`BUSY_MAX_ATTEMPTS=3`/`BUSY_FALLBACK_WAIT_MS=250`/`BUSY_JITTER_MS=300`，只在「限流」时按端点提示等待重试（叠加 0~300ms 抖动避免并发二次相撞），真没货仍一次即止、重试不改请求键。实测热歌榜 top20×3 档：word 40/60 → **56/60**、mid 45/60 → 55/60、0 错版；并发 12 单 1/12 → 7/12。测试新增 2 条限流用例，`tsc` 0 错、全量 411 passed / 8 failed（既有真实网络用例）。包版本 play `2026103001`（meta 未动），提交 `a7858b2`（DESIGN R52 / §0.3-W-AG） |
| B41 | **qq 链首线从「只服务 flac24bit」扩到四档：128/320/flac 也走 mid 直取**（v1.24 · 2026-10-30）：用户「mid 直取那条线也扩到四档（现在只服务 flac24bit…）可以扩展」。原状是 2026-10-19 的收窄（「mid 一旦存在就接管整个请求，低三档会 404」），代价是 128/320/flac 全押在词检索上——吃 1QPS 限流（B40）且带错版风险。复测否掉旧口径：16 首×128/320/flac = 48 单，mid 直取 **48/48**、同批 word 47/48（唯一漏《吻别》128），耗时同级（870~1950ms vs 690~1560ms），mid 按 id 取链不检索故 0 错版。修法：`src/chain-config.ts` 线对象改 `id:"qq-world-mid"` + `qualities` 四档 + `qualityMap` 128→0/320→1/flac→4/flac24bit→5，链序 `qq-world-mid → qq-world-search3 → qq-stellarwave`；**摘除 `qq-yuxi`**（扩档后每档 4 条声明超 `maxLinesPerQuality:3`，且 yuxi 在 QQ 24/24 全灭）；`chainRevision` 43 → 44（安卓宿主据此判是否重下 chain.json）。测试同步改名/补 `type=0`、`type=1` 断言/「方案收敛」改断言链尾 `qq-stellarwave` 与 `chains.qq.length===3`。`tsc` 0 错、全量 23 files/418 条 = 8 failed / 410 passed（与基线一致）。包版本 play `2026103002`（meta 未动），提交 `e9a47bf`（DESIGN R53 / §0.3-W-AH） |
| B42 | **快速切歌被 qq 限流放大成「经常跨源kw」：瞬时全灭不再计内容 miss**（v1.24 · 2026-10-31）：用户「我现在使用qt-pc和当前最新的音源包，发现经常出现跨源kw的情况，帮我看看为什么」，结论确认后批准「需要，只提交本地和本地打包」。根因三层叠加：a.aa.cab 有效吞吐 ~1req/1-2s，快速切歌/并发取链时 mid+word 两线（同一端点）互抢配额；端点还间歇回 `code=1 msg="获取失败"`（无 retry 字段），B40 只把「频繁/busy」纳入重试、这条一次即止；档内全灭 trace 记「空」，「空」不在 `isNetworkOnlyFailure` 白名单 → 当内容 miss 计入降级，3 连触发 60s「降级中」先走跨源（kw 并行先命中 ~0.2s），且 cross 命中不清降级、窗口满 60s——偶发限流放大成整段队列刷 cross:kw。修法（qt-sources）：① `src/lines/declarative.ts`「获取失败」与限流同口径瞬时重试（≤3 次，retry_after_ms 或兜底 250ms + 0~300ms 抖动），耗尽返回 `err:瞬时未命中(重试N次)` 标记而非空串——**不抛错**，`runTimed` 会把 rejection 吞成 fallback 空串（实测抛错路线 trace 仍记「空」）；② `err:` 本在 play-url.ts 网络类白名单 → 全灭不再计 miss、不触发降级；③ `src/actions/play-url.ts` `crossFirstLineUrl` 对 `err:` 加守卫不当 URL 去 Range 预检（防误导记「死链」）。回归：source-scripts 3 条 + playurl-cross e2e 1 条（限流全灭 5 连击不降级、trace 打 [网络]；桩链必须带 `require:{code:0}` 否则限流应答过闸进 pick 返回空串走不到重试分支）；全量 423 条 422 passed（唯一失败=kg 502 已知 flake）。包版本 play `2026103101`（meta 未动、chainRevision 维持 44），提交 `6287a4a` 不推送（DESIGN R55 / §0.3-W-AI） |

| B43 | **所有歌曲列表一次性加载完毕，不再滑动续页**（v1.25 · 2026-10-31）：用户「把歌单详情列表、每日新歌、排行榜等全部都改为一次性加载完毕，不要有滑动加载，以及底部不要出现已经到底了」。改法：`src/hooks/usePagedList` 新增 `mode: "all"`（一次性把整组拉完再渲染，`maxPages` 作为护栏：搜索 12 / 每日新歌 20 / 专辑 40 / 歌单 40×30 / 歌手与电台 60），八个页面（专辑 / 每日新歌 / 音频节目 / 歌单广场 / 搜索 / 反馈列表 / 歌手 / 每日推荐）切到该模式并删掉全部滚动哨兵与「已经到底了」终态文案；`PlaylistsPage` 自研的无限滚动整段删除改走 hook；`components/discovery/Skeletons.tsx` 新增共享 `LoadBar` / `ListLoadProgress`（数据已在屏上、只是还在续拉时用，不再叠骨架，消除屏闪）。**零新增护栏与客户端过滤的冲突**：原逻辑在第 2 页整页被客户端规则过滤时会把 `acc.length === before` 当成「没有更多」提前收尾，新增 `emptyStreakLimit?: number`（默认 1，`AlbumPage` 传 2）——连续 N 页零新增才收尾；该选项必须让 `loadPage` 回 `{ list, hasMore }` 对象形式才生效（数组形式的 `hasMore` 只能按 `length >= pageSize` 猜）。测试改写 `search-page-pagination` / `album-search` / `daily-page-sort`，新增 `paged-all.test.tsx` 锁默认 1 次行为；`clearPagedAllJobs()` 供 `beforeEach` 清模块级 cacheKey 缓存（否则串用例）。门禁 `npm run check` = **113 文件 / 1121 用例全过** | §3.7、§0.3-M |
| B44 | **播放页右键「分享歌曲」+ 分享卡内置下载二维码**（v1.25 · 2026-10-31）：用户「播放页右击增加个分享」→ 又「制作一个官网下载链接的二维码，放到分享图片的右下角」（下载页地址属私有配置，**真值不进仓库**，见 `docs/CONFIG.md`）。① `components/PlayingPage.tsx` 的 `buildMenu()` 首项加「分享歌曲」（`Share2` 图标、无曲目时禁用），`panel` 联合类型扩 `"share"`，浮层内包 `components/player/ShareCardPanel`（352 宽，`closeOnScroll={false}`）；② 修「右键浮层展示不全」——`components/common/ContextMenu.tsx` 的 `useClampedPoint` 原来只在首帧量一次 `getBoundingClientRect()`，而分享卡封面是 canvas（绘前 150px、绘后 220px 高）导致首拍放得下、画完越界；改为抽 `clamp()` + `ResizeObserver` 持续重夹（相同坐标返回 prev 避免白重渲染），并给 `FloatingPanel` 加 `maxHeight: calc(100vh - 16px)` 与 `overflow-y-auto`；③ 新增 `components/player/share-qr.ts`：29×29 / ECC M 矩阵（segno 生成，version 3）以字符串常量编译进前端，`drawShareQr(ctx, x, y, block)` 铺白底后逐格 `fillRect`（`SHARE_QR_QUIET = 4` 安静区），**刻意不导出 URL 常量**——矩阵与 URL 必须整体重生成，留常量只会让人改 URL 忘重生成、或把私有域名再提交回来；卡片底部区高 46→96，左下三行「轻听音乐 / 扫码下载客户端 / QuietMusic」、右下 64×64 二维码。测试：`tests/share-qr.test.ts`（矩阵 29×29、finder pattern、定时图样、深模块总数 424 作校验和、`drawShareQr` 几何与 `save/restore` 成对）、`tests/share-card-panel.test.tsx` 加「卡片右下角画了下载二维码」、`tests/floating-panel-clamp.test.tsx` 4 例（假 `ResizeObserver` + spy `getBoundingClientRect`：首拍不动 / 变高后重夹 / 横向重夹 / `maxHeight`）、`tests/playing-page-context-menu.test.tsx` 加分享项。独立验证：矩阵渲染成图用 jsQR 解码成功；headless Chrome 跑真组件导出 PNG 再解码同样成功。门禁 `npm run check` = **125 文件 / 1231 用例全过** | §3.7、§0.3-M |
| B45 | **听歌热力图短档改横向月历 + 换档不再清空内容**（v1.25 · 2026-10-31）：用户「为什么近30天的和近1年的大小不一致」。根因：`components/mine/ListenHeatmap.tsx` 的格子边长按「列数越多越小」阶梯（≤6 周 24px / ≤14 周 20px / 其余 15px），30 天 5 列因此 24px（约 130px 宽）、一年 53 列 15px（约 950px 宽），同一组件两种尺度。按用户选择改为**短档（≤31 天）走横向月历、长档保持周列**：`lib/listen-heatmap.ts` 新增 `buildListenMonthGrid(points)`（直接把周列的每一列当作月历的一行，行=周、每行 7 格），组件新增 `days?: number`，`MONTH_LAYOUT_MAX_DAYS = 31` 时切月历分支——顶部「一…日」表头 + `gridTemplateColumns: repeat(7, cell)` 网格，格子恒 28px（窄窗最小 18px），骨架也分两支；长档保留星期栏与月份刻度。同时 `ListenTrendSection` 换档改为「保留旧内容 + 压暗 + 顶部 `LoadBar`」，不再清空重画（消除屏闪）。测试 `tests/listen-heatmap.test.tsx` 新增 6 例（行=周、每行 7 格、与 columns 逐行相等、首行补空位、空数据、`days={30}` 出 7 列表头且格数 `ceil(30/7)*7`、`days={365}` 无表头、不传 `days` 保持旧行为）。门禁 `npm run check` = **123 文件 / 1219 用例全过** | §3.21.6、§0.3-M |
| B46 | **更新弹窗的「更新说明」支持富文本**（v1.25 · 2026-10-31）：用户「qt-pc 的升级通知也要支持富文本格式」。后端 `versionInfo` 一直按 HTML 下发（移动端 `qt-uniappx/uni_modules/qt-ui/components/qt-upgrade-popup/qt-upgrade-popup.uvue:16` 就是 `:html="info.versionInfo"`），PC 原来用 `<p className="whitespace-pre-wrap text-sm text-muted-foreground">` 整段当纯文本，标签会原样露出来。改法：`components/update/UpdateDialog.tsx` 换用 `RichText`（`lib/richText.tsx` —— 与消息中心、首次启动免责声明同一套解析器：先解析成节点树再用 React 元素渲染、标签与属性白名单、`<script>/<style>/<iframe>/<object>/<embed>` 整段剔除、非 http(s) 链接丢弃，**不用** `dangerouslySetInnerHTML` 故注入面为零）；说明为空仍回落「暂无更新说明」；外层 `max-h-[40vh] overflow-y-auto` 限高滚动，长说明不会把「立即更新 / 暂不更新 / 浏览器下载」顶出可视区。测试 `tests/update-dialog-richtext.test.tsx` 5 例。门禁 `npm run check` = **126 文件 / 1236 用例全过** | §3.13、§0.3-M |
| B47 | **标题栏入口重排 + 「外观」提为一级页 + 设置文案精简 + 教程条置顶**（v1.25 · 2026-10-31）：用户「顺序改一下，用户头像、通知(把那个图标改为铃铛)、设置、皮肤(把设置里面的外观删掉，改为这个按键进去)」；「qt-pc现在设置里面文字描述太多了，精简一点」；「把这个放到这个页面的最上面，可以换个背景色强调一下」；「这个右边已注册那个是不是可以不保留」。① `components/TitleBar.tsx` 右侧改为「头像 → 通知 → 设置 → 皮肤 → 窗口控制」，通知图标 `MessageSquare` → `Bell`（`components/mine/MessagesPopover.tsx`，aria-label 仍是「消息中心」），新增 `Palette` 皮肤入口指向新一级路由 `/appearance`；② 新 `components/AppearancePage.tsx` = `PageContainer title="外观"` + 复用 `settings/sections/AppearanceSection`（**不写第二套控件**），`lib/router.tsx` 加 `appearanceRoute` 并给 `settingsRoute` 加 `beforeLoad` —— `/settings/appearance` 旧地址 `throw redirect({ to: "/appearance" })`，设置页 `SECTION_TITLES` 与命令面板 `SETTINGS_SECTIONS` 同步删「外观」、`PAGES` 增「外观与皮肤」；③ 设置各分节长文案精简：14 个分节文件 + `lib/ai-mode.ts` 共 **93 处**改写（保留格式列表、MB 范围、并发数、「仅影响之后的任务」等硬信息，删场景铺陈与重复解释），`GeneralSection.tsx` 的「已注册为可选播放器」状态行改为仅在已注册时显示「当前默认：…」；④ `settings/sections/SourcePackageSection.tsx` 把页中部的「如何设置音源」整块提到页顶，改为 `border-primary/25 bg-primary/8` 强调条 + 右侧「查看教程」胶囊（未配置 siteUrl 时不渲染）。测试：`tests/titlebar-entries.test.tsx` 2 例、`tests/settings-appearance-entry.test.tsx` 2 例、`tests/source-setup-banner.test.tsx` 2 例。门禁 `npm run check` = **129 文件 / 1242 用例全过** | §5.3、§0.3-M |
| B48 | **音源包产物瘦身 34%/52%，取链与音质面零变化**（v1.25 · 2026-10-31）：用户「现在qt-sources打包出来的文件越来越大了，能优化一下吗」，授权「只提交本地和本地打包」。根因：每个 LX 脚本在播放包里存两份——`vendored/<id>.wrapped.js` 可执行体 + `?raw` 整份原文副本（rawScript），六份副本 465,198 字符、占包体三成。rawScript 的真实消费者只有 `bridge.ts` 的 `parseHeader`（展示名/描述/版本/作者）与脚本自己按 LX 约定读首块头注释（stellarwave 的 `@tx_cookie`/`@wy_cookie` 决定申报音质档位），故只传头部注释块即语义等价。改法：① `scripts/gen-lx-vendor.mjs` 增出 `vendored/heads.ts`（由原文首块注释生成，勿手改），`src/schemes/lx-host/sources.ts` 六个 `?raw` 导入改用它；② `scripts/build-sources.mjs` 对 meta 包加 esbuild 整包压缩（`charset:utf8`/`format:esm`/`legalComments:none`），play 包不做整包 minify（会毁 restore 的逐字节混淆体并让 `OPEN_RE`/`CLOSE` 定位失配）。回归：新增 `tests/lx-raw-head-sufficiency.test.ts` 12 条（头部块逐字节一致 / 解析面等同 / 宿主注册面与全文一致）；`check-lx-bodies` 6/6、离线与入口冒烟全绿、`tsc --noEmit` 干净、全量 433 条仅 kg 502 已知 flake、真网 12 条平台×档位新旧包 0 差异。体积：play 1,580,227 → **1,035,000 B**、meta 413,988 → **200,544 B**、chain.json 不变（chainRevision 44）；版本 play/meta `2026103102`，qt-sources 提交 `d653adc`（不推送，DESIGN R59 / §0.3-W） |
| B49 | **酷狗收藏歌单恢复加载：签名接口的旧 iPhone UA 被 20028 风控**（v1.25 · 2026-11-01）：用户「酷狗的获取歌单详情接口好像又用不了了」→「说错了，是导入的收藏的歌单列表」。根因不是上游改版：`mobiles.kugou.com` 的签名接口 `special/song_v2`、`special/info_v2` 出站带的是老 iPhone UA（iOS 11 / Safari 604.1），被酷狗风控后恒回 `status=0 / errcode=20028`「您操作太频繁了，请稍后再试」。同一 URL 只换 UA（iOS 17 / Android / 酷狗 App）立刻恢复正常，说明判据是 UA 而不是真限流；受影响面只有签名通道，所以表现是「收藏页里 collection_ 形态的 kg 歌单点开报酷狗歌单加载失败」，而数字 specialid 与字母短码两条路径照旧可用。修法：`KG_MOBILE_UA` 升到 iOS 17 移动 UA + `kgMobileRequest` 遇 `errcode 20028` 换备用 Android UA 重试一次（只重试一次）。新增 `qt-sources/tests/kg-mobile-ua.test.ts` 3 条回归；真网 6 个已收藏 kg 歌单全部恢复；meta/play 版本 `2026110101`（qt-sources 提交 `735f8fd`，未推送） | §0.3-W |
| B50 | **酷狗云歌单改用公开全球 id：收藏的云歌单未登录也能取曲目**（v1.25 · 2026-11-01）：用户「这个歌单打开还是没有歌曲」（收藏页里的 KGTEST）。现象：本账号云歌单（裸 listid，如 `5`）点开能打开但 0 首。根因：云歌单只有两条读法 —— 凭登录态走 `get_other_list_file_nofilt`（`global_collection_id` 需 uid 才拼得出 `collection_3_{uid}_{listid}_0`），或走公开全球 id；宿主当时 `sourceAuth.accounts` 为空（2026-10-31 21:46 全部音源凭据被清空，宿主侧只有显式退出登录会清、无自动清空路径），故私有口径恒空，且旧行为静默返回空歌单。修法：① `kgAccountPlaylists` 下发 `list_create_gid`（缺省回退裸 listid），收藏后走公开 `collection_` → `song_v2`，未登录可读；② 未登录 + 裸 id 且 HTML 兜底无内容时显式报「酷狗云歌单（id=…）需要登录酷狗后才能读取」，不再静默空。真网：`collection_3_2581673120_5_0` → KGTEST 15 首（未登录）、裸 `5` → 新报错。回归 `qt-sources/tests/kg-cloud-playlist.test.ts` +2 条（共 5）；`tsc --noEmit` 干净、vitest 25 文件 / 438 条仅 kg 502 已知 flake；版本 meta+play `2026110102`，提交 `39f53bd`（未推送）。遗留：已存的老条目（`kg:5`）需登录一次，重新同步后换成公开 id 即免登录 | §0.3-W |

| B51 | **酷狗分享短码歌单修「打开只有 10 首」：先用 t1 302 换公开全球 id 走 song_v2**（v1.25 · 2026-11-02）：用户「酷狗音乐本地打开只有10首」（收藏的「九龙子赑屃喜欢的音乐」头部写「共 10 首歌」，真实 175 首）。根因：短码分页走的 `m3ws.kugou.com/zlist/list?chain=<code>` 对部分分享节点**把首页钳到 10 条、count 一并改小、还不认 `page` 参数**（page=1..4 回包字节级一致），防卡死的「首页 hash 未变即止」第 2 页就 break。修法：短码先 GET `https://t1.kugou.com/<code>`（`redirect:"manual"`）取 302 Location 里的 `global_collection_id`（`collection_3_{uid}_{listid}_0`），命中就走既有 song_v2 全量通道（`pagesize=1000` + 翻页），对外 id 仍是短码；换号失败（老宿主不支持 manual / 无 Location / 无 id）自动退回原 zlist 分页。新增 `parseChainCollectionId` + `kgChainToCollectionId`，兜底正则改 `collection_\d+(?:_\d+)+`（原写法截掉尾部 `_0`）。真网：`akF7bdzxV3` 175 首（原 10）、`tJnW20zxV3` 549、`collection_3_2004554843_3_0` 314、`gcid_3z1e5dx95z3z01c` 22、`5033052` 236。回归 `qt-sources/tests/kg-chain-playlist.test.ts` 5 条；门禁 `tsc --noEmit` 干净、vitest 26 文件 / 443 条仅两条真网上游 flake（kg 502、qq flac24bit `verifyAudio`，`git stash -u` 在 `39f53bd` 上可复现）；版本 meta+play `2026.11.1.3`（`2026110103`），qt-sources 提交 `f0db1e2`（未推送） | §0.3-W |

---

## 1. 项目概述

### 1.1 项目背景

轻听 PC 版是一款面向 Windows 用户的轻量级桌面聚合音乐播放器。产品目标是提供一个界面现代、启动快、资源占用低、支持皮肤自定义和桌面歌词的在线聚合与本地离线播放工具，同时预留音源扩展能力，当前沿用 qt-uniappx 已支持的 wyy（网易云）、qq（QQ音乐）、kw（酷我）、kg（酷狗）四大音源；WebDAV 和自建音乐服务作为后续扩展。

### 1.2 产品定位

轻听 PC 版的核心定位是：

1. 轻量：安装包小、启动快、内存占用低。
2. 好看：支持主题、皮肤、封面取色和自定义歌词样式。
3. 好用：覆盖常用音乐播放器功能，交互简洁。
4. 可扩展：在线聚合优先，复用移动端四大音源能力，PC 增强本地文件与下载管理。
5. 高性能：音频播放、扫描、频谱分析交给 Rust 处理。

### 1.3 目标用户

| 用户类型 | 核心诉求 |
|---|---|
| 本地音乐用户 | 管理本地文件夹，快速播放 MP3、FLAC 等格式 |
| 音乐爱好者 | 高质量播放、歌单、收藏、播放历史 |
| 皮肤定制用户 | 自定义界面、桌面歌词、颜色和字体 |
| Windows 用户 | 托盘、全局快捷键、媒体键、开机自启动 |
| 高级用户 | 频谱、无缝播放、淡入淡出、输出设备选择 |

---

## 2. 产品目标与范围

### 2.1 产品目标

| 目标 | 说明 |
|---|---|
| 启动速度 | 冷启动到首帧可交互不超过 1.5 秒 |
| 空闲内存 | Rust 主进程不超过 80MB，全部进程（含 WebView2 子进程）不超过 300MB |
| 播放 CPU | 常规播放不超过 3%（开启频谱不超过 6%） |
| 歌词同步误差 | 不超过 50ms（主窗口最小化时同样成立） |
| 无缝播放间隙 | 不超过 20ms（同采样率相邻曲目） |
| 安装包体积 | NSIS 安装包不超过 15MB（不含 WebView2 运行时） |
| 用户体验 | 一次点击内完成播放、暂停、切歌等常用操作 |

> 内存指标的口径与拆分理由见 §4.1。

### 2.2 本期范围

本期重点实现：

1. Tauri 2 桌面壳
2. React 前端界面
3. Rust 音频播放核心
4. 四大音源 Rust Provider：网易云、QQ、酷我、酷狗
5. 搜索、歌单广场、排行榜、新歌速递、热门搜索、歌手、专辑
6. MV 列表与 MV 播放
7. 歌词、歌词翻译、播放地址解析、音质选择、同歌换源
8. 本地音乐扫描、下载管理、离线播放
9. 本地歌单、收藏、播放历史
10. Astral 账号、Token 刷新、收藏增量同步
11. 反馈、消息中心、公告
12. 主题与皮肤自定义
13. 桌面歌词
14. 系统托盘、全局快捷键、媒体键
15. 听歌统计与匿名诊断上报
16. Windows 更新与版本校验
17. 频谱可视化、封面取色、无缝播放等增强能力
18. 每日推荐（按本机播放历史 + 收藏算出**风格画像**、再按风格多维综合的跨源推荐，三种方式 × 三种口味；无记录时用**风格种子**冷启动，见 §3.21.1）与每日新歌（音源最新流，见 §3.21.1.1）
19. 客户端直连大模型（「AI」设置分节 + 多套 OpenAI 兼容接口配置档，见 §3.21.9）

> **范围分层（修订 A6）**：上述 1–16 项与 18–19 项构成「首个可用版本」的验收门槛；第 17 项以及无缝播放、淡入淡出、均衡器、输出设备切换属**增强项（P2）**，与 §6 优先级表一致。增强项未完成不阻塞发布，但需求中给出的相关量化指标（如「无缝播放间隙 ≤ 20ms」）仅在该项交付后才纳入验收。

### 2.3 暂不做范围

以下内容不在本期范围：

1. 不新增非官方爬虫接口；第一版仅沿用当前移动端已有公开音源接口。
2. 第一版沿用当前移动端公开音源接口，仅限个人学习交流；商业发行前必须替换为官方或授权接口。
3. 不做移动端和网页端。
4. 不做云同步服务。
5. 不做社交评论、私信等社区功能。
6. 不支持 M3U 导入。

---
### 2.4 当前代码接口基线

本需求基于以下两个既有目录的能力制定：

| 目录 | 角色 | PC 版复用方式 |
|---|---|---|
| `qt-uniappx` | 轻听移动端，包含四大音源适配、播放、下载、收藏、本地歌单、反馈、通知、更新等能力 | 将其音源请求与数据模型移植为 Rust Provider；复用功能范围和交互习惯 |
| `astral` | 轻听后端，提供账号、收藏同步、反馈、通知、更新、统计等服务 | PC 直接对接现有 `/api/v1/app/**` 接口，不重复建设账号体系 |

#### 2.4.1 音源能力基线

当前 `qt-uniappx` 支持的音源 ID 为：

```text
wyy = 网易云音乐
qq  = QQ音乐
kw  = 酷我音乐
kg  = 酷狗音乐
```

当前能力包括：

1. 歌单分类与歌单广场
2. 推荐歌单
3. 新歌速递
4. 排行榜与排行榜详情
5. 热门搜索词
6. 歌曲、歌单、歌手、专辑搜索
7. 歌手歌曲分页
8. MV 列表与 MV 播放地址
9. 歌词与部分音源歌词翻译
10. 播放地址解析
11. 封面补全
12. 播放地址 10 分钟缓存与失效重取
13. 128k / 320k / FLAC 音质选择
14. 同歌多源手动换源和跨音源替代

#### 2.4.2 Astral 后端接口基线

基础地址来自 `qt-uniappx/services/config.ts`，路径前缀为 `/api/v1`。认证使用 `satoken` 请求头，响应结构为 `QtRestResp{code,msg,data}` 或宿主 `Result{code,msg,data}`。

PC 端第一版必须对接以下现有接口：

| 模块 | 接口 |
|---|---|
| 账号 | `POST /app/user/login` |
| 账号 | `POST /app/user/register` |
| 账号 | `POST /app/user/logout` |
| 账号 | `POST /app/user/refresh` |
| 账号 | `GET /app/user/me` |
| 账号 | `POST /app/user/update` |
| 账号 | `POST /app/user/upload` |
| 账号 | `POST /app/user/email` |
| 账号 | `POST /app/user/changePass` |
| 签到 | `POST /app/user/daka` |
| 签到 | `GET /app/user/dakaInfo` |
| 签到 | `GET /app/user/dakaInfoByMonth` |
| 收藏 | `POST /app/user/like/song` |
| 收藏 | `POST /app/user/like/playlist` |
| 收藏 | `GET /app/user/like/changes?since=` |
| 收藏 | `GET /app/user/like/list?page=&size=` |
| 反馈 | `POST /app/feedback/submit` |
| 反馈 | `GET /app/feedback/my` |
| 反馈 | `GET /app/feedback/public` |
| 反馈 | `GET /app/feedback/{id}` |
| 反馈 | `GET /app/feedback/{id}/replies` |
| 反馈 | `POST /app/feedback/reply` |
| 通知 | `GET /app/message/active?versionCode=&channel=pc` |
| 通知 | `GET /app/message/center?channel=pc` |
| 通知 | `GET /app/message/unread-count?channel=pc` |
| 通知 | `POST /app/message/read-ack` |
| 更新 | `GET /app/update?type=1103/1104/1105&version=&channel=`（按编译目标） |
| 更新 | `GET /app/version/check?type=&version=&versionName=` |
| 加速 | `GET /app/github/accels` |
| 统计 | `POST /app/stat/report`，事件 `ut=app-windows/app-linux/app-macos`（按编译目标） |

收藏同步必须采用现有增量方案：

1. 单条收藏或取消收藏时调用 `like/song` 或 `like/playlist`。
2. 使用 `updatedSeq` 作为用户维度同步游标。
3. 常规同步调用 `like/changes?since=cursor`。
4. 首次登录或游标丢失时调用 `like/list` 全量分页拉取。
5. 旧的 `getLikeList` 与 `uploadLikeList` 后端已删除，PC 新客户端不得再调用。

#### 2.4.2.1 接口实测结论（修订 A1，对照 astral 源码核对）

以下 4 条在原文中未写明，但会直接决定实现是否跑得通：

1. **认证头是 `satoken`**，不是 `Authorization: Bearer`。所有 App 端控制器都以 `@RequestHeader("satoken")` 取值，`qt-uniappx/services/http.ts` 亦如此。
2. **`/app/update` 的 `version` 参数传的是 `versionCode` 的数字字符串**（后端 `Long.parseLong(version)`）。传 `"1.0.0"` 会被判为格式错误并返回空，等于「永远没有更新」。`versionName` 只在 `/app/version/check` 中单独传。
3. **`/app/update` 只返回 `is_published=1` 且版本号更高的记录**；`/app/version/check` **不过滤** `is_published`，因此本地未发布的测试版本也能通过「官方版本校验」，可用于发布前自测。
4. **更新包校验字段后端已存在**：`qt_app_update` 已有 `md5` 与 `file_size` 两列，`browser_url`（浏览器下载链接）与 `is_github`（GitHub 加速开关）也已落地。PC 端可直接使用，**不需要后端改造**。

响应包装器有三种（`QtRestResp` / `FeedbackRestResp` / `Result`），字段结构一致为 `{code, msg, data}`，业务成功码为 `200`（兼容 `0`），`401` 表示登录失效需刷新 token。

PC 端**需要后端配合的只有一项**：反馈平台标识走统一客户端系统头 `X-App-Ut: app-windows`（与统计事件 `ut` 同值，后端 `ClientHeaders` 已支持该枚举，`X-Platform` 仅后端为兼容遗留客户端保留的兜底头，PC 客户端不再发送），但管理端展示与数据字典（`dict-init.sql`）中若要显示「Windows」文案，需补一条字典数据。

#### 2.4.3 接口适配状态

| 差距 | 当前状态 | PC 适配要求 |
|---|---|---|
| 统一平台插件 | 两端使用同一插件清单、能力与路由 | PC 使用隔离的引擎窗口和 Rust 原生网络桥 |
| Astral 不承载音乐内容 | 后端只有账号、收藏、反馈、通知、更新、统计 | PC 不要求 Astral 新增音乐内容代理 |
| 通知渠道 | 后端已支持 `channel=app/pc/web/all` | PC 消息接口固定传 `channel=pc` |
| 更新接口已支持多平台 | `type=1101/1102/1103/1104/1105` | PC 按编译目标使用 `type=1103`（Windows）/ `1104`（Linux）/ `1105`（macOS） |
| 反馈平台标识 | 移动端走 `X-App-Ut: app-android / app-ios` | PC 按编译目标走 `X-App-Ut: app-windows / app-linux / app-macos`（与统计 `ut` 同值，后端已支持这三个值；`X-Platform` 仅后端兼容兜底，客户端不再发送） |
| 统计平台 | 后端已支持 `ut=app-windows / app-linux / app-macos` | PC 统计事件按编译目标传对应 `ut` |
| 音源显示名 | 代码中默认“音源一/二/三/四” | PC 支持中性名与真实名切换，默认与移动端一致 |

---

## 3. 功能需求

## 3.1 音源切换（Music Source）

### 需求描述

首页平台列表来自已启用的插件。官方平台包含网易云、QQ、酷我、酷狗、哔哩哔哩、咪咕、波点及汽水，每个平台可独立启停、更新、固定、回退或卸载。第三方可提供声明式 HTTP 平台、MusicFree 平台或为已有平台补充 LX 播放线路。

覆盖升级时按旧安装记录迁移已启用的官方平台及可识别的线路偏好，目录中缺少的版本保留待迁移状态。收藏、歌单、下载、历史、账号与原曲目标识沿用原记录。第三方脚本由用户在插件中心重新选择并确认。本地音乐可独立使用。

### 功能点

1. 顶部显示当前音源。
2. 在已启用的平台及本地曲库间切换，按平台实际能力提供入口。
3. 音源选择持久保存，重启后恢复。
4. 切换音源不重载应用，不中断当前播放。
5. 首页、搜索、歌单广场、排行榜、新歌、MV 页面按当前音源刷新。
6. 支持“全部音源”聚合视图，用于聚合排行榜、新歌和热门搜索。
7. 歌曲列表和详情标明原平台简称，缺少简称时使用全名。实际播放线路单独展示。
8. 播放队列允许混合不同音源的歌曲。
9. 播放页支持手动换源：
   - 从用户已允许的原平台及跨平台线路选择，按目标平台匹配同一录音。
   - 支持仅用一次、记住单曲选择和恢复自动，保留队列中的原平台、曲目 ID 和收藏。
   - 换源后保持播放进度。
10. 音质切换失败时，可自动尝试其他音源搜索替代版本。
11. 音源请求失败时显示错误提示和重试入口。
12. 单个音源失败不影响其他音源和本地播放。
13. 轻听账号登录状态与音源状态分离：
    - Astral 账号用于收藏同步、反馈、签到、消息中心。
    - 平台账号由各自插件提供能力，数据访问与播放分别授权。切换或注销账号后旧结果失效。
14. 每个平台分别配置线路顺序、禁用、可下载、可借用、跨平台候选、歌词和封面来源。用途与音质组合优先，其次按音质、用途和通用顺序。
15. 允许添加匿名 HTTP 线路，配置名称、支持音质、GET/POST、请求字段、响应路径和音质映射。可预览已保存的有效顺序。
16. 支持原平台优先、音质优先、严格音质和自定义顺序。单次取链对每个目标至多匹配一次，跨平台借用仅执行指定线路。
17. 轻听账号可按平台手动上传公开偏好，下载先进入草稿。并发冲突要求重新读取。自定义接口、登录授权和单曲选择只保存在设备上。

### 当前接口能力基线

PC 端需要覆盖 `qt-uniappx/services/music-api.ts` 中已经存在的能力：

| 能力 | 现有方法 | PC 要求 |
|---|---|---|
| 歌单分类 | `playlistCategories(source)` | 必须实现 |
| 推荐歌单 | `recommendations(source, category, page)` | 必须实现 |
| 新歌速递 | `latest(source, limit, offset)` | 必须实现 |
| 全部新歌 | `allLatest(limit, offset)` | 必须实现 |
| 排行榜 | `charts(source)` | 必须实现 |
| 全部排行榜 | `allCharts()` | 必须实现 |
| 排行榜详情 | `chartDetail(chart)` | 必须实现 |
| 歌单详情 | `playlist(id, source)` | 必须实现 |
| 热门搜索词 | `hotWords(source)`、`allHotWords()` | 必须实现 |
| 歌曲搜索 | `search(keyword, source, type, page, size)` | 必须实现 |
| 聚合搜索 | `allSearch(keyword, page, size)` | 必须实现 |
| 聚合搜索（合并去重） | `searchMerged(keyword, page, size, sources?)` → `{ list, full }` | 宿主统一合并 |
| 歌单搜索 | `searchPlaylists(keyword, source, page, size)` | 必须实现 |
| 歌手搜索 | `searchArtists(keyword, source, page, size)` | 必须实现 |
| 歌手歌曲 | `artistSongs(name, source, page, size)` | 必须实现 |
| 专辑搜索 | `searchAlbums(keyword, source, page, size)` | 必须实现 |
| MV 列表 | `videos(page, size, source)` | 必须实现 |
| MV 播放地址 | `videoUrl(id, source, quality)` | 必须实现 |
| 歌词 | `lyrics(song)` | 必须实现 |
| 歌词翻译 | `lyricTranslation(song)` | 必须实现，当前仅 `wyy` 有翻译 |
| 播放地址 | `playUrl(song, quality)` | 必须实现 |
| 封面补全 | `songCover(song)` | 必须实现 |
| 播放地址缓存失效 | `invalidatePlayUrl(song, quality)` | 必须实现 |

### 播放地址与音质要求

1. 支持音质：
   - `128`：标准
   - `320`：高品
   - `flac` / `flac24bit`：无损和高解析度。其他档位由插件声明。
2. 沿用现有播放地址有效期：10 分钟。
3. 播放地址超过 10 分钟后必须重新获取。
4. 播放失败时必须作废缓存地址并重新获取。
5. 重新获取仍失败时，提示“该歌曲暂时无法播放”。
6. 本地下载文件不参与 10 分钟失效判断。

### 合规要求

1. PC 版第一版沿用当前 `qt-uniappx` 的公开音源接口能力，定位与现有移动端一致：个人学习与交流使用。
2. 不绕过 DRM，不破解会员限制，不提供版权规避功能。
3. 不得将当前公开接口能力用于商业发行。
4. 若后续正式发行或商业化，必须替换为对应音源的官方或授权接口。
5. 展示平台清单声明的名称、简称和权限，安装前核对来源与版本。

### 验收标准

1. 逐个插件独立安装验证，所有平台关闭时界面可回到本地模式。
2. 切换音源后对应页面数据正确刷新。
3. 聚合榜单、聚合新歌、聚合热门词可以正确合并多音源结果。
4. 播放队列可以混合多音源歌曲。
5. 播放页换源功能可用，且换源后不从头播放。
6. 音质切换和跨音源替代逻辑可用。
7. 播放地址超时或授权失效后重新获取。播放、下载、预加载按各自的线路设置处理。
8. 上一版本回退和官方撤销处理保持用户选择。第三方插件无法替代官方 ID 或申请平台账号权限。
9. 官方登录线路只列出该平台原生音质的中文名称，旧档位别名仍可用于请求。普通线路按自身声明显示音质。
10. 作者可单独分发加密插件与解锁码。错误解锁码和密文损坏均应阻止加载，重启后插件回到锁定状态。
---

## 3.2 播放控制

### 需求描述

提供完整的本地音乐播放能力，包含基础控制、进度控制、音量控制、播放模式和播放队列。

### 功能点

1. 播放指定歌曲。
2. 暂停。
3. 恢复播放。
4. 停止。
5. 上一首。
6. 下一首。
7. 进度条拖动。
8. 拖动进度时显示预览时间。
9. 音量调节。
10. 静音。
11. 取消静音。
12. 播放模式：
    - 列表循环
    - 单曲循环
    - 随机播放
13. 记忆上次播放状态。
14. 应用启动后可一键恢复上次播放。
15. 支持无缝播放。
16. 支持淡入淡出。
17. 支持音量渐变。

### 验收标准

1. 常见格式可以正常播放。
2. 播放、暂停、切歌操作响应时间不超过 300ms。
3. 进度条拖动后播放位置准确。
4. 播放模式切换立即生效。
5. 应用异常退出后，再次启动可以恢复最近播放状态。

---

## 3.3 音频格式支持

### 需求描述

支持主流本地音频格式，并读取基础音频信息。

### 支持格式

| 格式 | 本期状态 |
|---|---|
| MP3 | 必须 |
| FLAC | 必须 |
| WAV | 必须 |
| OGG（Vorbis） | 必须 |
| M4A（AAC / ALAC） | 必须 |
| AAC（ADTS） | 必须 |

### 明确不支持的格式（修订 A5）

Rust 侧解码器（symphonia）不覆盖以下格式，本期**不实现**，遇到时按「不支持格式」提示并跳过，不计入缺陷：

| 格式 | 原因 |
|---|---|
| APE | 无 Rust 原生解码实现 |
| WMA | 同上 |
| DSF / DFF（DSD） | 同上，且需要专用输出链路 |
| TAK / TTA | 使用面极窄 |

如后续必须支持，需外挂 FFmpeg 或独立解码器，属范围外变更。

### 元数据字段

1. 标题
2. 艺术家
3. 专辑
4. 时长
5. 封面
6. 采样率
7. 比特率
8. 文件大小
9. 文件格式
10. 修改时间

### 验收标准

1. 支持格式可以正常播放。
2. 元数据读取失败时，使用文件名作为兜底标题。
3. 不支持格式给出明确提示。
4. 扫描不会因为单个文件异常而中断。

---

## 3.4 本地音乐库

### 需求描述

用户可以添加本地音乐文件夹，应用负责扫描、识别、管理和展示歌曲。

### 功能点

1. 添加音乐目录。
2. 移除音乐目录。
3. 启用或禁用某个目录。
4. 全量扫描。
5. 增量扫描。
6. 后台扫描，不阻塞界面。
7. 显示扫描进度。
8. 取消扫描。
9. 扫描完成后自动入库。
10. 监听文件夹变化，自动增量更新。
11. 识别失效文件。
12. 清理失效文件。
13. 打开文件所在位置。
14. 按标题、艺术家、专辑、时长、添加时间排序。
15. 支持文件夹视图。
16. 支持重复文件提示。
17. 支持歌曲批量选择。

### 验收标准

1. 添加目录后可以开始扫描。
2. 扫描过程中界面保持流畅。
3. 扫描进度可见，可以取消。
4. 文件被删除后，列表能标记为失效。
5. 10 万首歌曲规模下列表滚动不卡顿。

---

## 3.5 歌单管理

### 需求描述

歌单分为两类：

1. **在线歌单**：来自网易云、QQ、酷我、酷狗，可浏览、播放、收藏，不在本地编辑原歌单内容。
2. **本地歌单**：用户在 PC 端创建和维护，可添加任意音源歌曲和本地歌曲。

### 在线歌单功能

1. 按当前音源获取歌单分类。
2. 按分类分页获取推荐歌单。
3. 查看歌单详情。
4. 分页加载歌单歌曲。
5. 播放在线歌单。
6. 随机播放在线歌单。
7. 收藏在线歌单。
8. 取消收藏在线歌单。
9. 收藏歌单通过 Astral 多端同步。
10. 显示歌单封面、名称、播放量、简介。

### 本地歌单功能

1. 新建歌单。
2. 重命名歌单。
3. 删除歌单。
4. 设置歌单封面。
5. 编辑歌单简介。
6. 歌单排序。
7. 添加歌曲到歌单。
8. 从歌单移除歌曲。
9. 调整歌单内歌曲顺序。
10. 播放整个歌单。
11. 随机播放歌单。
12. 智能歌单作为后续扩展预留。

### 验收标准

1. 已声明歌单能力的平台可以分别加载分类和推荐。
2. 在线歌单详情和歌曲分页加载可用。
3. 收藏歌单可同步到 Astral。
4. 本地歌单创建、编辑、删除功能完整。
5. 歌单内歌曲顺序调整后持久保存。
6. 删除本地歌单不会删除本地音频文件。
7. 歌单操作有必要的确认提示。
---

## 3.6 收藏与播放历史

### 需求描述

用户可以收藏喜欢的歌曲，并查看最近播放和完整播放历史。

### 功能点

1. 收藏歌曲。
2. 取消收藏。
3. 查看收藏列表。
4. 按时间查看最近播放。
5. 查看完整播放历史。
6. 清空播放历史。
7. 删除单条播放历史。
8. 记录播放时间。
9. 记录实际播放时长。
10. 恢复上次播放现场。

### 验收标准

1. 收藏状态在列表和播放页保持一致。
2. 最近播放按时间倒序展示。
3. 清空历史前需要确认。
4. 历史记录可以按日期分组。

---

## 3.7 搜索

### 需求描述

提供快速搜索能力，支持当前音源搜索和聚合搜索。

### 功能点

1. 顶部全局搜索入口。
2. 搜索歌曲。
3. 搜索艺术家。
4. 搜索专辑。
5. 搜索歌单。
6. 搜索建议。
7. 搜索历史。
8. 清空搜索历史。
9. 当前音源搜索。
10. 全部音源聚合搜索。
11. **本地音乐库**高级过滤（修订 A7，仅对本地库生效，在线音源接口不提供这些维度）：
    - 时长区间
    - 文件格式
    - 是否收藏
    - 是否失效（文件缺失）
12. 本地库支持拼音与首字母匹配，如输入 `qt` 可命中「轻听」。
13. 搜索结果内批量操作（加入队列 / 加入歌单 / 下载）。
14. 搜索范围切换：当前音源 / 全部音源 / 仅本地。
15. 聚合搜索只查询已启用并允许聚合搜索的平台，可在插件配置中调整参与范围。停用搜索功能的目标也退出自动同曲匹配。
16. 聚合搜索的合并去重（修订 B11）：多源结果由宿主合并成**一条**列表，同一首歌（歌名归一化 + 歌手集合相同，跨源也算同一首）只出现一次；按相关性排序（标题完全匹配 > 前缀 > 包含，歌手匹配、元数据完整度、当前音源倾斜），伴奏 / 铃声 / 片段等版本默认丢弃（关键词本身就是这些词时保留）；界面**不出现来源分组头**，只在曲目行尾保留一个来源标记；滚到底按包侧回的「是否有任一源满页」续页，跨页不重复。
17. 搜索是**独立整页**（修订 B14）：标题栏只保留「打开搜索页」的入口按钮（不是输入框）；搜索页在没有关键词时呈现**搜索首页** —— 搜索历史（可点、可单条删除、可清空）与当前音源的热门搜索（两列带排名，前三名高亮；本地音源没有热搜时整块不出现），进入页面时输入框自动获得焦点；页签栏（歌曲 / 歌单 / 歌手 / 专辑）与「聚合搜索」开关只在**已经搜过**之后出现；「歌曲」页签右端有**播放全部**（把已加载的这批整批入队并从第一首起播，提示写明条数；无结果时不渲染）。搜索首页**不包含热门歌单**（歌单推荐见「歌单广场」）。

### 验收标准

1. **本地库**搜索结果在 1 秒内返回（10 万首规模）。
2. 在线搜索受网络影响，按单音源 10 秒超时处理，超时只影响该音源。
3. 聚合搜索可以合并多个音源结果，单音源失败不阻塞其他结果。
4. 搜索关键字支持大小写不敏感匹配，本地库额外支持拼音 / 首字母。
5. 搜索历史可清除。
6. 聚合搜索只使用设置里勾选的音源：未勾选的源不应出现在结果里，且不应该被发起请求（可用抓包 / 引擎日志核对）；勾选变化后下一次搜索立即生效，无需重启。
7. 聚合搜索结果是**一条**去重列表：同一首歌（含不同音源的同一首）只出现一次、没有「源名 + N 首」分组头、来源只体现在曲目行尾；继续下拉能翻到后面页的歌，翻到底不出现整页重复。
8. 点标题栏的搜索入口进入的是完整搜索页：能看到搜索历史与热门搜索（本地音源或接口失败时热搜整块不出现，不报错），输入框已获得焦点、可直接打字；未搜索时不应出现页签栏与「聚合搜索」开关，也不应出现「热门歌单」；点历史词或热搜词应直接发起搜索。搜出歌曲后点「播放全部」应把当前已加载的全部结果入队并从第一首开始播放。

---

## 3.8 主题与皮肤自定义

### 需求描述

用户可以自定义应用视觉样式。视觉配置分为两层，**不要混为一谈**（修订 A4）：

| 层 | 归属 | 说明 |
|---|---|---|
| **外观模式** | 用户偏好，本机生效 | 浅色 / 深色 / 跟随系统、字号缩放、是否启用封面取色、是否降低动效 |
| **皮肤** | 可分享的文件 | 颜色令牌、圆角、字体、播放条样式、背景图。**必须同时包含浅色与深色两套色板** |

这样切换系统深浅色时皮肤仍然生效；导入别人的皮肤也不会覆盖你的「跟随系统」设置。

### 功能点：外观模式

1. 浅色模式。
2. 深色模式。
3. 跟随系统模式（系统切换时实时跟随）。
4. 基础字号缩放（0.9× ~ 1.3×）。
5. 封面取色开关。
6. 降低动效开关（低性能设备关闭主题过渡、频谱、动态背景）。
7. Windows 11 云母 / 亚克力窗口效果开关（Win10 自动置灰）。

### 功能点：皮肤自定义

1. 自定义主色与主色前景色。
2. 自定义背景色、卡片色、弹层色。
3. 自定义前景色、次级文字色。
4. 自定义边框色、输入框色、焦点环色。
5. 自定义侧边栏底色。
6. 自定义歌词高亮色与未播放色。
7. 自定义频谱渐变色。
8. 自定义圆角。
9. 自定义字体（仅限本机已安装字体与内置字体）。
10. 自定义播放条高度、透明度、毛玻璃开关。
11. 自定义背景图：选择图片、模糊度、透明度、填充方式、叠加色。
12. 令牌锁定：锁定的颜色不被封面取色覆盖。
13. 基础 / 高级两档编辑器（基础只暴露主色、圆角、深浅、背景图）。
14. 实时预览，取消可还原。
15. 修改主色时自动推导前景色与悬停态。
16. 对比度不足时给出警告并可一键自动校正。
17. 皮肤导入。
18. 皮肤导出。
19. 另存为副本（内置皮肤只读）。
20. 恢复默认皮肤。
21. 皮肤切换动画（受「降低动效」控制）。

### 皮肤文件格式

| 形态 | 内容 | 用途 |
|---|---|---|
| `.ltskin.json` | 纯配置单文件 | 常规分享，可直接贴文本 |
| `.ltskin` | ZIP 包（`skin.json` + `preview.png` + `assets/`） | 需要携带背景图时使用 |

导入限制：单文件 ≤ 256KB，皮肤包 ≤ 8MB，单图 ≤ 4MB 且 ≤ 4096×4096；禁止脚本、禁止任何 `http(s)` 远程引用、禁止 `..` 与绝对路径。详细校验规则见 `DESIGN.md §9.5`。

### 内置皮肤

默认浅色、默认深色、纯黑（OLED 省电）、封面动态，共 4 套，只读。

### 验收标准

1. 切换外观模式或皮肤后不需要重启应用，且不出现白屏或闪色。
2. 系统深浅色切换时，当前皮肤自动切到对应色板。
3. 外观模式与皮肤分别持久保存；导入皮肤不改变外观模式。
4. 导出的皮肤可以在其他设备导入并呈现一致效果（字体缺失时回落默认字体并提示）。
5. 皮肤文件结构错误或字段非法时，回退默认皮肤并给出具体错误位置，应用不崩溃。
6. 深浅色模式下正文与背景的对比度满足可读性要求；封面取色不得破坏该对比度。
7. shadcn/ui 基础组件（按钮、输入框、弹层、滚动条等）全部跟随皮肤变化，不存在「只有自研组件变色」的情况。
8. 桌面歌词窗口与主窗口的皮肤保持同步。

### qt-pc 已交付的外观子集

外观页以本地用户偏好保存内置皮肤与自定义配色。用户可以分别调整浅色、深色模式的强调色、背景、表面、正文、次级文字和边框，并配置卡片边框、强调色风格、封面圆角和背景图显示强度。自定义字体作为本机数据导入。恢复默认会重置外观偏好并清理导入字体数据。首页区块可单独隐藏并调整顺序。

---

## 3.9 桌面歌词

### 需求描述

提供独立桌面歌词窗口，支持常驻桌面显示和精细样式配置。歌词窗口**独立于主窗口运行**：主窗口最小化或隐藏时，桌面歌词仍必须保持同步（修订 A3）。

### 功能点：窗口与交互

1. 独立透明窗口，无边框。
2. 置顶显示（其他应用全屏独占时被覆盖属系统行为）。
3. 不显示在任务栏、不抢焦点。
4. 拖拽移动位置，拖拽左右边缘调整宽度。
5. 记住窗口位置、尺寸与锁定状态；多显示器下位置失效时回落主屏。
6. 锁定歌词：锁定后鼠标完全穿透，点击直达桌面。
7. 解锁方式：全局快捷键、托盘菜单、主窗口按钮（**锁定后窗口不再接收鼠标事件，因此不提供「鼠标悬停解锁」**）。
8. 可选增强项（默认关闭，P3）：锁定状态下鼠标悬停时临时显示控制条。
9. 显示 / 隐藏桌面歌词。
10. 未锁定时显示悬浮控制条：上一首 / 播放暂停 / 下一首 / 字号 / 锁定 / 关闭。
11. 首次锁定时提示解锁快捷键。

### 功能点：内容与样式

1. LRC 逐行歌词。
2. 逐字歌词——**音源提供时可用**（当前仅网易云的 `yrc` 支持；QQ 的 `qrc`、酷狗的 `krc` 需解密，本期不做；酷我无稳定逐字接口）。无逐字数据时降级为整行渐变高亮。
3. 翻译歌词——当前仅网易云提供。
4. 音译歌词——当前仅网易云的 `romalrc` 提供。
5. 当前行高亮、平滑推进。
6. 渐变文字、描边、阴影。
7. 字号、字重、文字透明度、背景透明度调节。
8. 单行 / 双行显示模式切换。
9. 歌词时间偏移微调：±100ms 步进，支持直接输入；分「全局偏移」与「单曲偏移」，最终生效值为两者之和。
10. 无歌词时显示「暂无歌词」，纯音乐显示「纯音乐，请欣赏」。
11. 支持手动关联本地 `.lrc` 文件。
12. 桌面歌词样式与应用内歌词样式**各自独立配置**，互不影响。

### 验收标准

1. 桌面歌词窗口可以透明置顶显示，无黑色底或灰色阴影块。
2. 歌词与播放进度同步误差不超过 50ms；**主窗口最小化或隐藏时该指标同样成立**。
3. 锁定后鼠标操作穿透歌词，且可通过快捷键或托盘恢复。
4. 样式修改实时生效，无需重开窗口。
5. 位置、尺寸、样式、锁定状态重启后保持不变。
6. 逐字 / 翻译 / 音译在音源不提供时正确降级，不报错、不空白。
7. 歌词窗口自身 CPU 占用低于 1%。
8. 切歌时歌词在 300ms 内更新（歌词已缓存时应更快）。

---

## 3.10 频谱可视化与播放页

### 需求描述

提供视觉化播放体验，包括频谱、波形、封面取色和动态背景。

### 功能点

1. 频谱可视化。
2. 频谱柱状图。
3. 频谱平滑处理。
4. 波形进度条。
5. 大封面显示。
6. 滚动歌词。
7. 翻译和音译显示。
8. 封面取色背景。
9. 播放页动态背景。
10. 当前队列预览。

### 验收标准

1. 频谱渲染流畅，不明显增加 CPU 占用。
2. 频谱数据由 Rust 侧提供，前端只做渲染。
3. 播放页在低性能设备上可以关闭动画效果。

---

## 3.11 均衡器与音频输出

### 需求描述

提供基础音频增强能力，允许用户选择输出设备并调整播放效果。

### 功能点

1. 输出设备列表（含「跟随系统默认」选项）。
2. 切换输出设备（当前曲目从原进度续播）；设备被移除（如拔耳机 / 蓝牙断开）时**暂停播放**并保留进度，说明原因。
3. 均衡器开关。
4. 均衡器预设：流行 / 摇滚 / 古典 / 人声 / 低音增强 / 自定义。
5. 自定义 10 段均衡器参数（31Hz ~ 16kHz，±12dB）与总增益（preamp）。
6. 保存均衡器配置。
7. 淡入淡出开关与时长设置（0 ~ 3000ms，默认 300ms）。
8. 无缝播放开关。
9. 音量归一化（修订 A11）：读取文件内 ReplayGain / R128 增益标签并应用；**不做实时 LUFS 分析**（成本过高），无标签的曲目不做处理。
10. 本地优先播放开关（DESIGN §7.13）：在线歌播放前先查本地（下载账本身份级 + 本地曲库/孤儿索引元数据级），命中直接播本地文件；本地歌文件不在时走替身链（本地另一份 → 下载账本 → 在线搜索时长最接近的）。开关关 = 回到纯在线链路。替身只影响本次播放，**不改写收藏/歌单**。

### 约束

1. 淡入淡出与无缝播放**互斥**：同时开启时以淡入淡出为准并自动禁用无缝，界面需明确提示。
2. 均衡器总增益为正时自动做削波保护，避免无损音源爆音。
3. 采样率不同的相邻曲目无法无缝衔接，此时退化为普通切歌，属预期行为。

### 验收标准

1. 输出设备切换后声音从新设备播放，且播放位置不丢失。
2. 均衡器调整实时生效，切换预设不产生爆音、不中断播放。
3. 音频设置持久保存，重启后生效。
4. 关闭全部增强项时，播放链路与基础播放完全一致（可用于问题定位）。

---

## 3.12 系统集成

### 需求描述

作为 Windows 桌面应用，需要提供良好的系统集成能力。

### 功能点

1. 系统托盘。
2. 托盘菜单：
   - 播放 / 暂停
   - 上一首
   - 下一首
   - 显示主窗口
   - 灵动岛（勾选开关）
   - 退出
3. 关闭窗口时最小化到托盘。
4. 设置为直接退出。
5. 开机自启动。
6. 关闭开机自启动。
7. 全局快捷键。
8. Windows 媒体键。
9. Windows 系统媒体控制。
10. 单实例运行。
11. 重复启动时激活已有实例。
12. Windows 灵动岛默认关闭，可从「设置 → 灵动岛」或托盘开关。主窗口收进托盘后仍可查看曲目、控制播放。播放时显示当前歌词，长句可自动滚动，暂停时显示歌名和歌手。悬停或点击展开可查看前后句、译文和日历，移开鼠标或按 Esc 收起。收起与展开可分别调整宽度和 1–3 行歌词，也可同步。设置即时生效并自动保存，重启后沿用上次选择。
    - 系统监控独立开关，默认关闭。展示项可选 CPU、内存、GPU、网速、轻听占用与 Top 3 / 5 进程。仅当前显示的监控视图按需采样，收起可单独指定常驻指标。

### 默认快捷键

**全局快捷键**（其他应用获得焦点时仍生效，需注册到系统）：

| 功能 | 快捷键 |
|---|---|
| 播放 / 暂停 | Ctrl + Alt + P |
| 上一首 | Ctrl + Alt + Left |
| 下一首 | Ctrl + Alt + Right |
| 音量加 | Ctrl + Alt + Up |
| 音量减 | Ctrl + Alt + Down |
| 静音 | Ctrl + Alt + M |
| 显示 / 隐藏桌面歌词 | Ctrl + Alt + L |
| 锁定 / 解锁桌面歌词 | Ctrl + Alt + K |
| 显示 / 隐藏主窗口 | Ctrl + Alt + Q |

**应用内快捷键**（仅主窗口聚焦时生效，**不注册为全局**）：

| 功能 | 快捷键 |
|---|---|
| 聚焦搜索框 | Ctrl + F |
| 播放 / 暂停 | Space（输入框聚焦时不触发） |
| 上一首 / 下一首 | Ctrl + Left / Ctrl + Right |
| 快退 / 快进 5s | Left / Right |
| 音量 | Up / Down |
| 打开 / 关闭播放队列 | Ctrl + Q |
| 切换播放页 | Ctrl + Enter |
| 设置 | Ctrl + , |
| 关闭当前弹层 | Esc |

> **修订说明**：原文把 `Ctrl + F` 放在「默认快捷键（全局）」表中。全局注册 `Ctrl + F` 会抢占系统内所有应用的「查找」快捷键，属严重副作用，必须归为应用内快捷键。

快捷键设置要求：

1. 全部可自定义，冲突时给出提示并拒绝保存。
2. 注册失败（被其他软件占用）时在设置页标红，不静默失败。
3. 支持一键恢复默认。

### Windows 媒体键与系统媒体控制

1. 键盘媒体键（播放 / 暂停 / 上一首 / 下一首 / 停止）可直接控制播放。
2. 接入 Windows 系统媒体传输控件（SMTC）：在系统音量浮层与锁屏显示标题、歌手、封面与播放进度，并可从系统面板控制播放。
3. 任务栏缩略图预览显示上一首 / 播放 / 下一首三个按钮（P2）。

### 验收标准

1. 托盘图标和菜单正常显示，托盘操作与播放状态实时一致。
2. 全局快捷键在其他应用获得焦点时仍可用；应用内快捷键不泄漏到全局。
3. 媒体键与系统媒体面板均可控制播放，且面板信息随切歌更新。
4. 应用只能启动一个实例；重复启动时激活已有窗口，并处理命令行传入的音频文件。
5. 开机自启动设置立即生效，且支持「静默启动到托盘」。

---

## 3.13 更新（已合并，见 §3.20）

本节与 §3.20「更新与版本校验」内容重叠（修订 A12），为避免两处需求各自演进导致不一致，**更新相关需求以 §3.20 为唯一出处**，本节仅保留索引：

| 关注点 | 位置 |
|---|---|
| 检查更新、更新通道、跳过版本、自动检查开关 | §3.20 功能点 1–4、9–10 |
| 下载、进度、校验、安装、失败重试 | §3.20 功能点 5–8、13 |
| GitHub 加速与官方版本校验 | §3.20 功能点 11–12 |
| 平台类型与请求参数 | §3.20「当前平台类型」+ §2.4.2.1 |
| 版本号规则与发布流程 | `DESIGN.md §15.7` |
| 配置单一真值（改配置只改 `app.config.json` 一处） | `DESIGN.md §24.2` + `docs/CONFIG.md` |
| 安装包升级行为（升级不再询问卸载） | `docs/CONFIG.md §6` |

---

## 3.14 数据存储与缓存

### 需求描述

本地数据需要分为永久数据、缓存数据和临时内存数据。

### 数据类型

| 类型 | 内容 | 是否长期保留 |
|---|---|---|
| SQLite 数据库 | 歌单、收藏、历史、扫描结果、设置 | 是 |
| 缓存目录 | 封面缩略图、歌词缓存、波形数据 | 可删除 |
| 内存状态 | 当前播放状态、临时 UI 状态 | 否 |

### 功能点

1. 查看缓存大小。
2. 清理缓存。
3. 打开数据目录。
4. 打开缓存目录。
5. 备份数据库。
6. 恢复数据库。
7. 重置应用数据。

### 验收标准

1. 清理缓存不会删除歌单和收藏。
2. 清理缓存后封面和歌词可以重新生成。
3. 数据库损坏时可以给出恢复建议。

## 3.15 MV 播放

### 需求描述

沿用移动端已有 MV 能力，PC 端提供 MV 列表和 MV 播放页。

### 功能点

1. 按当前音源分页获取 MV 列表。
2. 显示 MV 封面、标题、歌手。
3. 打开 MV 播放页。
4. 获取 MV 播放地址。
5. 支持暂停、继续、进度拖动、音量调节。
6. 支持全屏播放。
7. 支持从 MV 页面搜索同名歌曲。
8. MV 加载失败时显示重试入口。

### 验收标准

1. 已声明视频能力的平台按实际能力展示内容。
2. MV 播放地址可正常播放。
3. MV 播放器支持全屏和进度控制。
4. 单个 MV 失败不影响列表继续浏览。

---

## 3.16 账号与收藏同步

### 需求描述

PC 版复用 Astral 轻听账号体系，不新建账号系统。账号用于收藏同步、反馈、签到、消息中心和个人资料。

### 功能点

1. 用户名密码登录。
2. 邮箱注册。
3. 发送邮箱验证码。
4. 忘记密码并重置密码。
5. 获取当前用户信息。
6. 编辑昵称、邮箱和头像。
7. 上传头像。
8. 退出登录。
9. Token 自动刷新。
10. 登录状态持久保存。
11. 收藏歌曲。
12. 取消收藏歌曲。
13. 收藏歌单。
14. 取消收藏歌单。
15. 使用 `updatedSeq` 增量同步收藏。
16. 首次登录或游标丢失时全量分页拉取收藏。
17. 收藏操作离线时进入本地待同步队列。
18. 网络恢复后自动补发收藏操作。
19. 多端收藏冲突按服务端 `updatedSeq` 处理。

### 验收标准

1. 登录、注册、退出、刷新 token 功能可用。
2. 收藏状态在歌曲列表、播放页、收藏页保持一致。
3. 收藏变更能同步到 Astral。
4. 其他端产生的收藏变更能增量同步到 PC。
5. 离线收藏操作在网络恢复后可自动补发。
6. 收藏同步失败时保留本地状态并提示稍后重试。

---

## 3.17 下载与离线播放

### 需求描述

沿用移动端下载能力，PC 端提供歌曲下载、下载队列和离线播放管理。

### 功能点

1. 下载歌曲到本地。
2. 选择下载音质：128、320、FLAC。
3. 下载队列串行或低并发执行。
4. 显示下载进度。
5. 显示下载状态：
   - 等待中
   - 下载中
   - 已完成
   - 失败
   - 已取消
6. 失败任务重试。
7. 取消下载。
8. 删除已下载文件。
9. 清空下载记录。
10. 打开下载目录。
11. 下载完成后自动进入本地音乐库。
12. 离线播放优先使用本地文件。
13. 本地文件不应用远程播放地址 10 分钟失效规则。

### 验收标准

1. 下载任务可暂停、恢复、取消和重试。
2. 下载进度实时更新。
3. 下载完成后可离线播放。
4. 删除下载记录时可以选择是否删除文件。
5. 下载目录可在设置中修改。

---

## 3.18 反馈与通知

### 需求描述

复用 Astral 反馈插件和消息接口，PC 端提供反馈、消息中心和公告能力。通知渠道已支持 `pc`，PC 端请求消息接口时固定传 `channel=pc`。

### 功能点

1. 提交反馈。
2. 查看我的反馈。
3. 查看公开反馈。
4. 查看反馈详情。
5. 查看反馈回复。
6. 回复反馈。
7. 获取当前生效通知：`GET /app/message/active?versionCode=&channel=pc`。
8. 消息中心列表：`GET /app/message/center?channel=pc`。
9. 未读数量角标：`GET /app/message/unread-count?channel=pc`。
10. 标记消息已读。
11. 富文本公告渲染。
12. 置顶消息优先展示。
13. 反馈请求携带 Windows 平台信息：
    - `X-App-Ut: app-windows`（统一客户端系统头，与统计事件 `ut` 同值；`X-Platform` 仅后端为兼容遗留客户端保留的兜底头，PC 不再发送）
    - `X-OS`
    - `X-Device`
    - `X-App-Version`

### 验收标准

1. 反馈提交、查看、回复功能可用。
2. PC 端消息接口全部携带 `channel=pc`。
3. 后端配置为 `app` 或 `web` 的通知不出现在 PC 消息中心。
4. 配置为 `pc` 或 `all` 的通知正常展示。
5. 消息中心可显示未读状态。
6. 已读回执能正确发送。
7. 公告按版本和登录状态正确过滤。
8. Windows 平台信息能正确传给后端。

---

## 3.19 听歌统计与诊断

### 需求描述

沿用 Astral 匿名统计接口，PC 端记录基础使用统计和可捕获错误。统计平台已支持 `app-windows`。

### 功能点

1. 冷启动事件：`launcher`。
2. 页面访问事件：`page`。
3. 窗口显示和隐藏事件：`show` / `hide`。
4. 前端运行错误事件：`error`。
5. Rust 错误事件：`error`。
6. 自定义事件：`custom`。
7. 统计事件固定携带 `ut=app-windows`。
8. 本地播放次数统计。
9. 最近播放统计。
10. 音源播放分布。
11. 统计批量上报。
12. 上报失败进入本地队列重试。
13. 用户可关闭匿名统计。

### 验收标准

1. 统计事件符合 `/app/stat/report` 契约。
2. PC 端所有统计事件 `ut` 均为 `app-windows`。
3. 单批事件数量不超过 200。
4. 上报失败不影响播放功能。
5. 关闭统计后不再上报新事件。

---

## 3.20 更新与版本校验

### 需求描述

复用 Astral 更新接口。更新平台已支持 Windows / Linux / macOS，PC 按编译目标使用 `type=1103` / `1104` / `1105`。

### 功能点

1. 启动检查更新。
2. 手动检查更新。
3. 显示版本号、更新说明和更新时间。
4. 支持正式版和测试版通道。
5. 下载更新包。
6. 显示下载进度。
7. 校验更新包：**MD5 必校验**（后端 `qt_app_update.md5` 已提供），文件大小同时比对；代码签名为可选项（修订 A9）。
8. 安装更新。
9. 强制更新提示。
10. 跳过当前版本。
11. GitHub 直链加速探测。
12. 官方版本校验。
13. 网络异常时按可继续使用处理。
14. 提供「浏览器下载」按钮（后端 `browser_url` 存在时），与「直接下载」并存。
15. 请求参数按 §2.4.2.1 的实测结论构造：`version` 传 versionCode 数字串，不传 `versionName`。

### 当前平台类型

```text
type = 1101 Android
type = 1102 iOS
type = 1103 Windows
type = 1104 Linux
type = 1105 macOS
```

### 验收标准

1. PC 检查更新时按编译目标传 `type=1103` / `1104` / `1105`，且 `version` 传的是 versionCode 数字串。
2. 本平台类型能获取更新信息；未发布版本能通过 `/app/version/check` 官方校验。
3. 下载进度和安装流程可用；安装前已落盘播放现场与数据库。
4. MD5 或文件大小不匹配时禁止安装并删除临时文件。
5. 更新失败不影响当前版本运行，可重试或改用浏览器下载。
6. GitHub 加速节点全部不可用时回退原始链接。
7. 强制更新时不可跳过；非强制更新可跳过当前版本且重启后不再提示该版本。

---

## 3.21 常用功能补充（修订 A10）

以下能力是主流桌面音乐软件的常规配置，原文正文缺失（其中「每日推荐」「听歌报告」在 `DESIGN.md §19.1` 的目录结构里已经出现，属于两份文档不一致）。按优先级补入。

### 3.21.1 每日推荐（P1）

**原文口径已过时，此处按实现重写。** 原文写「对齐移动端 `pages/daily`」，但移动端 `pages/daily` 是**当前音源的最新歌曲流**（PC 端对应 `/daily`「每日新歌」，见 §3.21.1.1），与"按播放历史推荐"是两件事。本节定义的是后者，入口 `/daily-recommend`，与「每日新歌」并存。

功能点：

1. **生成依据是本机数据，不依赖后端**：`play_stats`（播放次数 / 累计播放时长 / 最后播放时间）、`play_history` 的常听歌手与最近播放、收藏歌曲、最近编辑的 6 个歌单（含歌单名）。没有播放记录也没收藏时走**冷启动**（见第 11 条），不隐藏入口（与原文「音源不提供该能力时隐藏入口」相反 —— 该能力不依赖音源能力位）。
2. **排序按「风格」综合，不是按歌手**（v1.6 核心）：音源契约与本地 `Track` 都没有 genre 字段，所以先算一份**口味画像** —— 语种（字符集判定华语 / 日语 / 韩语 / 欧美 / 器乐）、时长带（<150s / 150–240s / 240–330s / ≥330s）、常听专辑、用户自己写的歌单名（人工风格自述）、真实收听质量（完播比 = 累计时长 ÷ (播放次数 × 时长)、复听率、新鲜度）。候选按收藏、同专辑、主语种 / 次要语种 / 全新语种、主导时长带、行为质量（`skipped` 扣分）、新老歌手等多维打分，再用 MMR 控多样性。**单曲的歌手只是一个维度**：`explore` 口味下常听歌手是负分项。页面上显示一行「口味画像：…」，让用户知道判断依据。
3. **跨源推荐**：种子歌手在当前音源取歌 + 跨源搜索取歌（跨源走**插件宿主 `searchMany` 多关键词聚合入口**：一次调用搜多个种子歌手，并发 / 单源超时 / 逐词失败隔离都在音源包里，app 按 3 个歌手一块分块调用；装在旧数据包上时自动退回 app 侧逐词扇出），另有**同专辑兄弟**（专辑是最强风格代理）与**风格歌单**（平台分类如华语 / 摇滚 / 民谣，`explore` 故意挑画像不匹配的分类）两路，按 `trackKey` 去重。同一个歌手的歌摊开排列（单歌手上限按口味 3 / 5 / 1），不出现连续同歌手；配额放宽**先语种后歌手**（池子单一语种时不许把歌手配额连坐放宽）。
4. **三种推荐方式**（设置页可选，默认本地模型）：规则推荐 / 本地模型精选 / 服务端 AI。规则推荐纯本地计算无网络请求；本地模型走「AI」分节配置的接口，提示词里带口味画像与每首候选的专辑 / 语种，只让模型挑候选序号、不让它生成歌曲；服务端 AI 需登录。**本地模型精选必须与规则推荐有实质差别**（v1.14 修复）：规则排序在本地模型模式下按 `max(DAILY_TARGET, DAILY_AI_POOL_MAX)`=**150** 首出候选（规则结果仍只取前 50），模型在 150 首里挑 50 首，而不是在「和规则结果逐首相同的 50 首」里挑 50 首；候选池前 90 首固定、其余从尾巴按「换一批」的 variant 轮转取样；回执做三级容错（原样 → 修裸控制字符/尾逗号 → 正则捞序号或裸数字数组）并允许一次低温重试，两次都失败才退回规则并 toast 说明；结果里记录并显示本次使用的模型名（退回规则时为空），让用户能直接判断这次是不是真的 AI 挑的。
5. **三种口味**（设置页可选，默认心头好）：心头好 / 老熟人 / 换换口味，区别在单歌手上限（3 / 5 / 1）、候选池侧重（收藏 + 同专辑 + 风格歌单 / 同专辑 / 不匹配的风格歌单 + 最新流）与打分侧重（如 `explore` 常听歌手倒扣、全新语种加分）。
6. **推荐理由按事实分级**，不许编造：已收藏 →「你收藏里的歌」；同专辑 →「同专辑《…》」；有播放证据的常听歌手 →「你常听 X」；**只收藏过这个歌手** →「和你的收藏口味相近」（收藏 ≠ 听过）；新歌手 + 主语种 →「新歌手，和你的华语口味接近」；没听过 →「你没听过，换个口味试试」；什么事实都没有 →「换一批看看」。
7. **当天缓存**：命中当天缓存不重算；「换一批」只合并"今天推过的"记录、不覆盖，跨天保留 7 天用于降权；改设置项（方式 / 口味）或跨天会自动重算。
8. **屏蔽生效**：`listDislikes` 的歌曲与歌手不进候选池；近 7 天推过的降权而非硬排除。
9. 一键播放全部、刷新 / 换一批、显示更新时间、结果摘要与口味画像。
10. 通知统一走全局右上角 Toast，不占页面布局（与 §3.21.7 第 5 条一致）。
11. **冷启动**（v1.7）：无播放记录、无收藏、也没有手选风格时，页头列出音源平台的风格分类（如华语 / 摇滚 / 民谣）让用户多选 2–4 个，存进 `settings` 的 `dailyRecommend.styleSeeds`（存**风格名**，不用平台分类 id —— id 跨音源不稳定），并作为初始画像标签参与打分；**不选也给内容**：候选池降级为「平台分类歌单 + 最新流」，页面照常可听，且不弹 toast（冷启动不是错误）。冷启动不走本地模型（没有画像时让模型挑等于让它编）；音源不提供分类时给一句说明而不是空白区块。
12. **本地模型精选「求贴合」修订**（v1.15 · 2026-10-24，用户原话「AI 推荐怎么那么像随机选」）：硬口径是「**宁可整张歌单集中在他的主风格上，也不要为了看起来多样塞进无关的歌**」。上一轮（第 4 条）解决了「AI 和规则没差别」，却把模型推向了另一头 —— 提示词里「不要直接照抄前 50 首」「尽量分散在不同歌手和不同风格」被小模型理解成「凑风格种类」，于是池子尾部的弱匹配歌（当天实测是 `Everywhere We Go` / `One Last Time` / `Control` 这类英文歌）被挑进「华语古风」歌单。现在给模型三样能对账的东西：① 每首候选行尾带本地证据（`已收藏` / `听过N次` / `常听歌手` / `收藏歌手` / `常听专辑` / `非主语种`）与时长带；② 画像主语种定得下来时给硬下限「50 首里请至少有 40 首是华语」（`explore` 换成「别整张歌单都跳到别的语种去」）；③ 明确「清单越靠前越贴合、非主语种不要选、整张歌单要有一个一句话说清的主题」，删掉那两句凑风格的指令。模型侧温度从 0.8 降到 **0.4**（重试 0.5→**0.2**）；app 侧再用 `filterAiPicks` 兜底：非探索口味下，模型挑进「本地零证据且非主语种」的歌会被剔掉并由规则补满 50 首（页面不会少行；画像没成形时不硬筛，新用户不砍半）。打散也从「整段贪心重排」改成「只做最小相邻交换」，第一首永不动、模型排好的顺序基本保留。另加一条**中段穿插**的硬约束：只删凑风格指令会让模型改成整份照抄规则前 50 首（又回到「AI 和规则一模一样」），所以提示词第 ⑤ 条让它从第 51–90 首里换进 6–10 首（这些仍是规则前 90 名内的贴合歌，只是播放次数低），顺序按「开场 → 沉浸 → 收束」自己排；实测小模型会超额（要 6–10 给 30），app 侧 `limitAiPicks` 硬封顶 `DAILY_AI_OFF_CORE_MAX = 12` 首、且每首必须过依据校验。用库里配置直连 `deepseek-v4.1-flash`（温度 0.4）在 150 首合成池上跑两轮验证：最终 50 首**全部华语、英文歌 0 首**，与规则前 50 首重合 38–42 首（既不是随机歌，也不是纯规则复读）。`DAILY_RULE_VERSION` 7→8，当天旧口径缓存自动重算。
13. **推荐维度扩宽 + 风格线配额**（v1.16 · 2026-10-24，用户原话「风格能够在多变一点吧，而不是只有那么一个两个，推荐的维度可以在多一点。因为你的数据来源是历史和搜索出来的，AI 主要是在你的结果里面选歌，那么你的搜索维度和结果就非常重要」）：v1.15 把提示词改成「求贴合」之后，结果又过度集中在两条线（当天缓存 50 首 = 古风 16 + 华语抒情 14 + 冷门网络流行 11 + kg 古风 5 + 英文 4）。根因不在提示词而在**候选池的取数维度**：原 6 条候选路全从「画像里已有的东西」长出来，同一个画像永远长回同一片歌；规则排序也没有「风格线」概念，池子里就算有粤语 / 纯音乐，分数稍低就进不了前 50。改为**先扩池、再按风格线配额**：①新增 `src/lib/recommend-dimensions.ts` —— `planDimensionQueries` 用 画像风格标签 / 歌单名 / 画像里占比 ≥5% 的次要语种 / 相邻风格词 / 按「换一批」variant 轮换的兜底词 / 用户搜索历史 生成 ≤10 条查询；`collectDimensionLanes` 走**榜单**（榜单名本身带风格与年代语义）+ **关键词跨源搜索** + **风格歌单** 三路采集，每条曲目挂「风格线」provenance（`laneOf`），单路失败不影响其它路。②`buildCandidatePoolWithLanes()` 把维度层与原 6 路并行合并（`local` 音源跳过维度层、异常退化为空），按 `trackKey` 去重。③`diversifyByLanes()` 在规则排序后按「七成保贴合、三成给风格线」补位（最多 5 条线、每条线 30% 份额、线内保序），`interleaveByLanes()` 再按线交织排展示顺序。④提示词 v9：候选行加 `风格线：X`、画像段加「语种分布：华语 82%、日语 8%」、要求「覆盖 3–5 条线、主风格约一半、相邻线各 4–10 首」，并允许 title / summary 写多风格结构；`filterAiPicks` / `limitAiPicks` 对「画像里出现过的次要语种（占比 ≥5%）」与「有风格线依据」的歌放宽（不再一律当「非主语种」硬剔）。⑤结果新增 `styleLanes`（最多 5 条、按条数降序），每日推荐页在「口味画像」下方显示「本期风格」chips。真实模型验证（200 首 / 5 条线合成池，两轮）：模型正常那轮最终 50 首覆盖 **4 条线（古风 25 / 华语流行 13 / 粤语 8 / 纯音乐 1）**、与规则前 50 重合 22 首；模型回空那轮走规则兜底也仍有 **4 条线**。`DAILY_RULE_VERSION` 8→9，当天旧缓存自动重算。

#### 3.21.1.1 每日新歌（P1，与上条区分）

入口 `/daily`，当前音源的**最新歌曲流**（`get_latest_songs`，滚动到底自动续页，每页 50 首），与用户个人数据无关。**按音源 `latest` 能力位显隐**：音源不提供该能力时置灰并给出原因，本地音源整组禁用。这是原文 §3.21.1 真正描述的能力。

### 3.21.2 听歌报告（P2）

对齐移动端 `pages/stats`。基于本地 `play_history` / `play_stats` 生成，**不依赖后端**：

1. 时间范围切换：近 7 天 / 近 30 天 / 全部。
2. 累计播放时长、播放次数、活跃天数。
3. 最常播放歌曲 Top 20、歌手 Top 10、专辑 Top 10。
4. 音源播放分布。
5. 按小时的收听习惯分布。
6. 可清空统计数据。

### 3.21.3 播放增强（P1 / P2）

1. 睡眠定时（P1）：按分钟倒计时 / 播完当前歌曲后停止；到点淡出停止，可选同时退出应用。
2. 倍速播放（P3）：0.5× ~ 2.0×，用于播客类内容；变速需保持音调（未实现前不开放入口）。
3. 定时提醒久坐（不做）。

### 3.21.4 系统与文件集成（P2）

1. 拖拽音频文件 / 文件夹到窗口即加入队列并播放。
2. 命令行参数打开文件：`QuietMusic.exe "D:\a.flac"`，配合单实例转发给已有窗口。
3. 可选注册为默认播放器（关联 mp3 / flac / wav / ogg / m4a），提供「设为默认」与「取消关联」按钮，**不静默抢占关联**。
4. 「打开文件所在位置」「复制文件路径」。

### 3.21.5 歌单导入导出（P2）

1. 本地歌单导出为 `.json`（含音源 ID，可跨设备恢复）。
2. 本地歌单导出为 `.m3u8`（仅本地文件条目，在线曲目跳过并提示）。
3. 导入 `.json` 歌单。
4. M3U **导入**仍按 §2.3 不做。

### 3.21.6 网络设置（P2）

1. 代理设置：跟随系统 / 不使用代理 / 手动 HTTP(S)、SOCKS5。
2. 单音源请求超时时间可调（默认 10 秒）。
3. 后端基地址切换（隐藏入口，仅供联调，改动只存本机）。

### 3.21.7 界面交互补充（P1）

1. 列表右键菜单：播放、下一首播放、加入队列、加入歌单、收藏、下载、换源、复制歌曲信息、查看歌手 / 专辑、从歌单移除。
2. 迷你播放器窗口：小窗常驻显示封面、歌名与基础控制，与主窗口互切（原 `DESIGN.md §4.3` 仅保留设计空间，此处明确为 P2）。
3. 列表多选（Ctrl / Shift）与批量操作。
4. 空状态、加载骨架屏、错误重试三态齐全。
5. 全局 Toast 与操作撤销（如「已从歌单移除 · 撤销」）。

### 3.21.8 关于与合规（P1）

1. 关于页：版本号、versionCode、更新日志入口、开源许可、免责声明。
2. 首次启动展示免责声明（个人学习交流用途），需用户确认。
3. 隐私说明：明确匿名统计上报的内容与关闭方式。

### 3.21.9 客户端直连大模型（P1，原文缺失）

「AI」设置分节（`/settings/ai`）+ Rust `ai_local` 模块。让用户把任意 OpenAI 兼容接口（官方 API、自建网关、中转站）填进应用，供「每日推荐」的本地模型精选使用，**不经过 Astral 后端**。

1. **多套接口地址任选**：配置档列表（`ai.profiles`）+ 当前生效档（`ai.activeProfile`），可增删切换；每档含名称、接口地址、模型名、Key。
2. **模型名可下拉选也可手输**：点「获取列表」走 `GET {baseUrl}/models`，兼容 `data` / `models` / 裸数组三种响应；网关不实现该接口时失败不阻断，手输照样能用。
3. **Key 安全**：Key 只落 Rust 侧，前端读配置只能拿到 `hasKey` 布尔，永远拿不到明文；设置页显示掩码，留空 = 保持原值。
4. **试连**：可先用表单值发一句「你好」验证通不通，再决定是否保存。
5. **容错**：单次请求 120 秒超时；5xx / 429 / 408 等可重试状态码自动重试 3 次并退避，401 / 404 / 422 不重试（重试只是让用户多等）；兼容网关无视 `stream: false` 仍返回 SSE 的情况；失败原因透传上游错误体。
6. **该分节只管「模型接口怎么连」，不绑定某个功能**：眼下只被「每日推荐」用，后续接别的 AI 能力不再新增设置分区。

### 验收标准

1. 每日推荐、听歌报告、睡眠定时、右键菜单、拖拽播放五项可用。
2. 未实现的可选项（倍速、默认播放器关联、迷你窗口）不在界面留下无效入口。
3. 听歌报告数据与 `play_history` 一致，清空后归零。
4. 代理设置生效后，音源与 Astral 请求均走代理。
5. 每日推荐在无播放记录时走冷启动（风格 chip + 兜底内容）而非空页面，也不隐藏入口；本地模型不可用时退回规则推荐并提示原因，不出现空白页面。
6. 「AI」设置填错地址或 Key 时当场给出可读错误；读配置接口不返回 Key 明文。

---

## 4. 非功能需求

## 4.1 性能

### 指标与测量口径（修订 A8）

原文只给了数字，没有给测量方法，无法判定是否达标。补充口径如下：

| 指标 | 目标 | 测量方法 |
|---|---|---|
| 冷启动 | ≤ 1.5s | 从进程创建到主窗口首帧**可交互**（可点击播放按钮），排除系统首次加载 WebView2 的一次性开销 |
| 空闲内存（Rust 主进程） | ≤ 80MB | 任务管理器「内存(专用工作集)」，播放停止、无扫描、列表为首页 |
| 空闲内存（全部进程合计） | ≤ 300MB | 含 `msedgewebview2.exe` 的 browser / renderer / GPU 子进程，开启桌面歌词时再 +40MB |
| 播放 CPU | ≤ 3% | 4 核基准机，320kbps MP3，关闭频谱与动态背景；开启频谱后 ≤ 6% |
| 列表滚动 | 60fps 无掉帧 | 10 万行虚拟列表连续滚动 10s，帧时间 P95 ≤ 16.6ms |
| 歌词同步误差 | ≤ 50ms | 主窗口最小化状态下测桌面歌词，与音频实际输出对齐 |
| 切歌响应 | ≤ 300ms | 点击到状态变为 `Loading`；**取址与首包缓冲不计入**（受网络影响） |
| 起播延迟（在线） | ≤ 800ms | 取址完成到出声，网络良好时 |
| 无缝间隙 | ≤ 20ms | 同采样率相邻曲目，示波器或录音分析 |

> **关于「空闲内存 ≤ 150MB」**：原文这一项按「全部进程合计」是达不到的——Tauri 的界面由系统 WebView2 承载，仅 WebView2 的 browser + renderer + GPU 三个子进程在空闲时通常就占 120–200MB，这部分不受应用代码控制。因此拆成「Rust 主进程 ≤ 80MB」与「全部进程 ≤ 300MB」两项，前者是我们真正能优化的部分。§2.1 的产品目标表需同步修正。

### 其他性能要求

1. 扫描在后台执行，不阻塞 UI；扫描期间列表仍可滚动与播放。
2. 单个音源请求默认超时 10 秒，可在设置中调整。
3. 聚合请求中单个音源失败不能阻塞其他音源结果。
4. 播放地址解析失败后自动重试一次，再失败才提示不可播放。
5. 高频事件（进度、频谱、扫描进度、下载进度）必须节流，事件本身不得成为 CPU 热点。
6. 封面按列表用缩略图、播放页用原图，避免把大图直接塞进列表。

## 4.2 兼容性

1. 支持 Windows 10 64 位。
2. 支持 Windows 11。
3. 支持 100%、125%、150%、200% DPI 缩放。
4. 支持多显示器。
5. 支持浅色和深色系统主题。

## 4.3 稳定性

1. 单个音频文件异常不能导致应用崩溃。
2. 扫描异常不能导致数据丢失。
3. 音源连接失败不能影响本地播放。
4. 数据库写入失败需要提示用户。
5. 应用崩溃后可生成日志。

## 4.4 安全性

1. 不新增非官方爬虫接口；仅沿用当前移动端已有公开音源接口。
2. Astral `satoken` / `refreshToken` 不写入 SQLite 和日志，使用 Windows 凭据管理器存储；日志中出现时以掩码替代。
3. 不保存音源平台的**用户账号、登录 Cookie 或会员凭据**。
   - 例外说明：酷我接口需要一枚**匿名技术 Cookie**（`Hm_Iuvt` 及其派生 `Secret`）才能通行，移动端已在本地缓存。该 Cookie 不含任何用户身份，属技术必需，允许缓存在应用数据目录，但**不得**放入凭据管理器、不得随日志或反馈上传。
4. WebDAV 密码不明文存储，优先使用系统凭据管理器（后续扩展）。
5. 更新包**必须校验 MD5 与文件大小**；代码签名为可选增强（是否购买证书见 `DESIGN.md §24.4`）。
6. 皮肤文件导入前按白名单校验结构、颜色格式、数值范围与资源路径。
7. 皮肤文件禁止包含脚本，禁止任何远程资源引用，资源路径不得越出皮肤目录。
8. 前端不直接发起任何外部网络请求，CSP 不放开外部域名；封面与 MV 经自定义协议由 Rust 代取。
9. 桌面歌词窗口按最小权限授权，不具备文件、对话框、外链能力。
10. 破坏性操作（清理失效、清空历史、重置数据、恢复数据库）执行前自动备份并二次确认。

## 4.5 可维护性

1. 前端组件保持单一职责。
2. Rust Command 按模块拆分。
3. 音源能力通过 Provider 接口统一抽象。
4. 所有 IPC 接口有明确入参和出参类型。
5. 核心模块有自动化测试。

## 4.6 可访问性

1. 支持键盘导航。
2. 支持焦点高亮。
3. 图标按钮提供 tooltip。
4. 颜色对比度满足基本可读性。
5. 字号支持调整。

---

## 5. 用户流程

## 5.1 首次启动流程

```text
启动应用
   │
   ▼
显示欢迎页
   │
   ▼
选择主题模式
   │
   ▼
添加本地音乐目录
   │
   ▼
开始扫描
   │
   ▼
进入首页
   │
   ▼
点击歌曲播放
```

## 5.2 日常播放流程

```text
打开应用
   │
   ▼
进入本地音乐或歌单
   │
   ▼
选择歌曲
   │
   ▼
点击播放
   │
   ▼
调整进度 / 音量 / 播放模式
   │
   ▼
可开启桌面歌词
```

## 5.3 扫描流程

```text
设置 → 音源管理 → 本地音乐
   │
   ▼
添加目录
   │
   ▼
选择是否启用
   │
   ▼
开始扫描
   │
   ▼
显示进度
   │
   ▼
扫描完成
   │
   ▼
进入音乐库
```

## 5.4 皮肤自定义流程

```text
设置 → 外观
   │
   ├── 外观模式：浅色 / 深色 / 跟随系统、字号、封面取色、降低动效
   │
   └── 皮肤
        │
        ▼
     选择内置皮肤（默认浅 / 默认深 / 纯黑 / 封面动态）
        │
        ▼
     基础编辑：主色 / 圆角 / 背景图
        │  （需要更细则切到高级编辑，逐令牌调整 + 令牌锁）
        ▼
     实时预览（不满意可取消还原）
        │
        ▼
     另存为我的皮肤（内置皮肤只读）
        │
        ▼
     导出 .ltskin.json（含背景图时导出 .ltskin）
```

关键点：切换「跟随系统」后，同一皮肤会在系统深浅色变化时自动切到对应色板，无需重新配色。

---

## 6. 优先级划分

| 优先级 | 模块 |
|---|---|
| P0 | **技术验证（Spike）：Rust 音频核心 + HTTP 流式播放 + 单音源取址取词**（详见 `DESIGN.md §21.0`，先跑通再铺量） |
| P0 | Tauri 壳、基础布局、自定义标题栏（含缩放命中区）、播放条 |
| P0 | Rust 音频核心、播放控制、播放队列、播放模式、恢复上次现场 |
| P0 | 平台插件、路由宿主、数据接口、播放线路与换源 |
| P0 | 封面 / MV 资源代理协议（否则封面与 MV 可能直接 403） |
| P0 | SQLite 数据层、本地歌单、收藏、播放历史 |
| P0 | Astral 账号、Token 刷新、收藏增量同步 |
| P1 | 歌单广场、排行榜、新歌速递、每日推荐、每日新歌、热门搜索、歌手、专辑 |
| P1 | 客户端直连大模型（「AI」设置分节，供每日推荐本地模型精选） |
| P1 | 搜索页（含本地 FTS + 拼音）、播放页、换源、音质切换 |
| P1 | MV 列表与 MV 播放 |
| P1 | 外观模式 + 皮肤系统（含背景图、封面取色、皮肤导入导出） |
| P1 | 桌面歌词、系统托盘、全局快捷键、媒体键与 SMTC |
| P1 | 下载队列与离线播放 |
| P1 | 反馈、消息中心、通知 |
| P1 | 睡眠定时、右键菜单、拖拽文件播放、关于与免责声明 |
| P2 | 频谱可视化、波形进度条 |
| P2 | 无缝播放、淡入淡出、均衡器、输出设备切换、音量归一化 |
| P2 | 听歌统计与匿名诊断上报、听歌报告页 |
| P2 | 开机自启动、Windows 更新、任务栏缩略图按钮 |
| P2 | 迷你播放器窗口、歌单导出、代理设置、默认播放器关联 |
| P3 | WebDAV Provider、自建音乐服务、智能歌单、皮肤市场、倍速播放、歌词编辑器 |
---

## 7. 验收与测试要求

## 7.1 功能测试

1. 播放控制测试。
2. 音频格式兼容测试（含不支持格式的提示行为）。
3. 在线流式播放测试：起播、seek、断流恢复、地址过期重取。
4. 本地扫描测试。
5. 歌单增删改查测试。
6. 收藏和历史测试。
7. 搜索测试（当前音源 / 聚合 / 本地 / 拼音）。
8. 换源与音质降级测试。
9. 皮肤切换、导入导出、非法文件回退测试。
10. 桌面歌词测试（含主窗口最小化、锁定穿透、多屏、DPI 切换）。
11. 托盘、全局快捷键、媒体键与 SMTC 测试。
12. 下载与离线播放测试。
13. 收藏多端同步测试（含离线补发与冲突）。
14. 更新流程测试（含 MD5 校验失败、GitHub 加速全失败回退）。
15. 权限边界测试：歌词窗口调用未授权命令应被拒绝。
16. 每日推荐测试：**冷启动**（无记录不返回空页面、下发平台分类、跳过时仍有兜底内容且不 toast、存种子后按所选风格重算并不再冷启动、音源不支持分类时降级提示、`parseStyleSeeds` 对写坏的数据容错）、三种口味配额与同歌手打散、当天缓存命中不重算、「换一批」不覆盖当天记录、跨天重算、屏蔽歌曲不进池；风格侧另测画像归一化（语种 / 时长带 / 专辑 / 歌单名 / 完播比）、六项验收（新歌手能进前排、同语种不霸屏、无相邻同歌手、历史降权不排除、屏蔽硬排除、配额放宽兜底）、语种上限单独放宽不连做歌手配额、推荐理由分级不编造。
17. 客户端直连模型测试：多档配置增删切换、Key 留空不丢、错误地址当场报错、试连失败给出可读原因、模型返回非法序号时退回规则推荐、读配置接口不含 Key 明文。
18. 「每日新歌」在音源不支持 `latest` 时置灰并给出原因，本地音源整组禁用。
19. 聚合搜索测试覆盖多关键词应答映射、归一化、去重、失败隔离和空关键词。
20. 按注册表渲染平台和聚合开关。停用的平台不发请求，全部关闭时仍可播放本地音乐。
21. 聚合搜索合并去重测试：嵌套括号 / 全角空格 / 歌手顺序不同的归一化，junk 版本丢弃且关键词命中时豁免，多源同歌只留一条（留元数据最全的），标题相等 > 前缀 > 包含的排序，`preferSource` 同分倾斜，`limit` 截断；门面侧 `{list, full}` 映射与 `full` 透传、空关键词不打引擎、非「缺入口」错误原样抛出、按已启用平台和能力过滤；搜索页聚合模式无分组头、跨页不重复、按 `full` 续页。
22. 平台简称徽标测试：列表行用 10px、正在播放页用 11px 两档；`title` 为「来源：简称」；底色取音源颜色的 16% 淡底；简称缺失的平台插件回落全名；未注册源显示「未知」；本地曲目整块不渲染；徽标不可折行（简称不能被折成两行）。
23. 搜索首页测试：标题栏按钮点击后跳到 `/search`（无关键词、落在搜索首页），标题栏里不再有文本框；落地页两块内容（历史 / 热门搜索）按 mock 数据渲染，且**不出现「热门歌单」**；输入框自动获得焦点；点历史词 / 热词 = 改 URL + 写入搜索历史；带 `?q=` 进来时落地内容全部收起、页签栏出现。搜索页「播放全部」另测：点击 = `playQueue(已加载结果, 0)`、无结果时不渲染、歌单 / 歌手 / 专辑页签不渲染。
24. 搜索页签切换测试（§3.7 验收 17 的补充）：点页签改 URL 后按新页签重新请求并换列表；连续切多个页签以最后一次为准；旧页签请求在飞时切走，迟到的旧结果不得覆盖新列表；带 `?type=playlist` 直接落地（歌单详情返回场景）；翻到第 2 页后再切页签，新页签必须从第 1 页重拉；聚合模式下歌曲→歌单走歌单动作；快速连点两个页签时 URL 与列表不得分叉。页签唯一真源是 URL（`?type=`），页面不持有 `useState`。

## 7.2 性能测试

1. 启动时间测试。
2. 内存占用测试。
3. CPU 占用测试。
4. 大列表滚动测试。
5. 大目录扫描测试。
6. 歌词同步测试。

## 7.3 兼容测试

1. Windows 10 测试。
2. Windows 11 测试。
3. 高 DPI 测试。
4. 多显示器测试。
5. 系统深浅色切换测试。

## 7.4 异常测试

1. 损坏音频文件测试。
2. 无权限目录测试。
3. 文件被占用测试。
4. 磁盘空间不足测试（缓冲、下载、备份三处）。
5. 数据库损坏与恢复测试。
6. 网络断开时更新测试。
7. 播放中断网 / 弱网（限速 50KB/s）测试。
8. 单音源整体不可用（DNS 失败）时聚合结果与界面提示测试。
9. 播放地址过期（超过 10 分钟）后继续操作测试。
10. 音频输出设备被拔出 / 蓝牙断开（播放应暂停并保留进度）与系统默认设备切换（播放应无缝续播）测试。
11. 系统睡眠唤醒后播放与歌词同步测试。
12. 应用被强制结束（任务管理器）后重启的现场恢复与 SQLite WAL 一致性测试。
13. 皮肤文件被手动改坏、皮肤目录被删除后的启动测试。
14. 大模型接口异常测试：上游 5xx / 429 自动重试后成功；401 / 404 不重试直接报错；网关无视 `stream: false` 回 SSE 时仍能取到内容；模型回空内容时报「模型返回了空内容」而非静默成功。
14. 同时打开桌面歌词并连续切歌 100 次的内存与句柄泄漏测试。

---

## 8. 风险与约束

| 风险 | 影响 | 应对方案 |
|---|---|---|
| **在线音频流式播放（边下边播 + seek）实现复杂** | 核心播放能力不可用，属项目最大技术风险 | 立项首周做 Spike 验证（`DESIGN.md §21.0`）；兜底方案为「先下完再播 + 缓冲进度提示」 |
| **平台接口或协议变化** | 个别平台功能受影响 | 按插件独立测试、发布、回退和撤销 |
| 封面 / MV 因 Referer 校验直连失败 | 界面大面积无图、MV 无法播放 | 统一走 Rust 资源代理协议（`DESIGN.md §6.13`），列为 P0 |
| 音频格式兼容问题 | 部分文件无法播放 | 建立格式测试集；明确不支持清单（§3.3），失败时提示而非静默跳过 |
| 桌面歌词透明置顶在 Windows 上表现异常 | 出现黑底、灰色阴影、穿透失效 | 优先 Win10/Win11 双系统实测；降级方案为不透明深色背景条 |
| 无边框窗口失去 Snap Layouts 与边缘缩放 | 用户认为是 Bug | 自绘 8 向缩放命中区；在发布说明中标注 Snap Layouts 缺失，或后续引入原生装饰插件 |
| 大目录扫描耗时 | 用户等待时间过长 | 后台增量扫描，显示进度，可取消 |
| 皮肤配置项过多导致用户无从下手 | 功能被闲置 | 基础 / 高级两档编辑器 + 4 套内置皮肤 + 派生色自动推导 |
| WebView2 运行时缺失（部分 Win10 环境） | 应用无法启动 | 安装包采用在线引导安装 WebView2；提供离线包版本备选 |
| 未签名安装包触发 SmartScreen 警告 | 首次安装转化率下降 | 说明页提供 MD5 校验与安装指引；发布前决策是否购买签名证书 |
| 在线音源接口合规风险 | 法律和合规风险 | 第一版仅限个人学习交流，不绕过 DRM 和版权限制；商业发行前必须替换为官方或授权接口 |
| 更新失败 | 用户无法升级 | 保留旧版本可运行，提供浏览器下载与手动安装 |
| SQLite 与「清理失效文件」的级联删除 | 静默丢失歌单与历史 | 清理只标记不物理删除；破坏性操作前自动备份（§4.4 第 10 条） |

---

## 9. 术语说明

| 术语 | 说明 |
|---|---|
| Tauri | 跨平台桌面应用框架，使用系统 WebView |
| Provider | 音源适配器，例如本地音乐、网易云音乐、酷我音乐、WebDAV |
| Gapless | 无缝播放，歌曲之间没有声音间隙 |
| Crossfade | 淡入淡出，音量逐渐过渡 |
| LRC | 常见歌词文件格式 |
| 逐字歌词 | 歌词按字或词高亮 |
| 封面取色 | 从封面图片提取主色并应用到界面 |
| SQLite | 本地嵌入式数据库 |
| Cache | 可重复生成的临时数据 |
