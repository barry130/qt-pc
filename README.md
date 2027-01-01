# 轻听 PC 版（QuietMusic）

Windows / Linux / macOS 桌面端**本地音乐播放器**。基于 Tauri 2、React 19 和 Rust，支持无损播放、桌面歌词、下载与云同步收藏。在线服务按音乐平台安装插件。

## 功能特性

- **本地音乐库**：扫描目录或直接添加音频文件，读取元数据（MP3 / FLAC / WAV / Ogg Vorbis / Opus / AAC / M4A），支持标题、歌手、专辑、文件名及拼音检索，丢失文件可重新定位；曲库支持按歌曲、歌手、专辑和文件夹浏览——**开箱即用，无需任何平台插件**
- **平台插件**　打开「设置 → 插件中心」，选择音乐平台，核对权限和版本后安装。每个平台独立提供搜索、歌单、歌词和播放线路，可单独更新、固定、回退和卸载。
- **播放与换源**　在插件的「配置」中调整线路顺序，按音质、播放、下载和预加载分别设置。跨平台换源只使用你允许的线路。播放页可以临时切换或记住单曲选择。
- **线路与数据设置**　按需开关平台的数据能力，设置歌词和封面来源，或添加匿名 HTTP 线路。轻听账号可手动同步官方线路偏好，自定义请求和账号授权保留在本机。
- **音质切换**：128K / 320K / 无损（FLAC）/ 无损 24bit（Hi-Res）；登录后展示当前服务可用的音质档位，播放与下载音质相互独立
- **音效 DSP**：十段均衡器（±12dB 防削波，含预设）、响度归一化、淡入淡出，倍速播放（默认倍速全局记忆）
- **音频输出**默认使用共享模式，可在播放设置中选择自适应采样率。Windows 还支持 WASAPI 独占输出，设备不可用时回退到共享模式。
- **在线播放**：HTTP Range 流式读取 + 边下边播，拖动进度条即时定位
- **曲风识别**使用本地模型，默认开启。当前在线歌曲等播放缓存完整后再分析，可在「设置 → 音效」关闭。
- **每日推荐与私人 FM** 可分别选择推荐来源。登录轻听并开启曲风识别后可选「轻听服务端 Beta · 仅限登录」。游客的合格播放记录仍会匿名上报，详见[推荐来源与上报说明](docs/ACCOUNT-RECOMMENDATIONS.md#轻听服务端)。
- **播放体验**：播放队列支持搜索、批量操作与误操作撤销；三种播放模式（列表循环 / 单曲循环 / 随机）、音量与静音、播放条工具按钮自定义，歌曲行可配置单击或双击播放及列表密度
- **播放页风格**：经典唱片、歌词律动、专辑画廊、纯净歌词四种布局，背景单独设置，支持自选图片
- **播客字幕**：节目字幕、SRT / VTT 导入、云端转写与 whisper.cpp 本地识别；支持自动边播边识别、双语阅读、桌面字幕和本地英译中，详见 [播客字幕](docs/podcast-subtitles.md)
- **DLNA 投屏**：发现局域网电视/音箱，投放在线或本地音频，按设备能力控制播放、进度和音量，详见 [投屏说明](docs/DLNA.md)
- **桌面歌词**：独立置顶歌词窗口，支持锁定 / 穿透、快捷键呼出（Ctrl+Alt+K）与自定义样式，逐行 / 逐字同步
- **灵动岛（Windows）** 默认关闭。在「设置 → 灵动岛」或托盘开启。播放时长歌词自动滚动，暂停时显示歌名和歌手。收起与展开可分别选择宽度和 1–3 行歌词，或让两种状态同步。调整立即生效并自动保存。可切换日历、开启鼠标穿透，通过托盘或快捷键展开。
- **系统监控（默认关闭）** 展开时可查看 CPU、内存、GPU、上下行网速、轻听及其子进程的占用和进程排行（Top 3 或 Top 5），刷新间隔可选 2、5 或 10 秒。在「收起时显示」中选择网速、CPU、内存或 GPU 后，灵动岛收起时每秒只采集所选指标。选择「关闭」即可停止收起时的采样。
- **系统集成**：系统媒体控制（Windows SMTC / Linux MPRIS / macOS 正在播放，媒体键与蓝牙耳机按键可用）、任务栏缩略图播放控制按钮（Windows）、托盘菜单、开机自启
- **屏蔽规则**：按歌手 / 关键词屏蔽不喜欢的歌曲（歌名 / 歌手拆词匹配，与移动端同口径）
- **下载与历史**：无损 / 高音质下载，进度写库、按状态和关键词筛选任务；最近播放可按音源、日期、时段和关键词筛选，并分批加载更早记录
- **收藏与歌单**：与后端账号云同步，本地 / 在线歌单统一组织，按歌名、歌手和专辑相似度提示跨源重复，由用户选择保留版本；支持歌单分享链接导入
- **账号状态**：登录凭据由原生系统凭据库保管，不进入 WebView；系统凭据库不可用时提示仅本次会话有效。换号隔离异步请求，头像更新同步到各页面
- **音源签到**仅对声明支持签到、已登录且开启数据授权的平台生效。自动签到默认开启，可在音源平台管理中关闭或手动签到。
- **听歌统计**：播放次数、时长、热门曲目与歌手排行；分享卡片（歌曲 / 歌词卡片导出）
- **自动更新**：官方版本校验 + 加速节点下载 + MD5 校验；首次启动引导页
- **外观与皮肤**：浅色 / 深色 / 跟随系统、内置主题、自定义皮肤色板（浅色与深色分别设置）、卡片边框、强调色、封面圆角、壁纸透明度、自定义字体及恢复默认；首页区块可隐藏和排序
- **列表体验**：歌单、榜单、专辑、歌手及搜索结果自动获取后续页并显示加载进度；搜索可在已加载结果中筛选，后续页面加载失败时可重试；详情列表支持按歌名 / 专辑名 / 歌手名正倒序排序
- **通知与更新**：站内通告栏 + 消息中心；更新说明按富文本渲染（标题、列表、加粗、可点链接）
- **低占用**：空闲时单核 1%–3%；迷你窗与桌面歌词窗隐藏即销毁，播放条频谱按需刷新
- **界面入口**：标题栏「头像 → 通知 → 设置 → 皮肤」；外观与皮肤设置是独立一级页，本地音源首页提供曲库入口、最近播放、本地歌单和最近添加内容

## 界面预览

<table>
  <tr>
    <td align="center"><img src="docs/screenshots/01-home.jpg" width="320" alt="首页"><br>首页</td>
    <td align="center"><img src="docs/screenshots/02-playlists.jpg" width="320" alt="歌单广场"><br>歌单广场</td>
    <td align="center"><img src="docs/screenshots/03-charts.jpg" width="320" alt="榜单"><br>榜单</td>
  </tr>
  <tr>
    <td align="center"><img src="docs/screenshots/04-source-accounts.jpg" width="320" alt="音源管理"><br>音源管理</td>
    <td align="center"><img src="docs/screenshots/05-playing.jpg" width="320" alt="播放页"><br>播放页</td>
    <td align="center"><img src="docs/screenshots/06-settings-source-pack.jpg" width="320" alt="设置与插件中心"><br>设置与插件中心</td>
  </tr>
  <tr>
    <td align="center"><img src="docs/screenshots/07-appearance.jpg" width="320" alt="外观与皮肤"><br>外观与皮肤</td>
    <td align="center"><img src="docs/screenshots/08-daily-recommend.jpg" width="320" alt="每日推荐"><br>每日推荐</td>
    <td></td>
  </tr>
</table>

## 技术栈

| 层 | 选型 |
|---|---|
| 应用框架 | Tauri 2.13 |
| 前端 | React 19.3 + TypeScript 7.1 + Vite 8.4 + Tailwind CSS 4.3 + Zustand 5 |
| 路由 | TanStack Router |
| 音频 | Rodio 0.23 + CPAL 0.18 + Symphonia 0.6.1 + libopus 1.6.1 |
| 后端 | Rust 2024（MSRV 1.101.0）· rusqlite 0.44（SQLite）· reqwest 0.13 |
| 测试 | Vitest + Testing Library（前端）· cargo test（Rust） |

`pnpm typecheck` 和 `pnpm build` 使用 TypeScript 7.1 的原生编译器。`typescript-eslint` 8.77 仍依赖 TypeScript 6 的 JavaScript API，项目通过官方兼容包提供该接口。CI 会检查 `tsc` 实际版本。

## 环境要求

同一份代码三平台编译，按 `target_os` 分平台打包：

- 通用：[Node.js](https://nodejs.org/) 26.15.1（与 CI 一致）+ [pnpm](https://pnpm.io/) 12.31.0 + Rust 1.101.0（由 rust-toolchain.toml 指定）+ CMake（用于编译内置 libopus）
- Windows 10 / 11：WebView2（Win11 自带）+ MSVC 工具链
- Linux（Ubuntu 22.04+，WebKitGTK ≥ 2.40）：
  `libwebkit2gtk-4.1-dev`、`libgtk-3-dev`、`libayatana-appindicator3-dev`、`librsvg2-dev`、`libasound2-dev`、`libdbus-1-dev`
- macOS 10.15+：Xcode Command Line Tools（`xcode-select --install`）

各平台的构建命令、产物、运行期依赖与已知限制见
[`docs/PACKAGING.md`](docs/PACKAGING.md)。

## 快速开始

Windows 下如遇到 `ERR_PNPM_SYMLINK_FAILED` 或 Vite 无法解析 `rolldown`，在当前 PowerShell 会话中执行 `$env:pnpm_config_node_linker = "hoisted"`，再运行 `pnpm install --frozen-lockfile`。Windows 发布工作流也使用这一安装方式。

```bash
# 依赖
pnpm install

# 开发模式（前端 Vite + Rust 后端，热重载）
pnpm tauri dev
```

Vite 开发服务器固定监听 `http://localhost:1420` —— 端口单源于 `app.config.json` 的
`devServer.port`（`vite.config.ts` 直接读它，`tauri.conf.json` 的 `devUrl` 由同步器写入）。

前端单独调试：`pnpm dev`（会先同步配置再起 vite）。

### 可选：账号与云同步后端

收藏同步、歌单、自动更新、反馈、统计等能力依赖后端服务 `astral`。播放与本地音乐库不依赖它。

**后端地址不写死在代码里，也不进仓库**（仓库公开，自有域名属于私有信息）。真值来自
[`app.config.local.json`](app.config.local.json.example)（被 `.gitignore` 忽略，模板见
`app.config.local.json.example`），由 `scripts/sync-config.mjs` 编译进
`src-tauri/src/private_config.rs`，运行期再由 `src-tauri/src/runtime_config.rs` 按同名文件覆盖：

- 开发：`http://localhost:27000/api/v1/`（唯一写进公开配置的地址，见 `app.config.json` 的 `backend.dev`）
- 生产：自有域名，**不在仓库里出现**；取值见你本机的 `app.config.local.json` 的 `backendBaseUrl`
- 当前生效哪一条由 `app.config.json` 的 `backend.active` 决定（`dev` / `prod`）

> 本地开发复制一份私有配置即可：`Copy-Item app.config.local.json.example app.config.local.json`
> 再填值，然后跑 `pnpm config:sync`。不填也能开发 —— 本地播放与后端无关，只有在线能力不可用
> （启动日志会打一条说明原因的 ERROR）。
>
> 发布构建由 [`.github/workflows/release.yml`](.github/workflows/release.yml) 的
> 「注入并复核正式发布配置」步骤为三个平台生成这个文件，缺少必填 Secret 时终止发布。
>
> 生产链路必须是 HTTPS：更新包下载与安装器启动都依赖它，明文 HTTP 会让 MD5 校验形同虚设。

## 配置

**公开配置只在仓库根的 [`app.config.json`](app.config.json) 里改一处**，其余文件由
[`scripts/sync-config.mjs`](scripts/sync-config.mjs) 自动写入 —— 版本号、产品名、应用 ID、
平台号、开发端口、宿主契约版本都在那里：

```bash
pnpm config:sync     # 同步到 package.json / tauri.conf.json / Cargo.toml / Cargo.lock /
                     # src/source-scripts/source-update.ts / src-tauri/src/app_config.rs
                     # 有 app.config.local.json 时还会生成 src-tauri/src/private_config.rs
pnpm config:check    # 只校验（已挂进 pnpm build / pnpm test：手改派生文件会直接失败）
```

- 发版只改 `version.name` 与 `version.code` 两行（如 `1.0.8` / `108`），二者自洽性由单测校验。
- 自有域名、生产后端地址、官网地址走**另一条独立的私有链路**（`app.config.local.json`
  → `private_config.rs` → `runtime_config.rs`），既不进仓库，也不参与一致性校验。
- 工具独占的配置（tsconfig 选项、vite 构建目标、Cargo 依赖与 profile、NSIS 模板）留在各自文件，
  不重复记录；完整字段表、护栏位置、私有配置查找顺序、平台插件机制、安装包行为见
  [`docs/CONFIG.md`](docs/CONFIG.md)。

## 测试

提交前跑这两条就够（都当门禁用，警告即失败）：

```bash
pnpm check                                    # 配置一致性 → tsc → 字号/动效令牌 → eslint --max-warnings 0 → vitest
pnpm check:native                             # 公开配置 + 隔离临时目录 → clippy -D warnings → cargo test
```

```bash
# 只跑前端测试（Vitest + Testing Library）
pnpm test
pnpm typecheck
pnpm lint                                     # 只跑 eslint（pnpm check 里带 --max-warnings 0）

# Rust 单元测试
pnpm test:native --lib

# FLAC 双向逐样本定位与不可随机访问的流回退测试
pnpm test:native --test flac_seek

# Opus 编码延迟、拖动定位与在线音频首播
pnpm test:native --lib audio::decoder::tests

# 真实链路测试（明确读取私有配置并访问外网，默认忽略，不属于隔离门禁）
cd src-tauri && cargo test --test live_astral -- --ignored --nocapture
```

常规原生测试必须通过 `scripts/check-native.mjs` 运行：脚本为子进程设置公开配置及独占的
`_tmp/native-tests` 临时目录，结束后清理；不会修改开发用私有配置、用户数据库或系统登录凭据。
构建缓存默认放在 `src-tauri/target/native-check`，与正在运行的 `tauri dev` 可执行文件隔离；可通过 `CARGO_TARGET_DIR` 指定其他独立缓存目录。
CI 在 Windows、Linux 和 macOS 上使用同一入口。需对齐 CI 工具链时使用 Rust 1.101.0。
若本机 Node 的全局 Web Storage 干扰测试，可设置 `NODE_OPTIONS=--no-experimental-webstorage`。

## 构建与打包

```bash
pnpm build          # 仅前端产物（会先跑 config:sync）
```

在 GitHub Actions 的 **Release → Run workflow** 中选择分支，即可在云端试打包。Windows x64、x86、ARM64，Linux deb、AppImage 和 macOS ARM64 dmg 在该次运行的 Artifacts 中保留 7 天。试包使用公开配置。推送版本标签时才注入生产配置、签名并发版。详见 [打包文档](docs/PACKAGING.md)。

版本号等发布前必须同步修改的配置见 [`docs/CONFIG.md`](docs/CONFIG.md)。

## 目录结构

```
qt-pc/
├── app.config.json          # ★ 唯一配置源：版本号 / 产品名 / ID / 后端地址 / 端口 / 宿主契约版本
├── src/                     # 前端（React）
│   ├── components/          # UI 组件：common / layout / discovery / library / lyric / mine / music-source / notice / onboarding / player / update …
│   │   └── common/ErrorBoundary.tsx  # 渲染异常兜底（路由级 + 常驻页级）
│   ├── hooks/               # 位置插值、播放事件订阅、分页列表、歌词偏移等
│   ├── lib/                 # 工具：router / lazyPage（路由级代码分割）/ lrc / skins / storageKeys / source-switch …
│   ├── services/ipc.ts      # 所有 Tauri invoke 的唯一出口
│   ├── source-scripts/      # 平台插件宿主 facade：统一入口 / 命中线路记账 / 版本检查 / qt-contract（宿主契约）
│   ├── source-engine/       # 引擎页客户端（跑平台插件取链）
│   ├── stores/              # Zustand：播放 / 队列 / 认证 / 外观 / 屏蔽规则 / 下载 / 插件注册 …
│   └── types/               # 与 Rust serde 模型一一对应的 TS 类型
├── src-tauri/               # Rust 后端
│   ├── src/audio/           # 音频引擎（专属线程 + 命令通道）、DSP 音效、队列、HTTP Range 读取
│   ├── src/provider/        # 音源类型 / 取址缓存（原生 Provider 已删除，取链走平台插件线路）
│   ├── src/db/              # SQLite 存储与迁移
│   │   └── store/           # 存取层按域拆分：tracks / local / likes / playlists / history / stats / downloads / session / settings
│   ├── src/app_config.rs    # 配置生成物（唯一读取入口，勿手改）
│   ├── src/ipc_guard.rs     # 命令调用来源校验（危险命令只允许主窗口调用）
│   ├── src/net_guard.rs     # 出网请求校验（scheme / 私网地址 / host 白名单）
│   ├── src/app_paths.rs     # 数据 / 日志根目录（Windows / Linux / macOS 三平台口径）
│   ├── src/smtc.rs          # 系统媒体控制（Windows SMTC / Linux MPRIS / macOS 正在播放）与硬件媒体键
│   ├── src/taskbar.rs       # 任务栏缩略图工具栏（播放控制三按钮，Windows）
│   ├── src/lyric_window.rs  # 桌面歌词窗口（动态创建 / 锁定穿透 / 位置校验）
│   ├── src/commands.rs      # Tauri 命令层
│   ├── src/source_engine_page.html  # 引擎页（装载 bundle、注入 request 与 chain overlay）
│   └── tests/               # 集成测试（真实链路 live_astral + FLAC 定位回归 flac_seek）
├── scripts/                 # 构建与配置脚本：sync-config（唯一配置源同步）
├── tests/                   # 前端测试（含 config.test.ts 配置护栏）
├── docs/                    # CONFIG.md（配置）/ PACKAGING.md（打包）/ UI-COMPONENTS.md / screenshots（界面截图）
├── tools/                   # 开发辅助脚本（registry-proxy.mjs）
├── DESIGN.md                # 设计文档
└── REQUIREMENTS.md          # 需求文档
```

## 文档

| 文档 | 内容 |
|---|---|
| [`DESIGN.md`](DESIGN.md) | 架构设计、模块边界、接口契约 |
| [`REQUIREMENTS.md`](REQUIREMENTS.md) | 功能需求与验收标准 |
| [`docs/CONFIG.md`](docs/CONFIG.md) | **唯一配置源 `app.config.json`**：字段表、同步器用法、发布流程、平台插件机制、安装包行为与护栏 |
| [`docs/PACKAGING.md`](docs/PACKAGING.md) | 三平台打包流程（Windows NSIS / Linux deb+AppImage / macOS app+dmg）、自动发版与常见失败 |
| [`docs/plan-playlist-merge.md`](docs/plan-playlist-merge.md) | 收藏 / 歌单模型重构方案 |
| [`docs/collection-matching.md`](docs/collection-matching.md) | 跨源同曲匹配阈值、版本选择与播放源偏好 |
| [`docs/ACCOUNT-RECOMMENDATIONS.md`](docs/ACCOUNT-RECOMMENDATIONS.md) | 每日推荐与私人 FM 的来源、登录条件、游客上报和平台账号授权 |
| [`docs/podcast-subtitles.md`](docs/podcast-subtitles.md) | 云端 / 本地识别、引擎模型下载、翻译、自动生成与桌面字幕 |
| [`docs/performance-2026-11-07.md`](docs/performance-2026-11-07.md) | 开发版资源采样、大歌单优化、本地识别与翻译实测 |
| [`docs/DLNA.md`](docs/DLNA.md) | 局域网投屏使用与设备能力限制 |
| [`docs/DLNA_IMPLEMENTATION.md`](docs/DLNA_IMPLEMENTATION.md) | 投屏模块、控制代次与可复现协议联调 |
| [`docs/UI-COMPONENTS.md`](docs/UI-COMPONENTS.md) | **共享 UI 组件清单与使用规则**：写界面前先查这里，按钮/输入/弹窗/空态/骨架全部走 `@/components/ui` |

## 已知限制

- Opus 支持单声道、立体声。APE / WMA / DSD 暂无解码支持。
- 覆盖升级请保留应用数据。客户端会按原来启用的官方音源自动安装平台插件，沿用平台选择、账号、歌单、收藏、历史和下载。目录暂时为空时，待官方发布后在「设置 → 插件中心」点「继续迁移」。
- 第三方插件需要手动确认。用文件或 HTTPS 链接导入 LX 脚本后，在对应的已安装平台里调整线路顺序。MusicFree 插件会作为独立平台出现。粘贴 MusicFree 订阅链接或选择订阅 JSON 文件后，逐项预览并确认安装。常用链接可以添加到「插件目录」，刷新时会重新获取列表。加密插件需要作者单独提供的解锁码，应用重启后需重新解锁。
- 部分音源的无损取址在无无损源时会回退到有损（下载扩展名按实际返回的 URL 决定）
- 逐字歌词、音译歌词仅在平台插件支持时可用（qrc / krc 加密歌词暂未实现）

平台相关：

- **应用内更新只在 Windows 可用**：Linux / macOS 没有安装器，`supportsInAppUpdate()` 返回 false，
  新版本走浏览器下载手动安装；后端更新清单按平台（1103 / 1104 / 1105）分别下发。
- **Linux 托盘**依赖桌面的 AppIndicator/StatusNotifier 宿主：GNOME 未装扩展时不显示，
  此时按「关窗即退出」运行（托盘不可用时不留后台进程）。
- **Linux Wayland** 下桌面歌词的置顶/穿透受限（tao 无 layer-shell）、全局快捷键不可用；切 X11 会话正常。
- **macOS 未签名未公证**：首次打开需右键 →「打开」，或 `xattr -dr com.apple.quarantine`；
  手动替换二进制后 ad-hoc 签名失效需重签（见 `docs/PACKAGING.md`）。

## 排障

### cargo 无法通过 HTTPS 拉取依赖

默认使用 crates.io。若连接失败地址是 `127.0.0.1:8650`，先检查 `.cargo/config.toml` 是否仍启用了旧镜像。若本机 schannel 客户端凭据异常（`SEC_E_NO_CREDENTIALS`），cargo 的 HTTPS 下载栈会完全不可用。`tools/registry-proxy.mjs` 用 Node 的 TLS 把 crates.io 稀疏索引与 tarball 转发到本地纯 HTTP 端口，配合 `src-tauri/.cargo/config.toml` 即可构建：

```bash
node tools/registry-proxy.mjs   # 监听 127.0.0.1:8650
```

该配置文件是本机绕行方案，已在 `.gitignore` 中排除，请勿提交。

## 协议

本项目以 [Apache-2.0](LICENSE) 协议发布。
