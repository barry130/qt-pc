# GitHub 音乐软件参考与实现记录

日期：2026-11-25。范围：`qt-pc` 与 `qt-uniappx` 私人 FM 和文稿阅读，在已有 FM／实时字幕／翻译改进上继续完善。独立检查与实现，没有使用子代理。

## 参考来源

直接阅读 GitHub 仓库及对应源码，固定以下提交便于复核。借鉴交互和状态协调原则，没有复制上游实现、资源或引入这些项目的运行依赖。

| 项目 | 已检查内容 | 对轻听的启发 |
| --- | --- | --- |
| [YesPlayMusic](https://github.com/qier222/YesPlayMusic/tree/b4e0281cb016cc4edb46d49008d22fc259e830c8)，GPL-3.0 | [README.zh-CN](https://github.com/qier222/YesPlayMusic/blob/b4e0281cb016cc4edb46d49008d22fc259e830c8/README.zh-CN.md)、[now_playing.dart](https://github.com/qier222/YesPlayMusic/blob/b4e0281cb016cc4edb46d49008d22fc259e830c8/lib/pages/now_playing.dart)、[lrc.dart](https://github.com/qier222/YesPlayMusic/blob/b4e0281cb016cc4edb46d49008d22fc259e830c8/lib/music/lrc.dart) | 当前仓库是 Flutter 重写版；播放、队列与原文／译文集中呈现。轻听保留现有组件体系，补齐移动文稿显示语言。没有声称采用了它的 LRC 算法。 |
| [Metrolist](https://github.com/MetrolistGroup/Metrolist/tree/646a856d320994c8477b32db72d9cffd51a8ae9b)，GPL-3.0 | [RadioQueueBootstrap.kt](https://github.com/MetrolistGroup/Metrolist/blob/646a856d320994c8477b32db72d9cffd51a8ae9b/androidApp/src/main/kotlin/com/metrolist/android/playback/RadioQueueBootstrap.kt)、[AndroidQueueCoordinator.kt](https://github.com/MetrolistGroup/Metrolist/blob/646a856d320994c8477b32db72d9cffd51a8ae9b/androidApp/src/main/kotlin/com/metrolist/android/playback/AndroidQueueCoordinator.kt) | 补歌属于当前播放会话；队尾切歌可加入已有补歌任务，必须校验会话、去重并限制空批次探测。轻听在已有归属守卫上补上共用等待任务。 |
| [Apple Music Like Lyrics](https://github.com/amll-dev/applemusic-like-lyrics/tree/f3297962e138038c8f14ec83580bc21b1e2f9beb)，AGPL-3.0 | [scroll.ts](https://github.com/amll-dev/applemusic-like-lyrics/blob/f3297962e138038c8f14ec83580bc21b1e2f9beb/packages/core/src/lyric-player/base/scroll.ts) | 区分用户浏览和播放自动定位，主动 seek 可以恢复定位。该项目包含空闲后归位；轻听针对长篇播客文稿改成显式返回，是本项目的适配选择。 |

## 私人 FM

- 桌面主窗口的通用 `player.nextTrack()` 进入 FM 守卫；后台补歌与队尾点击共用正在执行的请求，快速连点只执行一次切歌。
- 原生队列事件可能早于追加回执。此时等待回执后再校验归属，避免把刚补入的歌曲误判为外部队列。真正换队列、换曲、暂停或停止 FM 后，旧切歌不会继续。
- 用户暂停采用独立的取消标记，不改变已接受的队列所有者；暂停后退出账号 FM 仍能恢复原列表。下一首解析播放地址期间暂停也能取消尚未发送的切歌。
- 移动端在统一的 `PlayerStore.next()` 接入 FM：普通播放按钮、手势及调用该入口的通知栏／自然播完回调都先处理补歌等待。仍保留「播完当前停止」的优先级。没有后续歌曲时，手动切歌提示并保留当前曲，自动播完暂停。
- 账号来源保留平台顺序，不额外引入账号负反馈；已有空批次探测上限、去重、账号授权检查和重试策略保留。

桌面原生自然播完、SMTC／媒体键和独立迷你窗不共享主窗口 JS 状态，仍按原生列表循环处理。本轮没有重构原生队列终止策略，不能据主窗口行为宣称所有播放入口完全统一。

## 文稿与译文

- 桌面支持搜索整集原文和译文，显示匹配数量和无结果状态；匹配行保留原始时间身份，点击后清除检索并跳到相应位置。结果每页最多 200 行，长文稿不一次创建全部节点。搜索计算不随播放时钟反复执行。
- 两端手动翻阅播客文稿后保持位置，播放和高亮继续。点击「回到当前播放」或主动跳转时间后恢复跟随。译文追加和行高重测不能抢回阅读位置。
- 移动宽窄布局都提供双语、仅原文、仅译文，沿用 Qt UI 选择面板。缺译句显示原文；双语中相同原文／译文只显示一次。当前页面内保留显示选择，尚未增加跨启动持久化。
- 普通音乐歌词仍使用原有跟随策略。此次没有改动 LRC 解析器、替换识别模型或声称识别／翻译准确率提高；此前的引擎积压策略、翻译供应商与缓存调整见 [首次改进记录](fm-subtitles-2026-11-25.md)。

## 验证与范围

- 桌面 TypeScript、相关 ESLint、字号／动效令牌检查与前端生产构建通过。
- 桌面 FM、播放器入口、文稿阅读及相关回归共 17 个文件、167 项通过，执行日志为 `_tmp/github-reference-playback.log`。原生事件／音频与外部账号服务为受控测试边界。
- 真实 React 文稿组件使用 420 句自编文稿检查 360／720／1100 像素内容宽度和明暗主题：跨页检索译文、点击定位、无结果、键盘浏览、恢复跟随与缺译回退正常，浏览器无错误日志。测试未启动真实音频。
- 移动完整 `npm run check` 通过，其中账号 FM 70 组、文稿翻译 14 项，并包含宽窄真实模板的长时间浏览／行高重测／恢复定位用例。
- HBuilderX 5.34 Android Vapor bytecode 资源编译通过，产物在 `_tmp/github-reference-android-20261125`。这是资源编译，未打安装包或完成真机／模拟器验证。
- 没有调用真实付费翻译或真实账号电台接口；离线边界测试不能替代服务端兼容性、设备触摸与识别质量验收。

未提交 Git commit；工作区原有改动保留。
