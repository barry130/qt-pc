import { t, type MessageKey } from "@/lib/i18n";
import { supportsIsland } from "@/lib/island-support";

interface SettingsSection {
  section: string;
  title: MessageKey;
  keywords: string;
  rows?: [MessageKey, string][];
}

export const SETTINGS_SECTIONS: SettingsSection[] = [
  {
    section: "general", title: "settings.section.general", keywords: "通用 general 文件关联 协议",
    rows: [
      ["settings.language", "语言 language"],
      ["settings.general.autostart.title", "开机自启 自动启动 autostart"],
      ["settings.general.cacheLimit.title", "缓存大小 容量 cache limit"],
      ["settings.general.cacheDir.title", "缓存目录 缓存位置 cache folder"],
      ["settings.general.clear.title", "清理缓存 清空缓存 clear cache"],
      ["settings.general.backup.title", "数据备份 导入 导出 恢复 backup restore"],
      ["settings.general.log.title", "日志 log"],
    ],
  },
  {
    section: "desktop-lyric", title: "settings.section.desktopLyric", keywords: "桌面歌词 desktop lyrics 字号 字间距 行距 颜色 描边 背景 透明度",
    rows: [
      ["settings.desktopLyric.alwaysOnTop", "置顶 always on top"],
      ["settings.desktopLyric.lock", "锁定 穿透 lock"],
      ["settings.desktopLyric.font", "字体 font"],
      ["settings.desktopLyric.resetPosition", "重置位置 reset position"],
    ],
  },
  {
    section: "island", title: "island.title", keywords: "灵动岛 dynamic island 桌面 悬浮 播放控制",
    rows: [
      ["island.enable", "开启 开关 启用 enable"],
      ["island.shape", "外观 顶部 胶囊 触顶 刘海 notch pill capsule"],
      ["island.width", "长度 宽度 尺寸 收起 compact width size"],
      ["island.expandedWidth", "展开长度 宽度 尺寸 expanded width size"],
      ["island.matchCompact", "同步 收起 展开 宽度 行数 一样 相同 match sync"],
      ["island.scrollLyrics", "长歌词 滚动 跑马灯 省略号 scrolling lyrics marquee"],
      ["island.x", "横向 水平位置 移动 定位 position horizontal"],
      ["island.y", "纵向 垂直位置 vertical"],
      ["island.showCover", "封面 专辑 cover"],
      ["island.showWaveform", "波形 动效 频谱 waveform animation"],
      ["island.lines", "歌词行数 多行 lyrics lines"],
      ["island.expandedLines", "展开 歌词行数 expanded"],
      ["island.fontSize", "歌词 字号 文字大小 font size"],
      ["island.showTranslation", "歌词 翻译 译文 translation"],
      ["island.clickThrough", "鼠标穿透 点击穿透 下方 遮挡 click through pass through"],
      ["island.opacity", "透明度 opacity"],
      ["island.hoverExpand", "悬停 单击 展开 hover click"],
      ["island.idleClock", "空闲 日期 时间 时钟 date time clock"],
      ["island.calendarOnIdle", "日历 月历 calendar"],
      ["island.sundayFirst", "日历 周日 周一 星期 week sunday"],
      ["island.hour12", "时间格式 12小时 24小时 hour clock"],
      ["island.monitorEnable", "系统监控 系统状态 资源占用 轻听占用 CPU 处理器 内存 GPU 显卡 网速 网络 上传 下载 进程排行 刷新间隔 常驻 system monitor memory network top processes"],
    ],
  },
  {
    section: "playback", title: "settings.section.playback", keywords: "播放 playback",
    rows: [
      ["settings.playback.startupAutoplay.title", "启动自动播放 autoplay"],
      ["settings.playback.rowClick", "单击 双击 点击 double click"],
      ["settings.playback.density", "行高 行距 紧凑 标准 舒适 density compact"],
      ["settings.playback.outputDevice.title", "音频输出设备 耳机 扬声器 音箱 蓝牙 headphones speaker bluetooth output device"],
      ["settings.playback.outputMode.title", "输出模式 独占 wasapi"],
      ["settings.playback.gapless.title", "无缝播放 gapless"],
      ["settings.playback.localFirst.title", "本地优先 local first"],
      ["settings.playback.speed.title", "倍速 速度 speed"],
    ],
  },
  { section: "player-bar", title: "settings.section.playerBar", keywords: "播放条 播放栏 底栏 按钮 player bar" },
  {
    section: "sound", title: "settings.section.sound", keywords: "声音 音效 sound",
    rows: [
      ["settings.sound.styleAnalysis.title", "曲风识别 音乐风格 模型 discogs effnet genre recognition"],
      ["settings.sound.loudnorm.title", "响度均衡 音量标准化 loudness"],
      ["settings.sound.scene.title", "夜间轻听 整张专辑 原始动态 场景 scene presets"],
      ["settings.sound.replayGain.title", "回放增益 replaygain"],
      ["settings.sound.pitch.title", "升降调 变调 pitch"],
      ["settings.sound.fade.title", "淡入淡出 fade"],
      ["settings.sound.spectrum.title", "频谱 spectrum"],
      ["settings.sound.eq.title", "均衡器 eq equalizer"],
    ],
  },
  {
    section: "download", title: "settings.section.download", keywords: "下载 download",
    rows: [
      ["settings.download.dir.title", "目录 位置 路径 folder"],
      ["settings.download.nameFormat.title", "文件名 命名 filename"],
      ["settings.download.saveCover.title", "封面 cover"],
      ["settings.download.saveLyric.title", "歌词 lyrics"],
      ["settings.download.concurrency.title", "并发 同时下载 concurrency"],
    ],
  },
  {
    section: "network", title: "settings.section.network", keywords: "网络 network",
    rows: [
      ["settings.network.proxyMode.title", "代理 proxy"],
      ["settings.network.timeout.title", "超时 timeout"],
      ["settings.network.test.title", "连接测试 test"],
    ],
  },
  { section: "ai", title: "settings.section.ai", keywords: "AI 模型 引擎 模型配置 字幕 口味 models subtitles" },
  { section: "dislike", title: "settings.section.dislike", keywords: "不喜欢 屏蔽 黑名单 blacklist" },
  { section: "source-package", title: "settings.section.sourcePackage", keywords: "插件 音源 平台 安装 导入 线路 排序 换源 自定义 更新 source plugin priority" },
  { section: "shortcut", title: "settings.section.shortcut", keywords: "快捷键 热键 键盘 hotkey keyboard" },
  { section: "about", title: "settings.section.about", keywords: "关于 版本 更新 诊断 数据目录 反馈 隐私 version update privacy" },
];

export interface SettingsMatch {
  section: string;
  label: string;
  focus?: MessageKey;
}

export function searchSettings(query: string): SettingsMatch[] {
  const terms = query.trim().toLowerCase().split(/\s+/);
  const matches = (text: string): boolean => {
    const normalized = text.toLowerCase();
    return terms.every((term) => normalized.includes(term));
  };
  const results: SettingsMatch[] = [];
  for (const { section, title, keywords, rows } of SETTINGS_SECTIONS) {
    if (section === "island" && !supportsIsland()) continue;
    const label = t(title);
    const group = `${t("settings.title")} settings 设置 ${section} ${label}`;
    if (matches(`${group} ${keywords}`)) {
      results.push({ section, label });
      continue;
    }
    for (const [focus, aliases] of rows ?? []) {
      const rowTitle = t(focus);
      if (matches(`${group} ${rowTitle} ${aliases}`)) {
        results.push({ section, label, focus });
      }
    }
  }
  return results;
}
