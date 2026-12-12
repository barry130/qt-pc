import { clsx, type ClassValue } from "clsx";
import { twMerge } from "tailwind-merge";

export function cn(...inputs: ClassValue[]): string {
  return twMerge(clsx(inputs));
}

/** 收敛到 [0,1]：NaN/Infinity 按 0 处理（占比、归一化打分都靠它） */
export function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return value < 0 ? 0 : value > 1 ? 1 : value;
}

/**
 * 报错文案统一剥掉 http(s) 链接：网络层错误串会带上请求地址
 * （含自家后端域名），面向用户展示时不泄露。
 */
export function stripErrorUrls(text: string): string {
  return text.replace(/https?:\/\/[^\s"'()<>,[\]{}]+/g, "…");
}

/**
 * 从 任意 error / Tauri invoke 拒绝值 中取出人话。
 * Tauri 命令错误经 serde 序列化成 {kind, message} 等对象，直接 String()
 * 会得到 "[object Object]"；这里按 Error → string → .message 逐层兜底。
 */
export function errMsg(err: unknown): string {
  if (err instanceof Error) return stripErrorUrls(err.message);
  if (typeof err === "string") return stripErrorUrls(err);
  if (err && typeof err === "object") {
    const message = (err as { message?: unknown }).message;
    if (typeof message === "string" && message.length > 0) return stripErrorUrls(message);
    const msg = (err as { msg?: unknown }).msg;
    if (typeof msg === "string" && msg.length > 0) return stripErrorUrls(msg);
    try {
      const j = JSON.stringify(err);
      if (j && j !== "{}" && j !== "[]") return stripErrorUrls(j.slice(0, 300));
    } catch {
      // 序列化失败就走 String()
    }
    return stripErrorUrls(String(err));
  }
  return stripErrorUrls(String(err));
}

export function scrollItemIntoDropdown(
  container: HTMLElement | null,
  item: HTMLElement | null,
  mode: "center" | "nearest" = "center",
): void {
  if (!container || !item) return;
  const containerRect = container.getBoundingClientRect();
  const itemRect = item.getBoundingClientRect();
  if (container.clientHeight <= 0 || itemRect.height <= 0) {
    item.scrollIntoView?.({ block: mode });
    return;
  }
  const itemTop = itemRect.top - containerRect.top + container.scrollTop;
  const itemBottom = itemTop + itemRect.height;
  const maxScroll = Math.max(0, container.scrollHeight - container.clientHeight);
  if (mode === "center") {
    const targetTop = itemTop - (container.clientHeight - itemRect.height) / 2;
    container.scrollTop = Math.max(0, Math.min(maxScroll, targetTop));
    return;
  }
  if (itemTop < container.scrollTop) {
    container.scrollTop = Math.max(0, itemTop);
  } else if (itemBottom > container.scrollTop + container.clientHeight) {
    container.scrollTop = Math.min(maxScroll, itemBottom - container.clientHeight);
  }
}

export function scrollSelectedIntoDropdown(container: HTMLElement | null): void {
  if (!container) return;
  const selected = container.querySelector<HTMLElement>(
    "[aria-selected='true'], [aria-checked='true'], [data-selected='true']",
  );
  if (selected) {
    scrollItemIntoDropdown(container, selected, "center");
  }
}

