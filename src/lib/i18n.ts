import { create } from "zustand";
import * as ipc from "@/services/ipc";
import { messages as groupMessages } from "@/lib/i18n-fragments/settings-groups";
import { messages as generalMessages } from "@/lib/i18n-fragments/settings-general";
import { messages as playbackMessages } from "@/lib/i18n-fragments/settings-playback";
import { messages as playerBarMessages } from "@/lib/i18n-fragments/settings-player-bar";
import { messages as soundMessages } from "@/lib/i18n-fragments/settings-sound";
import { messages as networkMessages } from "@/lib/i18n-fragments/settings-network";
import { messages as downloadMessages } from "@/lib/i18n-fragments/settings-download";
import { messages as dislikeMessages } from "@/lib/i18n-fragments/settings-dislike";
import { messages as shortcutMessages } from "@/lib/i18n-fragments/settings-shortcut";
import { messages as aboutMessages } from "@/lib/i18n-fragments/settings-about";
import { messages as desktopLyricMessages } from "@/lib/i18n-fragments/settings-desktop-lyric";
import { messages as scrobbleMessages } from "@/lib/i18n-fragments/settings-scrobble";
import { messages as aiMessages } from "@/lib/i18n-fragments/settings-ai";
import { messages as sourcePackageMessages } from "@/lib/i18n-fragments/settings-source-package";
import { messages as playlistEditMessages } from "@/lib/i18n-fragments/playlist-edit";
import { messages as broadcastMessages } from "@/lib/i18n-fragments/broadcast";
import { messages as sleepMessages } from "@/lib/i18n-fragments/sleep";
import { messages as listeningMessages } from "@/lib/i18n-fragments/listening";
import { messages as listeningToolsMessages } from "@/lib/i18n-fragments/listening-tools";
import { messages as recognitionMessages } from "@/lib/i18n-fragments/recognition";
import { messages as discoveryMessages } from "@/lib/i18n-fragments/discovery";
import { messages as songStyleMessages } from "@/lib/i18n-fragments/song-style";
import { messages as serverRecommendMessages } from "@/lib/i18n-fragments/server-recommend";
import { messages as sourceAccountsMessages } from "@/lib/i18n-fragments/source-accounts";
import { messages as commonActionsMessages } from "@/lib/i18n-fragments/common-actions";

/**
 * 界面语言（B6）：先落一套「界面框架」翻译，正文内容（歌名、歌单名、简介）不译。
 *
 * 设计取舍：
 * - **不引 i18next / react-intl**：本项目的翻译需求只有「界面词条 + 少量插值」，
 *   引一套运行时又多一份要跟着版本走的依赖；键值表 + 一个 `t()` 足够，
 *   而且键是字符串常量，漏键在 `tsc` 里就能被 `MessageKey` 类型挡下来。
 * - **不会出现中英混排的「半截」**：没翻的键回退中文（`FALLBACK`），
 *   因为中文是原文、英文缺键时英文用户看到中文总比看到 `player.play` 强。
 * - **切换即时生效**：locale 放在 zustand store 里，用 `useT()` 的组件会重渲染；
 *   同时写进后端设置（`ui.locale`），下次启动 `loadLocale()` 读回来。
 */

export type Locale = "zh-CN" | "en-US";

export const LOCALE_SETTING_KEY = "ui.locale";
export const DEFAULT_LOCALE: Locale = "zh-CN";

/** 词条表：键在下面 `zhCN` 里定义，`enUS` 必须一一对齐（缺键由 fallback 兜住） */
const zhCN = {
  "nav.home": "首页",
  "nav.dailyRecommend": "每日推荐",
  "nav.dailyNew": "每日新歌",
  "nav.playlists": "歌单广场",
  "nav.charts": "排行榜",
  "nav.myPlaylists": "我的收藏",
  "nav.sourceAccounts": "音源平台管理",
  "nav.radio": "私人 FM",
  "nav.podcast": "播客",
  "nav.library": "本地音乐",
  "nav.downloads": "下载管理",
  "nav.history": "最近播放",
  "nav.stats": "听歌报告",
  "nav.assistant": "音乐助手",
  "player.play": "播放",
  "player.pause": "暂停",
  "player.prev": "上一首",
  "player.next": "下一首",
  "player.mute": "静音",
  "player.unmute": "取消静音",
  "player.volume": "音量",
  "player.collect": "收藏到歌单",
  "player.tools": "播放工具",
  "player.openPlaying": "打开播放页",
  "player.backFromPlaying": "返回之前页面",
  "window.minimize": "最小化",
  "window.maximize": "最大化",
  "window.restore": "还原",
  "window.close": "关闭",
  "settings.language": "界面语言",
  "settings.languageHint": "只切换界面词条；歌名、歌单名等正文内容保持原样。",
  "locale.zh": "中文",
  "locale.en": "English",
  // 第二轮（R84）：侧边栏分组、设置页页签、播放队列面板、通用按钮
  "sidebar.group.online": "在线 · {source}",
  "sidebar.group.onlineUnavailable": "在线 · 不可用",
  "sidebar.group.mine": "我的",
  "sidebar.group.assistant": "助手",
  "sidebar.group.listen": "收听",
  "sidebar.group.discover": "发现",
  "sidebar.group.library": "音乐库",
  "sidebar.search": "搜索音乐",
  "sidebar.account": "个人中心",
  "sidebar.login": "登录账号",
  "sidebar.expand": "展开侧边栏",
  "sidebar.collapse": "折叠侧边栏",
  "settings.title": "设置",
  "settings.titleWithSection": "设置 · {section}",
  "settings.search": "搜索设置",
  "settings.searchEmpty": "没有匹配的设置",
  "settings.section.general": "通用",
  "settings.section.desktopLyric": "桌面歌词",
  "settings.section.playback": "播放",
  "settings.section.playerBar": "播放条",
  "settings.section.sound": "音效",
  "settings.section.download": "下载",
  "settings.section.network": "网络",
  "settings.section.scrobble": "听歌上报",
  "settings.section.ai": "AI 与模型",
  "settings.section.dislike": "不喜欢列表",
  "settings.section.sourcePackage": "插件中心",
  "settings.section.shortcut": "快捷键",
  "settings.section.about": "关于",
  "queue.title": "播放队列（{count}）",
  "queue.empty": "队列为空",
  "queue.search": "搜索播放队列",
  "queue.noMatch": "没有匹配的歌曲",
  "queue.nowPlaying": "正在播放",
  "queue.playNext": "下一首播放",
  "queue.remove": "从队列移除",
  "queue.clear": "清空队列",
  "queue.clearAfter": "清空后续",
  "queue.close": "关闭队列",
  "queue.locate": "定位当前播放",
  "queue.save": "保存到歌单",
  "queue.deduplicate": "移除重复歌曲",
  "queue.batch": "批量管理",
  "queue.exitBatch": "退出批量管理",
  "queue.selected": "已选 {n} / {total}",
  "queue.selectAll": "全选",
  "queue.selectNone": "全不选",
  "queue.deleteSelected": "删除已选（{n}）",
  "queue.deleting": "删除中…",
  "common.confirm": "确定",
  "common.cancel": "取消",
  "common.save": "保存",
  "common.close": "关闭",
  "common.retry": "重试",
  "common.search": "搜索",
  "common.loading": "加载中…",
  "common.today": "今天",
  "common.yesterday": "昨天",
  "common.notDeveloped": "「{hint}」还没开发",
  "common.comingSoon": "将在后续里程碑交付",
  "common.changeLocation": "更改位置",
  "common.restoreDefault": "恢复默认",
  "appearance.mode.light": "浅色",
  "appearance.mode.dark": "深色",
  "appearance.mode.system": "跟随系统",
  "appearance.mode": "亮暗模式",
  "appearance.modeHint": "深色、浅色或跟随系统",
  "appearance.title": "外观",
  "appearance.theme": "主题",
  "appearance.themeHint": "切换整体布局与控件外观",
  "appearance.theme.default": "默认",
  "appearance.theme.codex": "Codex",
  "appearance.codexPaletteHint": "Codex 主界面使用固定配色与纯色背景。原设置已保留，切回默认主题后恢复。",
  "appearance.defaultThemeOnly": "仅默认主题可用",
  "appearance.fontScale": "字体缩放",
  "appearance.fontScaleHint": "当前 {percent}%（85%–125%）",
  "appearance.fontStyle": "字体风格",
  "appearance.fontStyleHint": "默认内置「雅致新黑」静奢字体，也可切换系统字型或导入自定义 TTF/OTF。",
  "appearance.fontStyle.studio": "雅致新黑",
  "appearance.fontStyle.studioDesc": "内置静奢屏幕体",
  "appearance.fontStyle.system": "系统黑体",
  "appearance.fontStyle.systemDesc": "设备默认无衬线",
  "appearance.fontStyle.light": "轻盈细体",
  "appearance.fontStyle.lightDesc": "通透现代感",
  "appearance.fontStyle.serif": "雅致宋体",
  "appearance.fontStyle.serifDesc": "纸感编辑部",
  "appearance.fontStyle.custom": "自定义字体",
  "appearance.fontStyle.customDesc": "导入 TTF/OTF",
  "appearance.fontSample": "永",
  "appearance.fontImport": "选择字体文件",
  "appearance.fontReplace": "更换字体",
  "appearance.fontLoading": "加载中…",
  "appearance.fontImported": "已导入：{name}",
  "appearance.fontRemove": "移除字体",
  "appearance.fontFormats": "支持本地 TTF / OTF / WOFF2 / WOFF（最大 20MB）",
  "appearance.fontInvalidFormat": "仅支持 TTF、OTF、WOFF2 或 WOFF 格式的字体文件",
  "appearance.fontTooLarge": "字体文件过大，请选择 20MB 以内的字体文件",
  "appearance.fontLoadFailed": "字体加载失败，请确认文件未损坏且为有效字体",
  "appearance.reduceMotion": "减弱动效",
  "appearance.reduceMotionHint": "关闭过渡与动画",
  "appearance.followCover": "跟随封面取色",
  "appearance.followCoverHint": "按封面调整界面主色",
  "appearance.skins": "皮肤",
  "appearance.skinsFollowCover": "跟随封面取色中，皮肤不生效",
  "appearance.skinsHint": "选择主题配色",
  "appearance.skin.obsidian": "墨色",
  "appearance.skin.brass": "香槟",
  "appearance.skin.celadon": "青瓷",
  "appearance.skin.slate": "雾蓝",
  "appearance.skin.aurora": "极光",
  "appearance.skin.blossom": "樱粉",
  "appearance.customColor": "自定义主色",
  "appearance.custom": "自定义",
  "appearance.skinDetails": "皮肤细节",
  "appearance.cardStyle": "卡片边框",
  "appearance.cardStyleHint": "调整内容卡片的轮廓",
  "appearance.cardStyle.flat": "无框",
  "appearance.cardStyle.outlined": "描边",
  "appearance.accentStyle": "强调色风格",
  "appearance.accentStyleHint": "选择按钮、进度和选中态的强调色",
  "appearance.accentStyle.skin": "跟随皮肤",
  "appearance.accentStyle.mono": "黑白",
  "appearance.accentStyle.crimson": "绛红",
  "appearance.accentStyle.brass": "香槟金",
  "appearance.coverRadius": "封面圆角",
  "appearance.coverRadiusHint": "调整歌单、专辑和歌曲封面的边角",
  "appearance.coverRadius.sharp": "锐角",
  "appearance.coverRadius.soft": "柔角",
  "appearance.wallpaperOpacity": "壁纸显示",
  "appearance.wallpaperOpacityHint": "控制背景图片的可见程度",
  "appearance.wallpaperOpacity.light": "通透",
  "appearance.wallpaperOpacity.medium": "均衡",
  "appearance.wallpaperOpacity.strong": "柔和",
  "appearance.customPalette": "自定义色板",
  "appearance.customPaletteHint": "分别调整浅色和深色模式的颜色",
  "appearance.palette.light": "浅色",
  "appearance.palette.dark": "深色",
  "appearance.palette.accent": "强调色",
  "appearance.palette.background": "背景",
  "appearance.palette.surface": "卡片表面",
  "appearance.palette.text": "正文文字",
  "appearance.palette.textMuted": "次级文字",
  "appearance.palette.border": "边框",
  "appearance.bgImage": "背景图片",
  "appearance.bgImageHint": "覆盖内容区、侧边栏与标题栏（最大 5MB）",
  "appearance.bgClear": "清除",
  "appearance.bgPreview": "背景预览",
  "appearance.bgPick": "点击选择图片",
  "appearance.bgFormats": "支持 JPG / PNG / WebP",
  "appearance.bgTooLarge": "图片过大，请选择 5MB 以内的图片",
  "appearance.restoreDefaults": "恢复默认外观",
  "appearance.restoreDefaultsHint": "将主题、皮肤、字体和其他外观选项恢复为默认值",
  "appearance.fontDataClearFailed": "自定义字体数据清理失败，请重试",
} as const;

/** 基础词条（界面框架）的键，定义在下面的 `zhCN` / `enUS` 里 */
export type BaseMessageKey = keyof typeof zhCN;

/**
 * 设置页各分节的词条键（B6 第二轮续，R85）。
 *
 * 为什么分片：设置页 13 个分节、六百多条文案，全塞进本文件会变成一个谁都不愿意
 * 多看一眼的巨型文件，也让「两个人同时翻不同分节」变成改同一个文件的冲突。
 * 分片见 `lib/i18n-fragments/settings-*.ts`，这里只做类型串联与运行时合并。
 */
type FragmentMessageKey =
  | keyof (typeof groupMessages)["zh"]
  | keyof (typeof generalMessages)["zh"]
  | keyof (typeof playbackMessages)["zh"]
  | keyof (typeof playerBarMessages)["zh"]
  | keyof (typeof soundMessages)["zh"]
  | keyof (typeof networkMessages)["zh"]
  | keyof (typeof downloadMessages)["zh"]
  | keyof (typeof dislikeMessages)["zh"]
  | keyof (typeof shortcutMessages)["zh"]
  | keyof (typeof aboutMessages)["zh"]
  | keyof (typeof desktopLyricMessages)["zh"]
  | keyof (typeof scrobbleMessages)["zh"]
  | keyof (typeof aiMessages)["zh"]
  | keyof (typeof sourcePackageMessages)["zh"]
  | keyof (typeof playlistEditMessages)["zh"]
  | keyof (typeof broadcastMessages)["zh"]
  | keyof (typeof sleepMessages)["zh"]
  | keyof (typeof listeningMessages)["zh"]
  | keyof (typeof listeningToolsMessages)["zh"]
  | keyof (typeof recognitionMessages)["zh"]
  | keyof (typeof discoveryMessages)["zh"]
  | keyof (typeof songStyleMessages)["zh"]
  | keyof (typeof serverRecommendMessages)["zh"]
  | keyof (typeof sourceAccountsMessages)["zh"]
  | keyof (typeof commonActionsMessages)["zh"]
;

export type MessageKey = BaseMessageKey | FragmentMessageKey;

/** 全部词条键（测试用来断言两份字典都覆盖到；运行时不必用） */
const enUS: Record<BaseMessageKey, string> = {
  "nav.home": "Home",
  "nav.dailyRecommend": "Daily Mix",
  "nav.dailyNew": "New Releases",
  "nav.playlists": "Playlists",
  "nav.charts": "Charts",
  "nav.myPlaylists": "My favorites",
  "nav.sourceAccounts": "Source Platforms",
  "nav.radio": "Personal FM",
  "nav.podcast": "Podcasts",
  "nav.library": "Local Music",
  "nav.downloads": "Downloads",
  "nav.history": "Recently Played",
  "nav.stats": "Listening Report",
  "nav.assistant": "Music Assistant",
  "player.play": "Play",
  "player.pause": "Pause",
  "player.prev": "Previous",
  "player.next": "Next",
  "player.mute": "Mute",
  "player.unmute": "Unmute",
  "player.volume": "Volume",
  "player.collect": "Add to playlist",
  "player.tools": "Playback tools",
  "player.openPlaying": "Open now playing",
  "player.backFromPlaying": "Back",
  "window.minimize": "Minimize",
  "window.maximize": "Maximize",
  "window.restore": "Restore",
  "window.close": "Close",
  "settings.language": "Language",
  "settings.languageHint":
    "Switches interface wording only; titles, playlist names and other content stay as-is.",
  "locale.zh": "中文",
  "locale.en": "English",
  "sidebar.group.online": "Online · {source}",
  "sidebar.group.onlineUnavailable": "Online · Unavailable",
  "sidebar.group.mine": "Mine",
  "sidebar.group.assistant": "Assistant",
  "sidebar.group.listen": "Listen",
  "sidebar.group.discover": "Discover",
  "sidebar.group.library": "Library",
  "sidebar.search": "Search music",
  "sidebar.account": "My account",
  "sidebar.login": "Sign in",
  "sidebar.expand": "Expand sidebar",
  "sidebar.collapse": "Collapse sidebar",
  "settings.title": "Settings",
  "settings.titleWithSection": "Settings · {section}",
  "settings.search": "Search settings",
  "settings.searchEmpty": "No matching settings",
  "settings.section.general": "General",
  "settings.section.desktopLyric": "Desktop Lyrics",
  "settings.section.playback": "Playback",
  "settings.section.playerBar": "Player Bar",
  "settings.section.sound": "Sound",
  "settings.section.download": "Downloads",
  "settings.section.network": "Network",
  "settings.section.scrobble": "Scrobbling",
  "settings.section.ai": "AI & Models",
  "settings.section.dislike": "Disliked",
  "settings.section.sourcePackage": "Plugin Center",
  "settings.section.shortcut": "Shortcuts",
  "settings.section.about": "About",
  "queue.title": "Queue ({count})",
  "queue.empty": "Queue is empty",
  "queue.search": "Search queue",
  "queue.noMatch": "No matching tracks",
  "queue.nowPlaying": "Now playing",
  "queue.playNext": "Play next",
  "queue.remove": "Remove from queue",
  "queue.clear": "Clear queue",
  "queue.clearAfter": "Clear upcoming",
  "queue.close": "Close queue",
  "queue.locate": "Jump to current track",
  "queue.save": "Save to playlist",
  "queue.deduplicate": "Remove duplicates",
  "queue.batch": "Batch edit",
  "queue.exitBatch": "Exit batch edit",
  "queue.selected": "{n} of {total} selected",
  "queue.selectAll": "Select all",
  "queue.selectNone": "Clear selection",
  "queue.deleteSelected": "Delete selected ({n})",
  "queue.deleting": "Deleting…",
  "common.confirm": "Confirm",
  "common.cancel": "Cancel",
  "common.save": "Save",
  "common.close": "Close",
  "common.retry": "Retry",
  "common.search": "Search",
  "common.loading": "Loading…",
  "common.today": "Today",
  "common.yesterday": "Yesterday",
  "common.notDeveloped": "{hint} isn't built yet",
  "common.comingSoon": "Coming in a later milestone",
  "common.changeLocation": "Change location",
  "common.restoreDefault": "Restore default",
  "appearance.mode.light": "Light",
  "appearance.mode.dark": "Dark",
  "appearance.mode.system": "Follow system",
  "appearance.mode": "Appearance",
  "appearance.modeHint": "Dark, light, or follow the system",
  "appearance.title": "Appearance",
  "appearance.theme": "Theme",
  "appearance.themeHint": "Change the layout and appearance of controls",
  "appearance.theme.default": "Default",
  "appearance.theme.codex": "Codex",
  "appearance.codexPaletteHint": "The Codex interface uses a fixed palette and solid background. Your settings are kept and restored when you switch to Default.",
  "appearance.defaultThemeOnly": "Available in the Default theme",
  "appearance.fontScale": "Font scale",
  "appearance.fontScaleHint": "Currently {percent}% (85%–125%)",
  "appearance.fontStyle": "Font style",
  "appearance.fontStyleHint": "Uses the built-in QtStudioSans by default, or switch to system fonts or import a local TTF/OTF.",
  "appearance.fontStyle.studio": "Studio Sans",
  "appearance.fontStyle.studioDesc": "Built-in refined screen sans",
  "appearance.fontStyle.system": "System Sans",
  "appearance.fontStyle.systemDesc": "Device default sans-serif",
  "appearance.fontStyle.light": "Light Sans",
  "appearance.fontStyle.lightDesc": "Airy modern light weight",
  "appearance.fontStyle.serif": "Editorial Serif",
  "appearance.fontStyle.serifDesc": "Bookish editorial serif",
  "appearance.fontStyle.custom": "Custom Font",
  "appearance.fontStyle.customDesc": "Import TTF / OTF",
  "appearance.fontSample": "Aa",
  "appearance.fontImport": "Choose font file",
  "appearance.fontReplace": "Change font",
  "appearance.fontLoading": "Loading…",
  "appearance.fontImported": "Imported: {name}",
  "appearance.fontRemove": "Remove font",
  "appearance.fontFormats": "Supports local TTF / OTF / WOFF2 / WOFF (max 20 MB)",
  "appearance.fontInvalidFormat": "Only TTF, OTF, WOFF2, or WOFF font files are supported",
  "appearance.fontTooLarge": "Font file is too large; please choose one under 20 MB",
  "appearance.fontLoadFailed": "Failed to load font; check that the file is a valid font",
  "appearance.reduceMotion": "Reduce motion",
  "appearance.reduceMotionHint": "Turn off transitions and animations",
  "appearance.followCover": "Tint from cover art",
  "appearance.followCoverHint": "Pick the interface accent from the playing cover",
  "appearance.skins": "Skins",
  "appearance.skinsFollowCover": "Following cover colors, skins are inactive",
  "appearance.skinsHint": "Choose a theme palette",
  "appearance.skin.obsidian": "Obsidian",
  "appearance.skin.brass": "Brass",
  "appearance.skin.celadon": "Celadon",
  "appearance.skin.slate": "Slate",
  "appearance.skin.aurora": "Aurora",
  "appearance.skin.blossom": "Blossom",
  "appearance.customColor": "Custom accent color",
  "appearance.custom": "Custom",
  "appearance.skinDetails": "Skin details",
  "appearance.cardStyle": "Card borders",
  "appearance.cardStyleHint": "Adjust outlines on content cards",
  "appearance.cardStyle.flat": "Flat",
  "appearance.cardStyle.outlined": "Outlined",
  "appearance.accentStyle": "Accent style",
  "appearance.accentStyleHint": "Choose the color for buttons, progress, and selected states",
  "appearance.accentStyle.skin": "Skin color",
  "appearance.accentStyle.mono": "Monochrome",
  "appearance.accentStyle.crimson": "Crimson",
  "appearance.accentStyle.brass": "Brass",
  "appearance.coverRadius": "Cover corners",
  "appearance.coverRadiusHint": "Adjust playlist, album, and track artwork corners",
  "appearance.coverRadius.sharp": "Sharp",
  "appearance.coverRadius.soft": "Soft",
  "appearance.wallpaperOpacity": "Wallpaper visibility",
  "appearance.wallpaperOpacityHint": "Control how strongly the background image shows through",
  "appearance.wallpaperOpacity.light": "Clear",
  "appearance.wallpaperOpacity.medium": "Balanced",
  "appearance.wallpaperOpacity.strong": "Soft",
  "appearance.customPalette": "Custom palette",
  "appearance.customPaletteHint": "Set colors separately for light and dark mode",
  "appearance.palette.light": "Light",
  "appearance.palette.dark": "Dark",
  "appearance.palette.accent": "Accent",
  "appearance.palette.background": "Background",
  "appearance.palette.surface": "Card surface",
  "appearance.palette.text": "Text",
  "appearance.palette.textMuted": "Secondary text",
  "appearance.palette.border": "Border",
  "appearance.bgImage": "Background image",
  "appearance.bgImageHint": "Covers the content area, sidebar and title bar (max 5 MB)",
  "appearance.bgClear": "Clear",
  "appearance.bgPreview": "Background preview",
  "appearance.bgPick": "Click to choose an image",
  "appearance.bgFormats": "JPG / PNG / WebP supported",
  "appearance.bgTooLarge": "Image is too large; please choose one under 5 MB",
  "appearance.restoreDefaults": "Restore default appearance",
  "appearance.restoreDefaultsHint": "Restore the theme, skin, fonts, and other appearance options to their defaults",
  "appearance.fontDataClearFailed": "Failed to clear custom font data; please retry",
};

const FRAGMENTS = [
  groupMessages,
  generalMessages,
  playbackMessages,
  playerBarMessages,
  soundMessages,
  networkMessages,
  downloadMessages,
  dislikeMessages,
  shortcutMessages,
  aboutMessages,
  desktopLyricMessages,
  scrobbleMessages,
  aiMessages,
  sourcePackageMessages,
  playlistEditMessages,
  broadcastMessages,
  sleepMessages,
  listeningMessages,
  listeningToolsMessages,
  recognitionMessages,
  discoveryMessages,
  songStyleMessages,
  serverRecommendMessages,
  sourceAccountsMessages,
  commonActionsMessages,
] as const;

const zhAll: Record<string, string> = Object.assign({}, zhCN, ...FRAGMENTS.map((f) => f.zh));
const enAll: Record<string, string> = Object.assign({}, enUS, ...FRAGMENTS.map((f) => f.en));

export const MESSAGE_KEYS = Object.keys(zhAll) as MessageKey[];

const DICTIONARIES: Record<Locale, Record<string, string>> = {
  "zh-CN": zhAll,
  "en-US": enAll,
};

type LocaleStore = {
  locale: Locale;
  setLocale: (locale: Locale) => void;
};

export const useLocaleStore = create<LocaleStore>((set) => ({
  locale: DEFAULT_LOCALE,
  setLocale: (locale) => set({ locale }),
}));

export function normalizeLocale(raw: string | null | undefined): Locale {
  return raw === "en-US" || raw === "en" ? "en-US" : DEFAULT_LOCALE;
}

/**
 * 取词条。插值用 `{name}` 占位，例如 `t("player.volume")`。
 * 不传 locale 时用当前 store 里的语言（组件外调用也生效）。
 */
export function t(key: MessageKey, vars?: Record<string, string | number>): string {
  const locale = useLocaleStore.getState().locale;
  const template = DICTIONARIES[locale][key] ?? zhAll[key] ?? key;
  if (!vars) return template;
  return template.replace(/\{(\w+)\}/g, (whole, name: string) =>
    name in vars ? String(vars[name]) : whole,
  );
}

/** 组件里用这个：语言变了会跟着重渲染 */
export function useT(): typeof t {
  // 订阅 locale 只为了让组件在切换语言时重跑；t() 自己从 store 取
  useLocaleStore((s) => s.locale);
  return t;
}

/** 启动时读一次已存的语言（失败按中文，不打扰用户） */
export async function loadLocale(): Promise<Locale> {
  try {
    const raw = await ipc.getSetting(LOCALE_SETTING_KEY);
    const locale = normalizeLocale(raw);
    useLocaleStore.getState().setLocale(locale);
    return locale;
  } catch {
    return DEFAULT_LOCALE;
  }
}

/** 切换并落地：先改内存（界面立即变），再写设置（失败只是下次启动回到旧语言） */
export async function changeLocale(locale: Locale): Promise<void> {
  useLocaleStore.getState().setLocale(locale);
  try {
    await ipc.setSetting(LOCALE_SETTING_KEY, locale);
  } catch {
    // 设置写失败不回滚界面：用户眼前看到的就是他刚选的
  }
}
