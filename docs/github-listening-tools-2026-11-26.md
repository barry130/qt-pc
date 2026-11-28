# GitHub 参考与双端实用功能改进

日期：2026-11-26。接续私人 FM、字幕/翻译、搜索/队列、投屏/TV 与睡眠定时改进。
本轮由同一代理独立完成，没有子代理。范围覆盖队列、历史、播客和下载管理。

## 参考源码

通过 GitHub 直接阅读以下固定版本，只参考交互及状态组织；没有复制源码、素材或引入运行依赖。

| 项目 | 阅读源码 | 对本项目的启发 |
| --- | --- | --- |
| Feishin（桌面音乐客户端） | [save-as-playlist-form.tsx](https://github.com/jeffvli/feishin/blob/760b7829e3c2d9c3811ac46abc36e72f30f6d42d/src/renderer/features/playlists/components/save-as-playlist-form.tsx) | 将当前列表保存成歌单，处理名称、提交状态和失败 |
| Audacious（桌面播放器） | [playlist-utils.cc](https://github.com/audacious-media-player/audacious/blob/bfd5c790a6173072a00978fa870ba92cf04e03b2/src/libaudcore/playlist-utils.cc) | 播放列表去重与顺序维护 |
| AntennaPod（Android 播客） | [FeedItemFilter.java](https://github.com/AntennaPod/AntennaPod/blob/4dd48842391846fcb4b64071b11734cb70bf7943/model/src/main/java/de/danoeh/antennapod/model/feed/FeedItemFilter.java)、[SkipPreferenceDialog.java](https://github.com/AntennaPod/AntennaPod/blob/4dd48842391846fcb4b64071b11734cb70bf7943/app/src/main/java/de/danoeh/antennapod/ui/screen/feed/preferences/SkipPreferenceDialog.java) | 按收听状态组织单集，提供容易操作的回听/跳转 |
| Audiobookshelf（有声书/播客） | [BookmarksModal.vue](https://github.com/advplyr/audiobookshelf/blob/5de038dafda294d13ca48861eda7d4405bbd7368/client/components/modals/BookmarksModal.vue) | 时间点加备注、单集书签列表、点击回听 |

## 已落地的能力

| 功能 | qt-pc | qt-uniappx |
| --- | --- | --- |
| 队列保存为歌单 | 队列工具栏，可新建或加入已有本地歌单 | 底栏队列/播放页队列的管理菜单，可新建或选择已有歌单 |
| 保存内容保持确定 | 打开面板时克隆歌曲快照，播放/队列变化不改待保存内容 | 相同；复用既有 QtPlaylistPicker 与版本冲突选择 |
| 精确去重 | 引擎线程按来源、ID、CUE 区间去重；保留当前及明确的下一首 | 按来源和 ID 去重；保持当前对象、进度和播放代次；同步原生播放顺序 |
| 历史搜索 | 歌名/歌手/专辑多词组合过滤，显示结果数 | 相同；清除恢复列表，搜索变更清理选择状态 |
| 播客搜索与筛选 | 标题/简介搜索，全部/未听完/继续听/已完成 | 相同，筛选结果继续按 24 条分页 |
| 播客排序与标记 | 最新/最早优先，标记听完/未听 | 相同；未听重置续播位置 |
| 时间书签 | 播客页及字幕页入口，备注、删除、点击时间定位 | 播客页及播放页字幕工具栏入口，完整页面层 QtSheet |
| 快速回听 | 后退 15 秒、前进 30 秒；按内容时长夹取 | 相同，尊重投屏设备定位能力 |
| 失败下载批量重试 | 新增“重试全部失败”，复用并发受限的原有下载通路 | 已有该能力，沿用现有实现 |

历史搜索过滤当前已载入记录：桌面当前最多 200 条，不代表服务端全量历史搜索。
书签按音频直链分别保存在本机，每集最多 200 条、备注最多 120 字；
同一秒再次添加会更新备注，暂不跨设备同步。

## 关键一致性与错误处理

- 队列保存沿用现有收藏与版本选择规则，不自动把同名歌曲判断成同一版本。
  桌面创建歌单后若写入失败，重试复用已创建的歌单；提交期间禁止重复提交及遮罩关闭。
  两端校验打开时的账号代次，换号后不能写入新账号。
- 手机随机播放顺序按队列剩余出现次数同步，去重不重新洗牌，也不让旧播放顺序
  把重复项带回来。普通同步保留用户有意重复加入的歌曲。
- 桌面去重保留“下一首播放”的指定条目，避免更早的同曲重复项抢占其位置。
- 桌面快速切换订阅时，旧请求返回不能覆盖新订阅。
  标记持久化失败保留原标记并显示错误，正在播放的单集暂不允许手工改标记。
- 书签损坏/读取失败不会用空列表覆盖旧数据。桌面每集的写入串行处理，避免并发丢失。
  手机存储写失败会显示错误；换集关闭面板，并核对打开时的音频地址。
- 桌面书签定位携带原生播放代次和曲目身份，旧定位不能落到刚切换的歌曲。
  不支持定位的投屏仍可记录书签。
- 新增手机组件放在 QtUI，复用 QtSheet、QtButton、QtSegmented、QtPlaylistPicker。
  框架层的 TV 模态焦点、返回键和高度预算继续生效；宽屏间距使用固定 px。

## 验证记录

- `pnpm check`：236 个测试文件、2,267 条测试通过，含配置、TypeScript、
  字号/动效检查及 ESLint。
- `pnpm build`：生产前端构建通过。
- `node scripts/check-native.mjs test --offline --lib deduplicate`：
  来源/CUE/当前条目/指定下一首的 2 项原生回归通过；
  随后 `audio::queue::tests` 全部 44 项通过。
  日志 `_tmp/listening-native-final.log`、`_tmp/listening-native-queue.log`。
- 移动端 `npm run check`、`npm run check:tv` 完整回归；
  随机播放顺序调整后补跑完整检查与 `check:tv-queue`（17 组）。
- `check:listening-tools` 纳入移动端常规检查，7 组真实组件/服务回归覆盖
  队列快照、普通/随机去重、历史搜索、书签存储、紧凑/宽屏/TV、
  遥控器返回、换集失效与损坏存储保护。
- 播客测试覆盖搜索/排序/状态筛选、标记失败恢复和跨订阅迟到响应；
  原有 FM、字幕、投屏续播与 TV 检查继续执行。
- HBuilderX 5.34 Android Vapor bytecode 资源编译，最终日志
  `_tmp/listening-android-final.log`；资源输出在手机仓库
  `_tmp/listening-android-20261126`。
- 浏览器运行真实桌面组件，仅替换 IPC 为本地验收数据；
  检查 1280×720 与 960×600、浅色/深色、书签新增、歌单选择、
  多词搜索，浏览器错误日志为空。

桌面日志：`_tmp/listening-pc-check.log`、`_tmp/listening-pc-build.log`。
移动日志：`_tmp/listening-mobile-final.log`、`_tmp/listening-tv-check.log`、
`_tmp/listening-tv-queue-final.log`、`_tmp/listening-tools.log`。

未制作安装包/APK；Android 资源编译不等于原生插件整包编译。
没有连接手机或电视进行实际绘制、遥控器硬件和 DLNA 自动下一首验收，
因此测试结果不能替代设备验证。工作区既有改动保留，未创建提交或推送。

## 关联改进

- [FM 与字幕](fm-subtitles-2026-11-25.md)
- [音乐客户端参考与此前实现](github-music-reference-2026-11-25.md)
- [搜索与队列操作](github-search-queue-2026-11-25.md)
- [睡眠定时](github-sleep-timer-2026-11-26.md)
- [DLNA 实现与续播边界](DLNA_IMPLEMENTATION.md)

诊断包、听歌统计、收藏、手机批量重试等已有能力继续复用。
“值得借鉴”按实际功能缺口、双端适配和验证结果落地，不把其他项目的整张功能表
直接等同于本项目已完成。
