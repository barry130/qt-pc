# GitHub 参考续改：睡眠定时

日期：2026-11-26。接续私人 FM、字幕与搜索/队列改进；本轮由同一代理独立实现，没有子代理。

## 选择与参考

检查现有功能后，优先补齐已有睡眠定时的高频操作：自定义时长、查看剩余时间、
延长时间，以及到期后可靠停播。移动端已有“退出应用”，桌面端已有“暂停播放”，
本轮沿用各自行为并完善入口，没有引入新的运行依赖。

参考 Metrolist 的定时面板与状态组织，阅读的固定版本为
`299737f2247c9fd96a5b3f995c7c7544a27351cf`：

| 源码 | 借鉴点 |
| --- | --- |
| [SleepTimerDialog.kt](https://github.com/MetrolistGroup/Metrolist/blob/299737f2247c9fd96a5b3f995c7c7544a27351cf/shared/src/commonMain/kotlin/com/metrolist/shared/ui/components/SleepTimerDialog.kt) | 把定时时长、当前曲结束和取消集中在一个面板，允许用户输入分钟 |
| [SleepTimerController.kt](https://github.com/MetrolistGroup/Metrolist/blob/299737f2247c9fd96a5b3f995c7c7544a27351cf/shared/src/commonMain/kotlin/com/metrolist/shared/playback/SleepTimerController.kt) | 播放状态持有定时，界面负责展示与操作 |
| [SleepTimerDeadline.kt](https://github.com/MetrolistGroup/Metrolist/blob/299737f2247c9fd96a5b3f995c7c7544a27351cf/desktopApp/src/jvmMain/kotlin/com/metrolist/desktop/state/playback/SleepTimerDeadline.kt) | 以截止时间计算剩余量，不随弹层重建重新开始倒数 |

仅参考交互和状态组织，未复制上游源码、资源或依赖。本轮没有加入音量渐弱、
到点后继续等当前曲结束等额外模式。

## 桌面端变化

- 播放栏的睡眠定时入口保留，面板提供 10/15/20/30/45/60/90/120 分钟预设、
  1–720 整数分钟输入、播完当前曲后停止、再加 10 分钟、取消定时。
- 自定义输入支持回车；非法输入不会覆盖当前定时；IPC 请求期间阻止重复提交，
  失败保留面板与错误信息。
- 音频引擎发布 `sleepTimerEndAtMs`。切歌、重新打开面板、同样时长重新设置后，
  倒计时都以当前截止时间计算。原 `sleepTimerMs` 保留为请求时长和启用标识。
- 每秒展示更新只发生在打开的 `SleepTimerControls`，不让整个播放栏每秒重绘；
  关闭面板释放展示时钟。实际到期仍由 Rust 单调时钟控制。
- 到期覆盖 Playing / Loading / Buffering。本地源本身也被暂停，避免迟到的解码器
  完成后重新发声；当前曲后停止清理定时快照并保留队列位置。
- DLNA 到期时按设备能力选择 Pause 或 Stop，支持不提供 Pause 的电视。
  设备控制仍使用既有异步回执与错误显示。

关键实现：

- `src/components/player/SleepTimerControls.tsx`
- `src/components/PlayerBar.tsx`
- `src-tauri/src/audio/engine.rs`
- `src-tauri/src/audio/playback_commit.rs`
- `src-tauri/src/audio/state.rs`
- `src/lib/i18n-fragments/sleep.ts`：中英文文案

## 验证

- `pnpm check`：配置、TypeScript、字号/动效、ESLint 和 233 个测试文件全部通过，
  2,252 项测试通过，包含新增的 6 项睡眠定时 UI 回归。
- `pnpm build`：Vite 生产构建通过。
- `node scripts/check-native.mjs test --offline --lib sleep`：3 项原生测试通过，
  覆盖截止时间传递、当前曲结束消费、迟到解码器仍保持静音/暂停。
- `node scripts/check-native.mjs test --offline --lib dlna`：33 项通过，1 项原有忽略项。
- 浏览器运行真实 `SleepTimerControls` / `Popover`，仅替换 IPC；
  检查浅色/深色排版、自定义分钟回车提交、关闭后重新打开的倒计时。
- 更新一处旧 FM 文案断言以匹配既有界面，继续保留其来源隔离与隐藏口味控制的断言。

执行日志在 `_tmp/sleep-pc-check-20261126.log`、`_tmp/sleep-pc-build-20261126.log`、
`_tmp/sleep-native-20261126.log`、`_tmp/sleep-dlna-native-20261126.log`。
没有重新宣称严格 Clippy 全量通过：先前存在的无关警告不在本轮修复范围。

本轮未制作桌面安装包，未连接真实 DLNA 电视进行停播验收；浏览器及 SOAP 回归
不能替代设备测试。显示截止时间使用系统时间，实际到期使用单调时间，手动调整系统
时间可能暂时影响显示。既有未提交改动保留，未创建 Git commit。

## 后续候选

更新：下面两项已在后续的[双端实用功能改进](github-listening-tools-2026-11-26.md)
中实现并验证；本节保留睡眠定时完成时的检查记录。

检查队列入口和播客功能后，后续可优先研究“把当前队列保存为歌单”与
“带时间点的播客书签”。这两项尚未在本轮实现；诊断包、历史记录和现有收藏能力
已经存在，应先复用再补入口，避免再做一套。
