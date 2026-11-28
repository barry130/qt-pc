import { cn } from "@/lib/utils";
import { Button, CONTROL_TRACK } from "./button";

/**
 * 分段选择器（互斥的少量选项：背景模式、对齐方式、行数、排序）。
 *
 * 与 `Select` 的分工：选项 ≤ 4 个且用户会频繁切换 → 分段器（一次点击、能看到全集）；
 * 更多选项或需要搜索 → `Select`。与「标签页」的分工：分段器切换的是**同一内容的视图**，
 * 标签页切换的是**不同内容**。
 *
 * 语义上用 `role="radiogroup"` + `role="radio"`（不是 tablist）：读屏会念「第 2 项，
 * 共 3 项，已选中」，而 tab 会念成「标签页」，但这里并不存在与之配套的 tabpanel 关系。
 */
export function Segmented<T extends string | number>(props: {
  value: T;
  options: { value: T; label: React.ReactNode; title?: string; disabled?: boolean }[];
  onChange: (value: T) => void;
  /** 无障碍名称（这一组选项在选什么） */
  label?: string;
  /** 撑满容器宽度（选项等分） */
  block?: boolean;
  disabled?: boolean;
  className?: string;
}): React.JSX.Element {
  return (
    <div
      role="radiogroup"
      aria-label={props.label}
      aria-disabled={props.disabled}
      className={cn(
        "inline-flex max-w-full items-stretch overflow-x-auto",
        CONTROL_TRACK,
        props.block === true && "flex w-full",
        props.className,
      )}
    >
      {props.options.map((option) => {
        const active = props.value === option.value;
        return (
          <Button
            key={String(option.value)}
            variant="choice"
            selected={active}
            role="radio"
            aria-checked={active}
            disabled={props.disabled || option.disabled}
            title={option.title}
            onClick={() => props.onChange(option.value)}
            onKeyDown={(event) => {
              const direction = event.key === "ArrowRight" || event.key === "ArrowDown" ? 1 : event.key === "ArrowLeft" || event.key === "ArrowUp" ? -1 : 0;
              if (direction === 0 && event.key !== "Home" && event.key !== "End") return;
              event.preventDefault();
              const buttons = Array.from(event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('button[role="radio"]:not(:disabled)') ?? []);
              const index = buttons.indexOf(event.currentTarget);
              const target = event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1 : (index + direction + buttons.length) % buttons.length;
              buttons[target]?.focus();
              buttons[target]?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
              buttons[target]?.click();
            }}
            className={cn(
              "h-auto min-h-7 whitespace-nowrap py-1 text-center focus-visible:ring-inset focus-visible:ring-offset-0",
              props.block === true && "min-w-max flex-1",
            )}
          >
            {option.label}
          </Button>
        );
      })}
    </div>
  );
}
