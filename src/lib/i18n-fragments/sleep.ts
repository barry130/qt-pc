import { defineFragment } from "@/lib/i18n-fragment";

export const messages = defineFragment({
  zh: {
    "sleep.title": "睡眠定时",
    "sleep.active": "睡眠定时已开启",
    "sleep.off": "尚未开启，到点后暂停播放",
    "sleep.remaining": "剩余 {time}，到点后暂停",
    "sleep.minutes": "{n} 分钟",
    "sleep.custom": "自定义分钟",
    "sleep.range": "输入 1–720 的整数分钟",
    "sleep.start": "开始计时",
    "sleep.afterTrack": "播完当前歌曲后停止",
    "sleep.extend": "再加 10 分钟",
    "sleep.cancel": "关闭定时",
    "sleep.failed": "定时设置失败：{error}",
  },
  en: {
    "sleep.title": "Sleep timer",
    "sleep.active": "Sleep timer is active",
    "sleep.off": "Off · Playback pauses when time is up",
    "sleep.remaining": "{time} until playback pauses",
    "sleep.minutes": "{n} min",
    "sleep.custom": "Custom minutes",
    "sleep.range": "Enter a whole number from 1 to 720",
    "sleep.start": "Start timer",
    "sleep.afterTrack": "Stop after the current track",
    "sleep.extend": "Add 10 minutes",
    "sleep.cancel": "Cancel timer",
    "sleep.failed": "Could not set timer: {error}",
  },
});
