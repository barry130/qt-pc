import { cn } from "@/lib/utils";
import { Button, CONTROL_SURFACE, CONTROL_TRACK } from "./button";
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
        CONTROL_TRACK,
        "relative h-6 w-11 rounded-full p-0 hover:bg-muted/70",
        props.className,
      )}
    >
      <span
        className={cn(
          CONTROL_SURFACE,
          "absolute top-0.5 flex h-5 w-5 items-center justify-center rounded-full transition-[left] duration-base motion-reduce:transition-none",
          props.checked ? "left-[1.375rem]" : "left-0.5",
        )}
      >
        {props.checked ? <span className="h-1.5 w-1.5 rounded-full bg-current" /> : null}
      </span>
    </Button>
  );
}
