# PC DLNA 实现

## 模块与接口

- `src-tauri/src/dlna/protocol.rs`：SSDP、多网卡发现、设备描述与 SCPD XML、SOAP 控制和设备能力探测。
- `src-tauri/src/dlna/media.rs`：带随机令牌的媒体 HTTP 服务、本地/在线资源的 HEAD 与 Range；在线音频检查实际响应 MIME 和内容头。
- `src-tauri/src/dlna/mod.rs`：已发现设备、连接生命周期与控制操作代次。连接只接受发现记录中的设备 ID。
- `src-tauri/src/audio/dlna_adapter.rs`：接入 AudioEngine 的队列、PlayIntent 和 SourceMount。投屏不构建本地解码器；远端进度进入现有播放事件、歌词及收听统计路径。
- `src/components/player/DlnaButton.tsx`：设备选择、刷新、断开和切回本机。

IPC 为 `dlna_discover({ timeoutMs })`、`dlna_connect({ deviceId })` 与 `dlna_disconnect({ returnToLocal })`。`PlaybackState.cast` 是可空的会话快照，包含 `sessionId`、`generation`、设备 ID/名称及 `seek/volume/pause` 能力；原播放状态字段与 `position-changed` 事件继续沿用。

## 一致性约束

连接、加载、播放意图、定位和音量分别检查所属代次。旧设备、旧曲目和旧控制操作的回执不得覆盖当前状态；音量变化不取消播放意图。不支持暂停时在修改意图前拒绝操作；Play/Pause 请求失败只回滚仍有效的当前操作，并重新查询设备状态。

2026-11-26 电视切歌兼容：装载新曲前先发 `Stop`，确认 `STOPPED` / `NO_MEDIA_PRESENT` 后再发 `SetAVTransportURI` / `Play`。停止确认最多查询12次、间隔250ms、采用3秒截止时间；单次 SOAP 请求另受已有网络超时约束，因此不是严格3秒的总耗时保证。空设备拒绝 Stop 时允许继续装载；已确认 Stop 但仍在停止过程、查询失败或操作代次过期时不覆盖媒体。

装载/播放后使用8秒起播窗口，暂时的终态不立即停止轮询；持续 `TRANSITIONING` / 未知状态也会超时。新曲装载期间只宽限本会话上一首的准确 URI，忽略它的进度和结束证据，暂停装载也适用。确认新 URI 后立即收回宽限，任何其他非空地址仍按外部媒体接管处理；旧 URI 始终不更新也会超时。无媒体地址的 PLAYING 可以更新显示状态，但不能证明当前歌曲自然结束。

每次轮询先读 `GetPositionInfo`，需要时补查 `GetMediaInfo`，最后读 `GetTransportInfo`。传输状态必须最后读取，避免曲目在位置或媒体地址查询期间结束后，仍用较早的 `PLAYING` 配上已归零的位置或已清空的地址，撤销上一轮的有效结束证据。部分接收端在清空媒体后不再提供位置：只有位置查询返回 UPnP SOAP Fault `701` / `702`，且随后明确读到 `STOPPED` / `NO_MEDIA_PRESENT`，才按“本次无位置”处理。播放中的同类故障、其他位置错误或状态查询失败都不是曲终。

位置优先使用 `RelTime`，有效的零值不会被覆盖。仅当该字段为空或 `NOT_IMPLEMENTED` 时，才使用不超过已知曲长的 `AbsTime`。如果位置回包报告了正进度却省略 `TrackURI`，再用 `GetMediaInfo.CurrentURI` 核对曲目；查不到地址不算匹配，返回其他地址按切台处理。进度的新鲜度从收到位置回包时起算，不因后续查询耗时而延长。

远端自然结束与 Android 端采用同一规则：上一条有效设备回包必须为本次非空相同媒体地址的 `PLAYING`，原始位置大于零，且播放/定位控制版本仍一致。仅在该样本距今不超过 **5000ms**、时长大于 **2000ms**、仍希望播放时，才补偿两次回包间的单调时钟增量；候选位置取补偿位置与本次设备位置的较大值并封顶时长。候选位置进入 **时长3%（最少1800ms、最多8000ms）** 的尾窗，且本次状态为 `STOPPED` 或 `NO_MEDIA_PRESENT`、URI 相同或为空时，消费一次结束证据并走原队列推进。

空 URI 只是兼容条件，并非曲终的充分证据。暂停/停止/定位/重新加载、失败轮询和未知状态会撤销旧播放证据。相同/空 URI 的 `TRANSITIONING` 可保留本控制版本的新鲜证据，但不延长其5秒有效期。另兼容尾部1500ms内保持 PLAYING/PAUSED、原始进度连续至少3秒变化不超过500ms的设备；仅仍有播放意图且当前 URI 匹配时结束一次。过期样本不继续外推，重复终态不重复推进，音量控制不撤销播放资格。接收端遥控器在近尾手动停止/暂停时可能返回与自然曲终相同的 SOAP 数据，仅靠这些字段仍存在歧义；客户端暂停/Stop以及远离尾部的接收端 Stop 不自动下一首。

## 验证

在仓库根目录运行：

```bash
pnpm check
pnpm check:native
```

原生门禁使用公开配置和本轮独占的临时目录，不读写用户数据库或系统登录凭据。包含协议解析、媒体 Range、能力限制、控制竞态、自然结束判定以及播放器集成测试。前端包含投屏面板交互与播放器事件回归。

连播专项可运行 `node scripts/check-native.mjs test --offline --lib dlna`。回环 SOAP 测试从初始 `STOPPED` 开始，模拟 60 秒曲目在 58 秒后的归零或位置查询故障，验证两种终态均只推进原队列一次。另覆盖绝对时间与媒体地址回退、补查地址期间曲终、外来曲目、非终态故障、过期进度及控制变化。新增加载回归把真实队列产生的 `SourceLoadRequest` 交给生产 `Connection::load`，验证下一首的 `SetAVTransportURI` / `Play`、返回 `PLAYING`、媒体 HTTP 响应字节与目标文件一致，以及新曲目挂载。测试未实例化完整 `EngineInner`，也不验证真实接收端解码出声。

2026-11-26 回归增加慢 Stop 确认、Stop 超时不装载、空设备拒绝 Stop、新旧 URI 交接与起播超时。参考 [Kodi UPnPPlayer](https://github.com/xbmc/xbmc/blob/6106c84bb103414137f4d6921365d15b69cd5900/xbmc/network/upnp/UPnPPlayer.cpp) 的 Stop→确认停止→装载顺序，以及 [DSub DLNAController](https://github.com/daneren2005/Subsonic/blob/449a6dc69180701cf14889c4f156d259488cc98d/app/src/main/java/github/daneren2005/dsub/service/DLNAController.java) 的远端换曲流程。仅借鉴协议处理思路，未引入这些项目的源码或依赖。

本轮最终 DLNA 原生专项33项通过、1项需要独立模拟设备的用例默认忽略，日志 `_tmp/dlna-tv-native-final.log`。严格全仓 Clippy 未通过：现有 `live_subtitles/ffi.rs` 的多余借用，以及 `broadcast.rs` 的范围判断、检查后 unwrap、三处复杂类型，共6条告警；日志 `_tmp/dlna-tv-clippy-20261126.log`。这些文件不在本轮投屏修改内，未为通过门禁屏蔽规则。无真实电视出声验证，也未重新构建桌面发布安装包。

协议联调用例默认忽略，需显式启动仓库内的模拟设备。将下例 `192.168.1.20` 替换为本机实际局域网 IPv4，两个终端使用同一地址。SSDP 会校验响应来源与设备地址一致，因此不能用 `127.0.0.1` 进行发现联调。

```powershell
# 终端 1；stop 或 Ctrl+C 退出
node tools/dlna/emulator.mjs --host 192.168.1.20 --port 49160 --duration 30

# 终端 2
$env:DLNA_TEST_RENDERER_URL = 'http://192.168.1.20:49160/description.xml'
pnpm test:native --lib emulator_production_transport_and_media -- --ignored --nocapture
```

该用例经过生产 SSDP 发现、XML/SCPD、SOAP、本地媒体 HEAD/Range、播放/暂停/定位/音量和迟到操作隔离。模拟设备只探测媒体请求、不解码声音；通过它不代表真实电视兼容。工具详细用法见 [tools/dlna/README.md](../tools/dlna/README.md)。
