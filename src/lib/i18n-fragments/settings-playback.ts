import { defineFragment } from "@/lib/i18n-fragment";

/**
 * 设置 → 播放（输出设备、无缝播放、本地优先、倍速）。
 *
 * 键前缀 `settings.playback.`；中文与英文必须一一对齐（少一条 `tsc` 会报错）。
 */
export const messages = defineFragment({
  zh: {
    "settings.playback.rowClick": "歌曲行播放方式",
    "settings.playback.single": "单击",
    "settings.playback.double": "双击",
    "settings.playback.density": "歌曲列表密度",
    "settings.playback.compact": "紧凑",
    "settings.playback.standard": "标准",
    "settings.playback.comfortable": "舒适",
    "settings.playback.startupAutoplay.title": "启动时自动播放音乐",
    "settings.playback.startupAutoplay.desc": "打开则下次启动自动续播音乐，关闭时保持暂停。",
    "settings.playback.outputDevice.title": "音频输出设备",
    "settings.playback.outputDevice.desc": "跟随系统可随设备切换；固定设备适合多路输出",
    "settings.playback.outputDevice.followSystem": "跟随系统默认",
    "settings.playback.outputMode.title": "音频输出模式",
    "settings.playback.outputMode.desc":
      "共享模式兼容多应用；独占模式绕过系统混音直通 DAC（不可用时自动回退共享）",
    "settings.playback.outputMode.shared": "共享模式（推荐）",
    "settings.playback.outputMode.adaptive": "自适应采样率",
    "settings.playback.outputMode.exclusive": "WASAPI 独占直通",
    "settings.playback.gapless.title": "无缝播放",
    "settings.playback.gapless.desc": "提前加载下一首，缩短间隔",
    "settings.playback.localFirst.title": "本地优先播放",
    "settings.playback.localFirst.desc": "优先播放已下载与本地文件；关掉则始终在线",
    "settings.playback.speed.title": "默认倍速",
    "settings.playback.speed.desc": "当前 {speed}；立即生效并记忆",
  },
  en: {
    "settings.playback.rowClick": "Play a song with",
    "settings.playback.single": "One click",
    "settings.playback.double": "Double click",
    "settings.playback.density": "Song list density",
    "settings.playback.compact": "Compact",
    "settings.playback.standard": "Standard",
    "settings.playback.comfortable": "Comfortable",
    "settings.playback.startupAutoplay.title": "Play music on startup",
    "settings.playback.startupAutoplay.desc": "Resume music on the next launch when enabled; otherwise stay paused.",
    "settings.playback.outputDevice.title": "Audio output device",
    "settings.playback.outputDevice.desc":
      "Following the system switches devices automatically; pinning one suits multi-output setups",
    "settings.playback.outputDevice.followSystem": "Follow system default",
    "settings.playback.outputMode.title": "Audio output mode",
    "settings.playback.outputMode.desc":
      "Shared mixes with other apps; Exclusive bypasses the OS mixer for direct DAC output (auto-fallback if unavailable)",
    "settings.playback.outputMode.shared": "Shared (Recommended)",
    "settings.playback.outputMode.adaptive": "Adaptive sample rate",
    "settings.playback.outputMode.exclusive": "WASAPI Exclusive",
    "settings.playback.gapless.title": "Gapless playback",
    "settings.playback.gapless.desc": "Preloads the next track to shorten the gap",
    "settings.playback.localFirst.title": "Prefer local files",
    "settings.playback.localFirst.desc":
      "Play downloaded and local files first; turn off to always stream",
    "settings.playback.speed.title": "Default speed",
    "settings.playback.speed.desc": "Currently {speed}; applies immediately and is remembered",
  },
});
