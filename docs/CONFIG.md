# 配置文档（单一配置源 + 发布前必读）

## 0. 一句话

**公开配置只改仓库根的 [`app.config.json`](../app.config.json)，然后跑 `pnpm config:sync`。**
其它配置文件里凡是与它重复的值，都由 [`scripts/sync-config.mjs`](../scripts/sync-config.mjs)
自动写入，**不要手改**（`pnpm config:check` 与单测会拦截手改）。

**自有域名 / 生产后端地址 / 官网地址不进仓库**，只写在 `app.config.local.json`
（被 `.gitignore` 忽略，模板见 [`app.config.local.json.example`](../app.config.local.json.example)），
详见 §2.1。

```bash
pnpm config:sync     # 把 app.config.json 的值写进各工具配置文件（值没变则不落盘）
pnpm config:check    # 只校验，不一致退出码 1（已挂进 pnpm build / pnpm test）
```

`pnpm build`、`pnpm dev`、`pnpm test` 都会自动跑同步/校验，所以正常开发不需要记这两条命令。

## 1. 为什么不是「所有配置文件合成一个」

各工具只认自己的文件名与格式，硬塞进一个文件只会多一层易错的生成步骤。所以口径是：

- **重复出现的值**（版本号、产品名、ID、后端地址、平台号、端口、宿主契约版本）→ 收进 `app.config.json`；
- **某个工具独占的配置** → 留在原文件，`app.config.json` 不重复记录。

| 留在原文件的配置 | 原因 |
|---|---|
| `tsconfig.json` | tsc 只读这个文件名；编译选项没有第二处副本 |
| `vite.config.ts` / `vitest.config.js` | 构建目标、插件、测试池等；**端口已改为读 `app.config.json`** |
| `src-tauri/Cargo.toml` | 依赖与 `[profile.release]`；**只有 `version` 由同步器写入** |
| `src-tauri/tauri.conf.json` | 窗口尺寸、CSP、capabilities、bundle 段；**只有 5 个值由同步器写入** |
| `src-tauri/nsis/installer.nsi` | NSIS 模板（见 §6）；`nsis-hooks.nsh` 同 |
| `pnpm-workspace.yaml` / `.npmrc` | 包管理器行为 |

## 2. `app.config.json` 字段 → 落点 → 谁读

| 字段 | 值 | 同步到 | 谁读 |
|---|---|---|---|
| `product.name` | `QuietMusic` | `tauri.conf.json` `productName` | 安装包名、进程名、开始菜单名 |
| `product.displayName` | `轻听` | `tauri.conf.json` `app.windows[0].title` | 主窗口标题 |
| `product.identifier` | `com.qt.quietmusic` | `tauri.conf.json` `identifier` | 注册表路径、数据目录派生（**发布后不可改**） |
| `version.name` | `1.0.8` | `package.json` / `tauri.conf.json` / `Cargo.toml` / `Cargo.lock` / `app_config.rs` | 安装包版本、关于页、`/app/version/check` |
| `version.code` | `108` | `app_config.rs`（`VERSION_CODE`） | `/app/update?version=`、后台 `qt_app_update` 记录 |
| `sourcePlugin.hostApiVersion` | `2` | `source-update.ts`、`app_config.rs` | 宿主契约版本（与 Rust `HOST_API_VERSION` 同源） |
| `backend.dev` | `http://localhost:27000/api/v1/` | `app_config.rs`（`DEV_BASE_URL`） | **本机联调**后端地址（公开仓库只留这一个） |
| `backend.active` | `prod` | `app_config.rs`（`DEFAULT_BASE_URL`） | **当前生效**的后端；联调改 `dev` 后同步重编 |
| `platform.windows` / `.linux` / `.macos` | `1103` / `1104` / `1105` | `app_config.rs`（`UPDATE_TYPE` 字符串、`PLATFORM_CODE` 数值，均按 `target_os` 三选一） | 更新/消息/统计的平台号，以及平台插件目录请求与装载上报的 `platform` 字段 |
| `devServer.port` / `.hmrPort` | `1420` / `1421` | `tauri.conf.json` `build.devUrl`；vite 直接读 JSON | 开发服务器端口 |

> `backend.prod` **已从本文件移除**：生产后端地址是自有地址，见 §2.1。

派生文件总表（同步器负责的全部落点，共 6 个）：

```text
package.json                                   version
src-tauri/tauri.conf.json                      productName / version / identifier / title / devUrl
src-tauri/Cargo.toml                           [package] version
src-tauri/Cargo.lock                           name = "quietmusic" 那段 version
src/source-scripts/source-update.ts            HOST_API_VERSION
src-tauri/src/app_config.rs                    Rust 侧常量 + 一致性单测（整文件生成）
```

## 2.1 私有配置（自有域名 / 生产后端 / 官网）

**仓库是公开的，所以任何自有地址都不能出现在提交的文件里。** 这类值走一条独立的路：

```text
app.config.local.json          （不提交，模板 app.config.local.json.example）
        │  pnpm config:sync
        ▼
src-tauri/src/private_config.rs （不提交，由同步器整文件生成）
        │
        ▼
runtime_config.rs               （运行期还能被同名的 app.config.local.json 覆盖）
```

| 字段 | 落点 | 谁读 |
|---|---|---|
| `backendBaseUrl` | `private_config.rs` `BACKEND_BASE_URL` | `runtime_config::base_url()` → `AstralClient::new`（在线试听 / 登录 / 云同步 / 更新检查） |
| `officialSiteUrl` | `private_config.rs` `OFFICIAL_SITE_URL` | `runtime_config::official_site_url()` → `official_site_url` 命令 → 设置页「关于」与「如何设置音源」的入口 |
| `ownDomains` | `private_config.rs` `OWN_DOMAINS` | `net_guard::is_own_host()`（明文 http 下载的白名单） |

### 为什么分「编译期」和「运行期」两层

不是重复：**编译期**那层让发布包里带着真实地址（用户机器上没有配置文件也能用）；
**运行期**那层让运维改地址不必重新发版，也让测试能把客户端指向本机服务。

运行期查找顺序（先命中先用，见 `src-tauri/src/runtime_config.rs`）：

1. 环境变量 `QT_CONFIG_FILE` 指向的文件（调试用）；
2. **exe 所在目录**的 `app.config.local.json`（便携部署 / 正常安装）；
3. `%APPDATA%\QuietMusic\app.config.local.json`（数据目录）；
4. 当前工作目录的 `app.config.local.json` —— **最后**：工作目录不可靠（开发时是
   `src-tauri/`，从快捷方式启动时是「起始位置」里填的任意目录）。

自有域名后缀还可以用环境变量 `QT_OWN_DOMAINS`（逗号分隔）临时覆盖。测试**不走**
环境变量：`own_domain_suffixes()` 是 `OnceLock` 缓存的，改环境变量只在第一次读之前
有效，多线程并行跑用例时会变成「看谁先跑」。测试改用
`runtime_config::set_own_domains_for_test()`（线程局部，用例之间天然隔离）。

### 缺配置时会发生什么（刻意不 panic）

| 场景 | 行为 |
|---|---|
| 没有 `app.config.local.json`（公开仓库 / CI 裸构建） | 编译照常通过：`build.rs` 补空壳、同步器写同义空壳；`BACKEND_BASE_URL` 是空串 |
| 运行期也没有任何私有配置 | `runtime_config::base_url()` 打一条 **ERROR**（说明在线能力不可用，而不是"网络有问题"），回落到本机联调地址 |
| `ownDomains` 为空 | `is_own_host()` 永远返回 false ⇒ 明文 http 下载**一律被拒**。这是收紧方向，正是想要的行为 |
| `officialSiteUrl` 为空 | 设置页不渲染官网那几行（宁可没有入口，也不给打不开的链接） |

### 本地开发怎么用

```powershell
Copy-Item app.config.local.json.example app.config.local.json
# 填上 backendBaseUrl / officialSiteUrl / ownDomains，然后
node scripts/sync-config.mjs      # 或 pnpm config:sync
```

不填也能开发：纯前端 / 本地播放功能与后端地址无关；需要联调后端时把
`app.config.json` 的 `backend.active` 改成 `dev` 即可（那条地址是公开的本机地址）。

**改地址不必重新编译**：把填好的 `app.config.local.json` 放到 exe 旁边
（或 `%APPDATA%\QuietMusic\` 下），运行期 `runtime_config` 会覆盖编译期常量。
调试时也可以用 `QT_CONFIG_FILE` 显式指定任意路径。

### 发布构建如何注入私有配置

[`.github/workflows/release.yml`](../.github/workflows/release.yml) 在正式标签构建中对 Windows、Linux 和 macOS 统一执行 `node scripts/sync-config.mjs --release`。该命令要求 `backend.active` 为 `prod`，从仓库 Secret 创建 `app.config.local.json`，再生成并核对 `private_config.rs`。分支试包与手动试包使用公开配置。

| Secret | 必填 | 内容 |
|---|---|---|
| `QT_BACKEND_BASE_URL` | ✅ | 生产后端地址（`https://<自有域名>/api/v1/`） |
| `QT_OFFICIAL_SITE_URL` | ✅ | 官网根地址（不要带尾斜杠） |
| `QT_OWN_DOMAINS` | ✅ | 自有域名后缀，逗号分隔（如 `example.com,cdn.example.com`） |

缺失或格式错误的配置会中止发布。公开校验 `--check` 始终跳过私有文件。

## 3. 护栏：手改会在哪里失败

| 位置 | 守什么 |
|---|---|
| `tests/config.test.ts` | 6 个派生文件全部与 `app.config.json` 一致；版本名↔版本号自洽；**公开配置里的每个 http(s) 地址都必须指向本机**（断言不写具体域名，否则测试自己就成了泄露点），且 `backend.prod` 字段不存在 |
| `src-tauri/src/app_config.rs` 的 `#[cfg(test)]` | 逐项比对 JSON；`DEFAULT_BASE_URL` 跟随 `backend.active`；`version.name ↔ version.code`；`env!("CARGO_PKG_VERSION")`（Cargo.toml）↔ JSON；`UPDATE_TYPE` / `PLATFORM_CODE` 与 `platform.<当前目标>` 一致且两者同源 |
| `src-tauri/src/runtime_config.rs` 的 `#[cfg(test)]` | 域名后缀归一化；`host_is_own` 的后缀陷阱（`example.com.evil.com` 不算自家域名）；后缀列表为空时谁都匹配不上 |
| `.github/workflows/ci.yml` 的「公开仓库不得出现自有地址」 | `git grep` 扫全仓：出现自有域名直接红。它拦的是测试夹具与注释里手滑写回真实域名 |
| `pnpm test` / `pnpm build` | 前者跑 `--check` 直接失败；后者先同步再构建 |
| `scripts/sync-config.mjs` | 正则未命中会报错（说明文件被改得不像样了），不会静默跳过；`private_config.rs` **不参与 `--check`**（有私有文件时它本来就该与仓库版本不同） |

## 4. 发布一个新版本（PC 应用）

```text
1. 改 app.config.json 的 version.name 与 version.code
   （如 1.0.8 → 1.0.9 对应 code 109；两个必须一起改，单测会校验自洽）
2. pnpm config:sync              # 或直接 pnpm build，它会先同步
3. pnpm config:check && pnpm test && (cd src-tauri && cargo test --lib)
4. 打包（见 docs/PACKAGING.md），产物：
   Windows  src-tauri/target/release/bundle/nsis/QuietMusic_<版本>_x64-setup.exe
   Linux    src-tauri/target/release/bundle/deb|appimage/QuietMusic_<版本>_amd64.*
   macOS    src-tauri/target/release/bundle/dmg/QuietMusic_<版本>_<arch>.dmg
5. 算安装包 MD5 与字节大小
6. 上传安装包（GitHub Release / 对象存储）
7. 后台「版本更新」新增记录（**每个平台一条，type 分别填** 1103 Windows /
   1104 Linux / 1105 macOS）：versionCode、versionName、downloadUrl、
   browserUrl、isGithub=1、md5、fileSize、channel、isForce、isPublished=0
8. 用当前版本自测 /app/version/check 通过（未发布也能校验通过）
9. 确认无误后 isPublished 置 1，客户端开始收到更新

> Linux / macOS 记录同样要建；这两端没有应用内自装，`browserUrl` 是用户真正下载的入口
> （Windows 的 `browserUrl` 只是备用）。
```

> **`version.code` 是发版版本号**（`major*100 + minor*10 + patch`：1.0.0 → 100、1.0.8 → 108），
> 必须与后台 `qt_app_update` 记录一致 —— 更新检查就是拿它比大小。传错等于「永远没有更新」。

## 5. 平台插件（`sourcePlugin`）

`app.config.json` 的 `sourcePlugin.hostApiVersion` 为 `2`。同步器将版本写入 `source-update.ts` 和 `app_config.rs`。应用只携带插件宿主，用户从「设置 → 插件中心」选择平台。

- 官方目录通过 `GET /app/source/plugins` 返回 schema 4，查询条件包含系统编号、应用版本号和宿主版本。Astral 从 CNB 读取发行目录并核验签名，只向符合投放条件的客户端返回已发布的插件信息。客户端下载文件时直连记录中的 CNB 发行地址，并核对大小、SHA-256 与签名。
- 安装入口支持目录、HTTPS 链接与本地文件。官方脚本为 `.qtplugin`，原生端核对 Ed25519 签名、系统、版本、清单和大小。下载按公网 HTTPS 规则校验。自定义 HTTP 插件使用 JSON，限声明式模板和获准域名。
- LX 和 MusicFree 支持导入 `.js` 文件。前者给已安装平台添加可排序的线路，后者注册独立平台。兼容脚本通过 QuickJS WASM 执行，只能发起匿名请求。加密的 `.qtplugin` 用作者单独提供的解锁码打开，重启后需重新解锁。
- 插件文件按摘要保存到数据根下的 `source-plugins/`。安装以预览时的修订号为准。可保留上个版本，手动回退后固定。官方撤销优先于本地固定，恢复需用户确认并重新核对官方目录。
- 覆盖升级时从原数据根读取 `source-bundle/state.json`。按旧版单包、统一包或数据与播放分槽记录识别生效的官方内容。旧包和平台插件的版本号独立计数。仅启用一面的用户保留原使用范围，平台总开关和顺序仍用原偏好。
- 客户端只向官方目录请求当前系统兼容的签名版本。旧线路表只迁移可识别的线路标识、顺序、停用状态和允许借用的目标，已有插件配置优先。旧脚本、地址与凭据不会写入插件。
- 公开预览版没有正式服务配置。目录未配置或请求失败时，宿主可以从应用资源目录下的 `offline-plugins/` 读取各平台独立文件，如 `quietmusic.qq.qtplugin`。Windows 将这个目录放在 `quietmusic.exe` 旁。目录仅接收与宿主公钥配套的官方签名文件，忽略外部索引，不加载链接文件。缺少的平台保持待迁移；已撤销版本仍需在线核对恢复授权。默认公开构建只包含宿主。
- 成功的平台按修订号一并落盘，断网后在恢复联网、下次启动或点击「继续迁移」时补齐。手动安装的官方插件同样继承旧设置，已卸载的平台不会被自动装回。「停止自动迁移」保留已装插件和原文件，剩余平台可手动安装。
- 轻听账号通过 `/app/user/plugin-routes` 手动读写官方线路偏好。云端版本冲突时重新读取并确认。读取先进入草稿，本机保存后生效。HTTP 请求模板、登录信息与授权、单曲选择仅存本机。

按平台分发的插件与主程序分别版本化。验证账号集成时先构建可信的插件工程，再使用 `pnpm test:account-integration ../qt-sources`。入口加载 `dist/quietmusic.wyy.qtplugin` 与桌面宿主，请求由测试夹具响应。

## 6. 安装包行为（Windows，NSIS 自定义模板）

> Linux 的 deb/AppImage 与 macOS 的 app/dmg 没有安装器脚本，行为见 `docs/PACKAGING.md`。

`tauri.conf.json` 的 `bundle.windows.nsis.template` 指向 `src-tauri/nsis/installer.nsi`，基于 Tauri CLI 2.13.1 的官方模板，保留三处标有 `QuietMusic custom patch` 的定制。

- `QuietMusicPageReinstall` 比较已安装的 NSIS 版本。同版重装和升级时调用 `Abort` 跳过选择页，直接沿用安装目录覆盖安装。WiX/MSI 迁移和降级交给官方 `PageReinstall` 处理。
- 安装时将轻听注册到 `OpenWithProgids` 和 `RegisteredApplications`，通过 `--play` 打开文件。用户原有的默认播放器继续生效。
- 卸载时只移除轻听自己的候选项、ProgID 和应用能力注册。

升级 CLI 时按对应版本标签取出官方模板，核对 `pages/reinstall.nsh` 和快捷方式宏，再移植这三处定制。运行 `pnpm exec -- tauri build --runner cargo --ci --bundles nsis -- --locked` 后，检查生成的安装脚本中五种扩展名、中文快捷方式、覆盖升级与降级分支。[官方模板](https://github.com/tauri-apps/tauri/blob/tauri-cli-v2.13.1/crates/tauri-bundler/src/bundle/windows/nsis/installer.nsi)

## 7. 常见坑（本项目实测）

1. 建议通过 GitHub Actions 的 Release 手动试包，步骤见《打包文档》。
2. pnpm 12 传递 Cargo 参数时要保留两处 `--`，例如 `pnpm exec -- tauri build --runner cargo --ci --bundles nsis -- --locked`。
3. Windows 链接时若报 `os error 5`，检查当前构建目标的可执行文件是否被占用。
4. Cargo 默认使用 crates.io。若连接已停用的本地镜像，请检查用户和项目的 `.cargo/config.toml` 中的源替换配置。
5. 所有带中文的配置文件（`tauri.conf.json`、`app.config.json`）必须 **UTF-8 无 BOM**，
   否则窗口标题/安装包名会乱码。改完用 `Get-Content -Encoding UTF8` 确认。
6. PowerShell 5.1 读 UTF-8 文件会显示乱码（那是**显示**问题，不代表文件坏了）；
   判断文件编码请用编辑器或 `read` 工具，不要凭 `Get-Content` 的输出下结论。
7. 不要用 `>nul` 这类 POSIX 写法 —— 在 PowerShell 里会生成一个名为 `nul` 的垃圾文件
   （已在 `.gitignore` 里，但别制造它）。
8. **用户报「本地模型调用失败」时的排查顺序**（每日推荐 → 本地模型）：
   ① 设置页「AI」分节点「试连」，先确认地址 / Key / 模型名三件事通不通；
   ② 通但生成仍失败，多半是**上游对该模型偶发拒绝**（中转站常见 429 / 5xx / `request illegal`），
      代码侧已做 3 次重试与退避（`src-tauri/src/ai_local.rs` 的 `CHAT_ATTEMPTS` / `retryable_status`），
      仍失败就换个模型试 —— 实测 `deepseek-v4.1-flash` 在 `api.haogpt.net` 上约六成请求被拒；
   ③ 想看原始原因就把 toast 里的文案记下来，它透传的是上游错误体里的 `error.message`；
   ④ 这些配置存在 SQLite 的 `settings` 表（`ai.profiles` / `ai.activeProfile`），**不在任何配置文件里**，
      所以改 `app.config.json` 不会影响它。

## 8. 仓库卫生（哪些是产物、哪些被保留）

`.gitignore` 覆盖：`node_modules/`、`dist/`、`dist-sources/`、`src-tauri/target/`、
`.cargo-home/`、`.pnpm-store/`、`.npm-cache/`、`.vite-cache/`、`tmp/`、`.tmp/`、
`src-tauri/gen/schemas/`、`src-tauri/.cargo/`、`release-pending/`、`diag-*.mjs`、
`diag-live-rank-*.json`、`*.log`、`nul`，以及两个**私有配置**文件
`app.config.local.json` 与 `src-tauri/src/private_config.rs`（见 §2.1）。

**可以随时删（会自动重建）**：`dist/`、`.vite-cache/`、`.npm-cache/`、
`src-tauri/gen/schemas/`、`src-tauri/target/debug/`（debug 产物，删后 `tauri dev` 首次重编较慢）、
`.cargo-home/`（**已废弃**：当前依赖缓存在默认 `~/.cargo`，此目录是历史遗留约 1.3 GB）。

**不要删**：

| 目录 | 原因 |
|---|---|
| `node_modules/`、`.pnpm-store/` | 本机 pnpm 安装不稳，删了可能装不回来 |
| `src-tauri/target/release/` | 保留可让 release 重编只需几分钟；安装包产物也在这里 |

**本地保留、不入库**（已加进 `.gitignore`，`git rm --cached` 过；文件仍在本机）：

| 项 | 说明 |
|---|---|
| `release-pending/` | 历史发布暂存（内置包时代的产物），公开线已不再使用 |
| `diag-live-rank.mjs`、`diag-line-verdict.mjs` | 线路排名复测工具（本机排障用） |
| `diag-live-rank-1101.json`、`diag-live-rank-1101-kw-wyy.json` | 复测原始数据（约 471 KB），本机留存复查用 |
