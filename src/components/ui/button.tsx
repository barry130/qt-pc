import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "@/lib/utils";
import { Spinner, type SpinnerSize } from "./spinner";

export const CONTROL_TRACK = "rounded-xl bg-muted/75 p-1 ring-1 ring-inset ring-border/45";
export const CONTROL_SURFACE = "bg-card font-medium text-primary shadow-surface codex:text-foreground";
export const CONTROL_FOCUS = "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:ring-offset-2 focus-visible:ring-offset-background";

export const buttonVariants = cva(
  [
    "inline-flex shrink-0 select-none items-center justify-center gap-1.5 whitespace-nowrap font-medium",
    "transition-colors duration-fast motion-reduce:transition-none",
    CONTROL_FOCUS,
    "disabled:pointer-events-none disabled:opacity-50",
  ].join(" "),
  {
    variants: {
      variant: {
        primary: `${CONTROL_SURFACE} ring-1 ring-inset ring-border/60 hover:bg-accent`,
        secondary: "bg-muted/70 text-foreground hover:bg-card",
        outline:
          "border border-border bg-transparent text-foreground hover:bg-accent hover:text-accent-foreground",
        ghost: "text-muted-foreground hover:bg-accent hover:text-accent-foreground",
        danger: "bg-destructive/10 text-destructive hover:bg-destructive/20",
        link: "h-auto p-0 text-primary underline-offset-2 hover:underline",
        choice: "whitespace-normal text-left",
      },
      selected: { true: "", false: "" },
      size: {
        xs: "h-[1.625rem] rounded-md px-2 text-2xs",
        sm: "h-8 rounded-lg px-3 text-xs",
        md: "h-9 rounded-lg px-4 text-sm",
        lg: "h-10 rounded-lg px-5 text-sm",
      },
      shape: {
        rect: "",
        /** 胶囊形（更新提示、公告条这类浮层里的按钮） */
        pill: "rounded-full",
        /** 撑满容器（表单底部、「登录」这类单按钮布局） */
        block: "w-full",
      },
    },
    compoundVariants: [
      // 选中项用正文色：分段 / 单选里主色字会和页面里真正的主操作抢注意力
      { variant: "choice", selected: true, class: `${CONTROL_SURFACE} text-foreground ring-1 ring-inset ring-border/55` },
      { variant: "choice", selected: false, class: "bg-transparent text-muted-foreground hover:bg-card/50 hover:text-foreground" },
    ],
    defaultVariants: { variant: "secondary", size: "sm", shape: "rect", selected: false },
  },
);

/** 需要给原生元素（如 `<a>`、路由 `<Link>`）套按钮样式时用它 */
export function buttonClass(
  options?: VariantProps<typeof buttonVariants> & { className?: string },
): string {
  const { className, ...variants } = options ?? {};
  return cn(buttonVariants(variants), className);
}

const LOADING_SPINNER: Record<string, SpinnerSize> = {
  xs: "xs",
  sm: "sm",
  md: "md",
  lg: "md",
};

export type ButtonProps = Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, "children"> &
  VariantProps<typeof buttonVariants> & {
    /** 加载中：自动禁用并替换左侧图标 */
    loading?: boolean;
    /** 左侧图标（lucide 组件，尺寸由按钮托管） */
    icon?: React.ReactNode;
    /** 右侧图标（如「更多」的 ChevronRight） */
    iconRight?: React.ReactNode;
    children?: React.ReactNode;
  };

export function Button(props: ButtonProps): React.JSX.Element {
  const {
    variant,
    selected,
    size = "sm",
    shape,
    loading = false,
    icon,
    iconRight,
    className,
    disabled,
    type = "button",
    children,
    ...rest
  } = props;

  return (
    <button
      type={type}
      disabled={disabled === true || loading}
      aria-pressed={variant === "choice" && (rest.role == null || rest.role === "button") ? selected === true : undefined}
      data-selected={variant === "choice" ? selected === true : undefined}
      className={cn(buttonVariants({ variant, size, shape, selected }), className)}
      {...rest}
    >
      {loading ? <Spinner size={LOADING_SPINNER[size ?? "sm"]} label="处理中" /> : icon}
      {children}
      {iconRight}
    </button>
  );
}
