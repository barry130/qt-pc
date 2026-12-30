import { useId, type ReactNode } from "react";
import type { LucideIcon } from "lucide-react";
import { cn } from "@/lib/utils";

interface SettingsGroupProps {
  title?: string;
  icon?: LucideIcon;
  action?: ReactNode;
  children: ReactNode;
  className?: string;
}

/** 同一组设置共享标题、分隔线及实际可用宽度，窄侧栏下也能单独换行。 */
export function SettingsGroup({ title, icon: Icon, action, children, className }: SettingsGroupProps) {
  const heading = useId();
  return (
    <section
      data-settings-surface
      aria-labelledby={title ? heading : undefined}
      className={cn(
        "@container/settings min-w-0 rounded-2xl border border-border/65 bg-card px-4 sm:px-5",
        "[&_[data-setting-row]]:py-3.5 [&_[data-setting-copy]]:flex-col [&_[data-setting-copy]]:items-start [&_[data-setting-copy]]:gap-y-1",
        className,
      )}
    >
      {title && (
        <header className="flex flex-wrap items-center justify-between gap-2 border-b border-border/60 py-3.5">
          <h2 id={heading} className="flex min-w-0 items-center gap-2 text-sm font-semibold">
            {Icon && <Icon aria-hidden="true" size={16} className="shrink-0 text-primary" />}
            {title}
          </h2>
          {action}
        </header>
      )}
      <div className="divide-y divide-border/60">{children}</div>
    </section>
  );
}
