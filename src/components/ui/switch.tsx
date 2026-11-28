import { cn } from "@/lib/utils";
import { Button } from "./button";
export function Switch(props: {
  checked: boolean;
  onToggle: () => void;
  /** 置灰停用（如名额满了的「开启」动作）；停用时点按无效 */
  disabled?: boolean;
  /** 读屏名称（没有可见文字时必填） */
  label?: string;
  className?: string;
}): React.JSX.Element {
  return (
    <Button
      variant="ghost"
      size="xs"
      role="switch"
      aria-checked={props.checked}
      aria-label={props.label}
      title={props.label}
      aria-disabled={props.disabled}
      disabled={props.disabled}
      onClick={() => {
        if (props.disabled !== true) props.onToggle();
      }}
      className={cn(
        "relative h-6 w-11 rounded-full p-0 inset-ring inset-ring-foreground/15",
        props.checked
          ? "bg-primary hover:bg-primary"
          : "bg-[color-mix(in_oklab,var(--muted-foreground)_45%,var(--card))] hover:bg-[color-mix(in_oklab,var(--muted-foreground)_45%,var(--card))]",
        props.className,
      )}
    >
      <span
        className={cn(
          "absolute top-0.5 h-5 w-5 rounded-full shadow-surface ring-1 ring-inset ring-black/10 transition-[left] duration-base motion-reduce:transition-none",
          props.checked ? "left-[1.375rem] bg-primary-foreground" : "left-0.5 bg-white",
        )}
      />
    </Button>
  );
}
