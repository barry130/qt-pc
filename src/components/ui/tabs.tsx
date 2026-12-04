import { cn } from "@/lib/utils";
import { Button, CONTROL_TRACK } from "./button";

/**
 * 标签页的标签条（`role="tablist"` + `role="tab"`）。
 *
 * 与 `Segmented` 的分工：标签页切换的是**不同内容**（曲库维护的三种工具、AI 设置的两个分区），
 * 分段器切换的是同一内容的视图。两者外观完全相同（同一条中性底槽 + 选中表面），只是读屏语义不同。
 *
 * - 方向键 / Home / End 在可用标签之间移动并直接切换（自动激活），焦点跟着走；
 * - 只有当前标签进入 Tab 序列（roving tabindex），离开标签条后 Tab 直接进面板；
 * - 面板由调用方渲染，`tabId` / `panelId` 也由调用方给，保证 `aria-controls` /
 *   `aria-labelledby` 两边对得上；所有标签共用一个面板时让 `panelId` 返回同一个 id。
 */
export function Tabs<T extends string>(props: {
  value: T;
  tabs: readonly { value: T; label: React.ReactNode; disabled?: boolean }[];
  onChange: (value: T) => void;
  /** 标签条的读屏名称 */
  label: string;
  tabId: (value: T) => string;
  panelId: (value: T) => string;
  /** 整组禁用（如后台任务进行中） */
  disabled?: boolean;
  className?: string;
}): React.JSX.Element {
  return (
    <div
      role="tablist"
      aria-label={props.label}
      onKeyDown={(event) => {
        if (event.key !== "ArrowLeft" && event.key !== "ArrowRight" && event.key !== "Home" && event.key !== "End") return;
        event.preventDefault();
        const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('button[role="tab"]:not(:disabled)'));
        if (buttons.length === 0) return;
        const current = buttons.findIndex((button) => button.getAttribute("aria-selected") === "true");
        const from = Math.max(0, current);
        const target =
          event.key === "Home"
            ? 0
            : event.key === "End"
              ? buttons.length - 1
              : (from + (event.key === "ArrowRight" ? 1 : -1) + buttons.length) % buttons.length;
        buttons[target]?.focus();
        if (target !== current) buttons[target]?.click();
      }}
      className={cn("inline-flex max-w-full items-stretch overflow-x-auto", CONTROL_TRACK, props.className)}
    >
      {props.tabs.map((tab) => {
        const selected = tab.value === props.value;
        return (
          <Button
            key={tab.value}
            id={props.tabId(tab.value)}
            variant="choice"
            selected={selected}
            role="tab"
            aria-selected={selected}
            aria-controls={props.panelId(tab.value)}
            tabIndex={selected ? 0 : -1}
            disabled={props.disabled === true || tab.disabled === true}
            onClick={() => props.onChange(tab.value)}
            className="h-auto min-h-7 whitespace-nowrap py-1 text-center focus-visible:ring-inset focus-visible:ring-offset-0"
          >
            {tab.label}
          </Button>
        );
      })}
    </div>
  );
}
