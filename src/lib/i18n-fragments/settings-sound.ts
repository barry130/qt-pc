import { defineFragment } from "@/lib/i18n-fragment";

/**
 * 设置 → 音效（均衡器/淡入淡出等）。
 *
 * 键前缀 `settings.sound.`；中文与英文必须一一对齐（少一条 `tsc` 会报错）。
 * 均衡器预设名在 `lib/fx.ts` 里仍是中文标识（下拉的 value 必须与它一致），
 * 组件按预设名映射到这里取当前语言的显示文案。
 */
export const messages = defineFragment({
  zh: {
    "settings.sound.loading": "正在读取音效设置…",

    "settings.sound.scene.title": "播放场景",
    "settings.sound.scene.night": "夜间轻听",
    "settings.sound.scene.album": "整张专辑",
    "settings.sound.scene.original": "原始动态",
    "settings.sound.scene.help": "夜间启用响度均衡和淡入淡出，整张专辑使用专辑回放增益，原始动态关闭这三项。",
    "settings.sound.scene.applied": "已应用{scene}，均衡器和音量保留原设置",
    "settings.sound.loudnorm.title": "响度归一化",
    "settings.sound.loudnorm.desc": "按曲目实际响度自动调增益（±12dB），切歌不再忽大忽小",

    "settings.sound.replayGain.title": "ReplayGain 响度",
    "settings.sound.replayGain.desc":
      "按音频文件自带的 ReplayGain 标签补增益：单曲模式逐首对齐，专辑模式保留专辑内的起伏",
    "settings.sound.replayGain.mode": "ReplayGain 响度模式",
    "settings.sound.replayGain.off": "关闭",
    "settings.sound.replayGain.track": "单曲",
    "settings.sound.replayGain.album": "专辑",

    "settings.sound.pitch.title": "升降调",
    "settings.sound.pitch.desc": "独立变调不变速，±12 半音；0 为原调，立即应用并记忆",
    "settings.sound.pitch.slider": "升降调（半音）",
    "settings.sound.pitch.lower": "降低一个半音",
    "settings.sound.pitch.raise": "升高一个半音",
    "settings.sound.pitch.reset": "恢复原调",
    "settings.sound.pitch.current": "升降调：{value} 半音",
    "settings.sound.pitch.localOnly": "仅本机播放；DLNA 远端不变调，设定将在下次本机播放时应用",
    "settings.sound.pitch.unit": "半音",
    "settings.sound.pitch.close": "关闭升降调菜单",

    "settings.sound.fade.title": "淡入淡出",
    "settings.sound.fade.desc": "暂停淡出、恢复淡入",

    "settings.sound.spectrum.title": "频谱背景",
    "settings.sound.spectrum.desc": "播放条实时频谱；关闭后不做计算",

    "settings.sound.eq.title": "均衡器",
    "settings.sound.eq.desc": "十段均衡（±12dB），自动防削波",
    "settings.sound.eq.preset": "均衡器预设",
    "settings.sound.eq.custom": "自定义",
    "settings.sound.eq.preamp": "前置放大",
    "settings.sound.eq.bandGain": "{band}Hz 增益",
    "settings.sound.eq.autoStyle.title": "按曲风自动匹配预设",
    "settings.sound.eq.autoStyle.desc": "切歌并识别出曲风后，自动切换到对应的 8 档均衡器预设",
    "settings.sound.eq.autoStyle.applied": "当前自动匹配：{preset}",
    "settings.sound.eq.autoStyle.disabledHint": "需先开启曲风识别功能后生效",

    "settings.sound.styleAnalysis.title": "曲风识别",
    "settings.sound.styleAnalysis.desc": "使用本地 AI 模型识别歌曲曲风。登录轻听后还可选择轻听服务端推荐。关闭可降低 CPU 占用。",
    "settings.sound.styleAnalysis.verifying": "正在校验并加载 AI 模型…",
    "settings.sound.styleAnalysis.verifyFailed": "AI 模型尚未安装或加载完成，请先安装并确保模型可用后再开启",

    "settings.sound.styleModel.title": "本地音乐曲风模型（Discogs-EffNet 18 MB）",
    "settings.sound.styleModel.desc": "音乐专精 400 类曲风模型；未安装时自动使用声学 DSP。模型采用 CC BY-NC-SA 4.0，仅限非商业用途。",
    "settings.sound.styleModel.ready": "增强模型已就绪",
    "settings.sound.styleModel.notInstalled": "未下载（当前使用声学 DSP）",
    "settings.sound.styleModel.runtimeReady": "运行库已就绪",
    "settings.sound.styleModel.runtimeNeeded": "首次安装将一并下载运行库",
    "settings.sound.styleModel.loaded": "模型已加载完毕",
    "settings.sound.styleModel.loading": "校验加载中…",
    "settings.sound.styleModel.notLoaded": "模型未加载",
    "settings.sound.styleModel.cachedCount": "已缓存 {count} 首曲风",
    "settings.sound.styleModel.install": "下载模型",
    "settings.sound.styleModel.cancel": "取消下载",
    "settings.sound.styleModel.delete": "删除模型",
    "settings.sound.styleModel.clearCache": "清空缓存",
    "settings.sound.styleModel.downloading": "正在下载模型… {percent}%",
    "settings.sound.styleModel.cleared": "已清空 {count} 条识别记录",

    "settings.sound.preset.flat": "平直",
    "settings.sound.preset.pop": "流行",
    "settings.sound.preset.rock": "摇滚",
    "settings.sound.preset.classical": "古典",
    "settings.sound.preset.jazz": "爵士",
    "settings.sound.preset.vocal": "人声",
    "settings.sound.preset.bassBoost": "低音增强",
    "settings.sound.preset.electronic": "电子",
  },
  en: {
    "settings.sound.loading": "Reading sound settings…",

    "settings.sound.scene.title": "Listening presets",
    "settings.sound.scene.night": "Night",
    "settings.sound.scene.album": "Album",
    "settings.sound.scene.original": "Original",
    "settings.sound.scene.help": "Night evens out volume and adds fades. Album uses album ReplayGain. Original turns off all three effects.",
    "settings.sound.scene.applied": "Applied {scene} with your current EQ and volume.",
    "settings.sound.loudnorm.title": "Loudness normalization",
    "settings.sound.loudnorm.desc":
      "Adjusts gain to each track's actual loudness (±12dB) so volume stays even between tracks",

    "settings.sound.replayGain.title": "ReplayGain loudness",
    "settings.sound.replayGain.desc":
      "Applies gain from the ReplayGain tags in the file: track mode evens out each song, album mode keeps the album's dynamics",
    "settings.sound.replayGain.mode": "ReplayGain loudness mode",
    "settings.sound.replayGain.off": "Off",
    "settings.sound.replayGain.track": "Track",
    "settings.sound.replayGain.album": "Album",

    "settings.sound.pitch.title": "Pitch",
    "settings.sound.pitch.desc": "Independent pitch shift without changing speed; ±12 semitones, 0 is original. Applies immediately and persists.",
    "settings.sound.pitch.slider": "Pitch shift (semitones)",
    "settings.sound.pitch.lower": "Lower by one semitone",
    "settings.sound.pitch.raise": "Raise by one semitone",
    "settings.sound.pitch.reset": "Reset to original pitch",
    "settings.sound.pitch.current": "Pitch: {value} semitones",
    "settings.sound.pitch.localOnly": "Local playback only. DLNA audio is not pitch-shifted; this setting applies next time you play locally.",
    "settings.sound.pitch.unit": "semitones",
    "settings.sound.pitch.close": "Close pitch menu",

    "settings.sound.fade.title": "Fade",
    "settings.sound.fade.desc": "Fade out on pause, fade in on resume",

    "settings.sound.spectrum.title": "Spectrum background",
    "settings.sound.spectrum.desc": "Live spectrum on the player bar; nothing is computed while off",

    "settings.sound.eq.title": "Equalizer",
    "settings.sound.eq.desc": "10-band EQ (±12dB) with automatic clipping protection",
    "settings.sound.eq.preset": "Equalizer preset",
    "settings.sound.eq.custom": "Custom",
    "settings.sound.eq.preamp": "Preamp",
    "settings.sound.eq.bandGain": "{band}Hz gain",
    "settings.sound.eq.autoStyle.title": "Auto-match EQ by song style",
    "settings.sound.eq.autoStyle.desc": "Automatically switch to the matching 8-preset EQ profile once a track's style is detected",
    "settings.sound.eq.autoStyle.applied": "Auto-applied: {preset}",
    "settings.sound.eq.autoStyle.disabledHint": "Enable Genre Recognition first to use this option",

    "settings.sound.styleAnalysis.title": "Genre recognition",
    "settings.sound.styleAnalysis.desc": "Identifies genres with a local AI model. Sign in to also use QingTing Server recommendations. Turn off to reduce CPU use.",
    "settings.sound.styleAnalysis.verifying": "Verifying and loading AI model…",
    "settings.sound.styleAnalysis.verifyFailed": "The AI model is not installed or loaded yet. Install and verify the model before enabling.",

    "settings.sound.styleModel.title": "Local music-genre model (Discogs-EffNet 18 MB)",
    "settings.sound.styleModel.desc": "Music-focused 400-class genre model; falls back to acoustic DSP when not installed. Licensed CC BY-NC-SA 4.0 for non-commercial use only.",
    "settings.sound.styleModel.ready": "Enhanced model ready",
    "settings.sound.styleModel.notInstalled": "Not installed (using acoustic DSP)",
    "settings.sound.styleModel.runtimeReady": "Runtime ready",
    "settings.sound.styleModel.runtimeNeeded": "Runtime will be downloaded automatically",
    "settings.sound.styleModel.loaded": "Model loaded",
    "settings.sound.styleModel.loading": "Verifying & loading…",
    "settings.sound.styleModel.notLoaded": "Model not loaded",
    "settings.sound.styleModel.cachedCount": "{count} tracks cached",
    "settings.sound.styleModel.install": "Download model",
    "settings.sound.styleModel.cancel": "Cancel",
    "settings.sound.styleModel.delete": "Delete model",
    "settings.sound.styleModel.clearCache": "Clear cache",
    "settings.sound.styleModel.downloading": "Downloading model… {percent}%",
    "settings.sound.styleModel.cleared": "Cleared {count} cached styles",

    "settings.sound.preset.flat": "Flat",
    "settings.sound.preset.pop": "Pop",
    "settings.sound.preset.rock": "Rock",
    "settings.sound.preset.classical": "Classical",
    "settings.sound.preset.jazz": "Jazz",
    "settings.sound.preset.vocal": "Vocal",
    "settings.sound.preset.bassBoost": "Bass Boost",
    "settings.sound.preset.electronic": "Electronic",
  },
});
