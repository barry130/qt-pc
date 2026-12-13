import { Children } from "react";
import { cn } from "@/lib/utils";

export function SectionHeader(props: {
  eyebrow?: React.ReactNode;
  title: React.ReactNode;
  description?: React.ReactNode;
  /** 右侧操作区（与标题同一行，垂直居中） */
  actions?: React.ReactNode;
  size?: "page" | "section";
  /** 标题的语义级别，默认 h2（页面级标题通常由 PageContainer 的 h1 承担） */
  as?: "h1" | "h2" | "h3";
  className?: string;
}): React.JSX.Element {
  const Heading = props.as ?? "h2";
  const size = props.size ?? "section";
  return (
    <div className={cn("flex flex-wrap items-center justify-between gap-x-4 gap-y-2", props.className)}>
      <div className={cn("min-w-0", size === "page" && "flex-1 basis-64")}>
        {props.eyebrow !== undefined && (
          <p className="mb-1 text-2xs font-medium tracking-wide text-muted-foreground">
            {props.eyebrow}
          </p>
        )}
        <Heading
          className={cn(
            size === "page"
              ? "break-words text-xl font-semibold leading-tight tracking-tight"
              : "truncate text-base font-semibold leading-snug text-foreground",
          )}
        >
          {props.title}
        </Heading>
        {props.description !== undefined && (
          <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">{props.description}</p>
        )}
      </div>
      {props.actions != null && <div className="flex max-w-full shrink-0 flex-wrap items-center gap-2">{props.actions}</div>}
    </div>
  );
}

export function PageHeader(props: {
  title: React.ReactNode;
  description?: React.ReactNode;
  actions?: React.ReactNode;
  children?: React.ReactNode;
  className?: string;
}): React.JSX.Element {
  return (
    <header className={cn("shrink-0 px-6 pb-2.5 pt-3.5", props.className)}>
      <SectionHeader
        as="h1"
        size="page"
        title={props.title}
        description={props.description}
        actions={props.actions}
      />
      {Children.toArray(props.children).length > 0 && <div className="mt-2.5">{props.children}</div>}
    </header>
  );
}

export function Card(props: {
  children?: React.ReactNode;
  /** 内边距档位，默认 md（16px）；列表类内容用 none 自己控制 */
  padding?: "none" | "sm" | "md";
  className?: string;
  as?: "div" | "section" | "li";
}): React.JSX.Element {
  const As = props.as ?? "div";
  return (
    <As
      data-surface-card
      className={cn(
        // 统一通透玻璃卡片语言（Codex 保持原实底卡片不变）
        "rounded-xl border border-border/55 bg-foreground/[0.02] dark:bg-foreground/[0.035] codex:border-border codex:bg-card",
        props.padding === "none"
          ? ""
          : props.padding === "sm"
            ? "p-3"
            : "p-4",
        props.className,
      )}
    >
      {props.children}
    </As>
  );
}
