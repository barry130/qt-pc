import { cloneElement, useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Check, ChevronDown } from "lucide-react";
import { useT } from "@/lib/i18n";
import { cn, scrollItemIntoDropdown, scrollSelectedIntoDropdown } from "@/lib/utils";
import { buttonClass } from "./button";

/**
 * 表单控件：`Field` 负责「标签 + 说明 + 错误」三行式结构，`Input` / `Textarea` /
 * `Select` / `Checkbox` 负责控件本身的外观。
 *
 * 为什么收口：全仓 35 处自己拼 `border-input` 的输入框，高度长出 24 / 28 / 32 三种，
 * 圆角有 `rounded` 与 `rounded-lg`，聚焦态有的用 `focus:ring-1`、有的用
 * `focus-visible:ring-2`、还有的靠外层 `focus-within`。搜索框、改歌名、加歌单、
 * 登录表单在同一屏里能同时出现三种。这里统一成：
 * - 高 32px（`sm`）/ 36px（`md`）两档，行内小输入用 `xs`（26px）；
 * - 圆角 `rounded-md`，聚焦统一 `focus-visible:ring-2 ring-ring`；
 * - 错误态由 `Field` 传入 `aria-invalid` 与红描边，不再各自判断。
 */

const CONTROL_BASE = [
  "w-full min-w-0 border border-input bg-card text-foreground outline-none",
  "placeholder:text-muted-foreground",
  "transition-colors duration-fast hover:border-ring/35 focus-visible:border-ring/60 focus-visible:ring-2 focus-visible:ring-ring/20",
  "disabled:cursor-not-allowed disabled:opacity-50",
  "aria-[invalid=true]:border-destructive aria-[invalid=true]:focus-visible:ring-destructive/40",
].join(" ");

const CONTROL_SIZE = {
  xs: "h-[1.625rem] rounded-md px-2 text-xs",
  sm: "h-8 rounded-lg px-2.5 text-xs",
  md: "h-9 rounded-lg px-3 text-sm",
} as const;

export type ControlSize = keyof typeof CONTROL_SIZE;

export type InputProps = Omit<React.InputHTMLAttributes<HTMLInputElement>, "size"> & {
  controlSize?: ControlSize;
};

export function Input(props: InputProps): React.JSX.Element {
  const { controlSize = "sm", className, ...rest } = props;
  return <input className={cn(CONTROL_BASE, CONTROL_SIZE[controlSize], className)} {...rest} />;
}

export function Textarea(
  props: React.TextareaHTMLAttributes<HTMLTextAreaElement> & { className?: string },
): React.JSX.Element {
  const { className, ...rest } = props;
  return (
    <textarea
      className={cn(CONTROL_BASE, "min-h-20 rounded-lg px-3 py-2.5 text-xs leading-relaxed", className)}
      {...rest}
    />
  );
}

type SelectEntry =
  | { kind: "group"; key: string; label: string }
  | { kind: "option"; key: string; value: string; label: string; disabled: boolean; selected: boolean };

interface SelectMenuPosition {
  left: number;
  top?: number;
  bottom?: number;
  minWidth: number;
  maxWidth: number;
}

const DROPDOWN_ESTIMATED_HEIGHT = 216;
const DROPDOWN_VIEWPORT_MARGIN = 8;
const DROPDOWN_OFFSET = 4;

function collectSelectEntries(selectEl: HTMLSelectElement): SelectEntry[] {
  const entries: SelectEntry[] = [];
  let optionIndex = 0;
  const currentValue = selectEl.value;

  const pushOption = (opt: HTMLOptionElement, groupDisabled: boolean): void => {
    const value = opt.value;
    entries.push({
      kind: "option",
      key: `opt-${optionIndex++}-${value}`,
      value,
      label: opt.label || opt.textContent?.trim() || value,
      disabled: groupDisabled || opt.disabled,
      selected: value === currentValue,
    });
  };

  let groupIndex = 0;
  for (const child of Array.from(selectEl.children)) {
    if (child.tagName === "OPTGROUP") {
      const group = child as HTMLOptGroupElement;
      if (group.label) {
        entries.push({
          kind: "group",
          key: `grp-${groupIndex++}-${group.label}`,
          label: group.label,
        });
      }
      for (const optionEl of Array.from(group.children)) {
        if (optionEl.tagName === "OPTION") {
          pushOption(optionEl as HTMLOptionElement, group.disabled);
        }
      }
    } else if (child.tagName === "OPTION") {
      pushOption(child as HTMLOptionElement, false);
    }
  }
  return entries;
}

function computeSelectMenuPosition(anchor: HTMLElement): SelectMenuPosition {
  const rect = anchor.getBoundingClientRect();
  const viewportW = window.innerWidth || 1280;
  const viewportH = window.innerHeight || 800;
  const viewportLimit = Math.max(160, viewportW - DROPDOWN_VIEWPORT_MARGIN * 2);
  const minWidth = Math.min(viewportLimit, Math.max(rect.width, 96));
  const maxWidth = Math.min(viewportLimit, Math.max(minWidth, 280));
  const left = Math.max(
    DROPDOWN_VIEWPORT_MARGIN,
    Math.min(rect.left, viewportW - minWidth - DROPDOWN_VIEWPORT_MARGIN),
  );
  const spaceBelow = viewportH - rect.bottom - DROPDOWN_VIEWPORT_MARGIN;
  const spaceAbove = rect.top - DROPDOWN_VIEWPORT_MARGIN;
  const openUpward = spaceBelow < DROPDOWN_ESTIMATED_HEIGHT && spaceAbove > spaceBelow;

  if (openUpward) {
    return {
      left,
      bottom: Math.max(DROPDOWN_VIEWPORT_MARGIN, viewportH - rect.top + DROPDOWN_OFFSET),
      minWidth,
      maxWidth,
    };
  }
  return {
    left,
    top: Math.max(DROPDOWN_VIEWPORT_MARGIN, rect.bottom + DROPDOWN_OFFSET),
    minWidth,
    maxWidth,
  };
}

function commitSelectValue(selectEl: HTMLSelectElement, nextValue: string): void {
  if (selectEl.value === nextValue) return;
  const valueSetter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set;
  if (valueSetter) {
    valueSetter.call(selectEl, nextValue);
  } else {
    selectEl.value = nextValue;
  }
  selectEl.dispatchEvent(new Event("change", { bubbles: true }));
}

export function Select(
  props: React.SelectHTMLAttributes<HTMLSelectElement> & { controlSize?: ControlSize; wrapperClassName?: string },
): React.JSX.Element {
  const { controlSize = "sm", className, wrapperClassName, onMouseDown, onKeyDown, ...rest } = props;
  const tr = useT();
  const isNativeList = Boolean(props.multiple || (props.size ?? 0) > 1);
  const wrapperRef = useRef<HTMLSpanElement | null>(null);
  const selectRef = useRef<HTMLSelectElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const [open, setOpen] = useState(false);
  const [entries, setEntries] = useState<SelectEntry[]>([]);
  const [activeIndex, setActiveIndex] = useState(-1);
  const [menuPos, setMenuPos] = useState<SelectMenuPosition | null>(null);

  const openMenu = useCallback(() => {
    const selectEl = selectRef.current;
    if (!selectEl || selectEl.disabled) return;
    const list = collectSelectEntries(selectEl);
    if (list.length === 0) return;
    const selectedIdx = list.findIndex((item) => item.kind === "option" && item.selected && !item.disabled);
    const fallbackIdx = list.findIndex((item) => item.kind === "option" && !item.disabled);
    setEntries(list);
    setActiveIndex(selectedIdx >= 0 ? selectedIdx : fallbackIdx);
    setMenuPos(computeSelectMenuPosition(selectEl));
    setOpen(true);
  }, []);

  const closeMenu = useCallback(() => {
    setOpen(false);
  }, []);

  const pickOption = useCallback((nextValue: string) => {
    const selectEl = selectRef.current;
    setOpen(false);
    if (!selectEl || selectEl.disabled) return;
    commitSelectValue(selectEl, nextValue);
    selectEl.focus({ preventScroll: true });
  }, []);

  useEffect(() => {
    if (props.disabled && open) {
      setOpen(false);
    }
  }, [props.disabled, open]);

  useLayoutEffect(() => {
    if (!open || !menuRef.current) return;
    const menuEl = menuRef.current;
    const viewportW = window.innerWidth || 1280;
    const menuRect = menuEl.getBoundingClientRect();
    if (menuRect.width > 0 && menuRect.right > viewportW - DROPDOWN_VIEWPORT_MARGIN) {
      const clampedLeft = Math.max(
        DROPDOWN_VIEWPORT_MARGIN,
        viewportW - menuRect.width - DROPDOWN_VIEWPORT_MARGIN,
      );
      menuEl.style.left = `${clampedLeft}px`;
    }
    scrollSelectedIntoDropdown(menuEl);
  }, [open]);

  useEffect(() => {
    if (!open) return;

    const onOutsidePointer = (event: MouseEvent): void => {
      const target = event.target as Node | null;
      if (!target) return;
      if (wrapperRef.current?.contains(target)) return;
      if (menuRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onViewportChange = (event: Event): void => {
      if (event.type === "scroll") {
        const target = event.target as Node | null;
        if (target && menuRef.current?.contains(target)) return;
      }
      setOpen(false);
    };
    const onWindowKey = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        setOpen(false);
        selectRef.current?.focus({ preventScroll: true });
      }
    };

    window.addEventListener("mousedown", onOutsidePointer, true);
    window.addEventListener("resize", onViewportChange);
    window.addEventListener("scroll", onViewportChange, true);
    window.addEventListener("keydown", onWindowKey);
    return () => {
      window.removeEventListener("mousedown", onOutsidePointer, true);
      window.removeEventListener("resize", onViewportChange);
      window.removeEventListener("scroll", onViewportChange, true);
      window.removeEventListener("keydown", onWindowKey);
    };
  }, [open]);

  const moveActive = (delta: 1 | -1 | "first" | "last"): void => {
    if (entries.length === 0) return;
    const enabledIndices: number[] = [];
    entries.forEach((item, index) => {
      if (item.kind === "option" && !item.disabled) enabledIndices.push(index);
    });
    if (enabledIndices.length === 0) return;
    let nextIndex: number;
    if (delta === "first") {
      nextIndex = enabledIndices[0];
    } else if (delta === "last") {
      nextIndex = enabledIndices[enabledIndices.length - 1];
    } else {
      const pos = enabledIndices.indexOf(activeIndex);
      const base = pos >= 0 ? pos : delta === 1 ? -1 : 0;
      nextIndex = enabledIndices[(base + delta + enabledIndices.length) % enabledIndices.length];
    }
    setActiveIndex(nextIndex);
    const targetBtn = menuRef.current?.querySelector<HTMLElement>(`[data-entry-index='${nextIndex}']`);
    scrollItemIntoDropdown(menuRef.current, targetBtn ?? null, "nearest");
  };

  if (isNativeList) {
    return (
      <select
        className={cn(CONTROL_BASE, "rounded-lg px-3 py-2 text-sm", wrapperClassName, className)}
        onMouseDown={onMouseDown}
        onKeyDown={onKeyDown}
        {...rest}
      />
    );
  }

  const handleMouseDown = (event: React.MouseEvent<HTMLSelectElement>): void => {
    onMouseDown?.(event);
    if (event.defaultPrevented || event.button !== 0 || props.disabled) return;
    event.preventDefault();
    selectRef.current?.focus({ preventScroll: true });
    if (open) closeMenu();
    else openMenu();
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLSelectElement>): void => {
    onKeyDown?.(event);
    if (event.defaultPrevented || props.disabled) return;
    if (!open) {
      if (event.key === "Enter" || event.key === " " || event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        openMenu();
      }
      return;
    }
    if (event.key === "ArrowDown") {
      event.preventDefault();
      moveActive(1);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      moveActive(-1);
    } else if (event.key === "Home") {
      event.preventDefault();
      moveActive("first");
    } else if (event.key === "End") {
      event.preventDefault();
      moveActive("last");
    } else if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      const chosen = entries[activeIndex];
      if (chosen && chosen.kind === "option" && !chosen.disabled) {
        pickOption(chosen.value);
      }
    } else if (event.key === "Escape") {
      event.preventDefault();
      closeMenu();
    } else if (event.key === "Tab") {
      closeMenu();
    }
  };

  return (
    <span ref={wrapperRef} className={cn("relative inline-flex w-full min-w-0 align-middle", wrapperClassName)}>
      <select
        ref={selectRef}
        aria-expanded={open}
        className={cn(CONTROL_BASE, CONTROL_SIZE[controlSize], "cursor-pointer appearance-none truncate pr-9", className)}
        onMouseDown={handleMouseDown}
        onKeyDown={handleKeyDown}
        {...rest}
      />
      <ChevronDown
        aria-hidden="true"
        className={cn(
          "pointer-events-none absolute right-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground transition-transform duration-fast",
          open && "rotate-180",
          props.disabled && "opacity-50",
        )}
      />
      {open && menuPos && typeof document !== "undefined"
        ? createPortal(
            <div
              ref={menuRef}
              role="listbox"
              aria-label={props["aria-label"] ?? tr("ui.select.optionsList")}
              data-qt-select-menu=""
              style={{
                left: menuPos.left,
                ...(menuPos.top !== undefined ? { top: menuPos.top } : {}),
                ...(menuPos.bottom !== undefined ? { bottom: menuPos.bottom } : {}),
                minWidth: menuPos.minWidth,
                maxWidth: menuPos.maxWidth,
              }}
              onMouseDown={(event) => event.preventDefault()}
              className="qt-dropdown-scroll fixed z-[70] flex flex-col gap-0.5 rounded-xl border border-border bg-popover/95 p-1 text-popover-foreground shadow-raised backdrop-blur-xl codex:bg-popover codex:backdrop-blur-none"
            >
              {entries.map((entry, index) => {
                if (entry.kind === "group") {
                  return (
                    <div
                      key={entry.key}
                      role="presentation"
                      className="px-2.5 pb-1 pt-2 text-2xs font-medium text-muted-foreground first:pt-1"
                    >
                      {entry.label}
                    </div>
                  );
                }
                const highlighted = index === activeIndex;
                return (
                  <button
                    key={entry.key}
                    type="button"
                    role="option"
                    aria-selected={entry.selected}
                    data-selected={entry.selected ? "true" : undefined}
                    data-entry-index={index}
                    disabled={entry.disabled}
                    onMouseEnter={() => {
                      if (!entry.disabled) setActiveIndex(index);
                    }}
                    onClick={() => pickOption(entry.value)}
                    className={buttonClass({
                      variant: "choice",
                      selected: entry.selected,
                      className: cn(
                        "flex w-full justify-between gap-2 whitespace-nowrap px-2.5",
                        highlighted && !entry.selected && "bg-secondary/80 text-foreground",
                      ),
                    })}
                  >
                    <span className="min-w-0 flex-1 truncate text-left">{entry.label}</span>
                    {entry.selected ? <Check className="h-3.5 w-3.5 shrink-0" aria-hidden /> : null}
                  </button>
                );
              })}
            </div>,
            document.body,
          )
        : null}
    </span>
  );
}

/**
 * 复选框：`accent-primary` 是让原生方块跟着主题走的最小代价（不引第三方）。
 * 文本作为 label 一起点，命中区比只包 `<input>` 大一倍。
 */
export function Checkbox(
  props: Omit<React.InputHTMLAttributes<HTMLInputElement>, "type"> & {
    /** 复选框右侧的文字（可选，纯图标行不需要） */
    label?: React.ReactNode;
    className?: string;
    labelClassName?: string;
  },
): React.JSX.Element {
  const { label, className, labelClassName, ...rest } = props;
  const input = (
    <input
      type="checkbox"
      className={cn("h-3.5 w-3.5 shrink-0 accent-primary disabled:opacity-50", className)}
      {...rest}
    />
  );
  if (label === undefined) return input;
  return (
    <label className={cn("inline-flex cursor-pointer items-center gap-1.5 text-xs text-foreground", labelClassName)}>
      {input}
      {label}
    </label>
  );
}

export function RadioChoice(props: Omit<React.InputHTMLAttributes<HTMLInputElement>, "type" | "size"> & {
  label: React.ReactNode;
  className?: string;
}): React.JSX.Element {
  const { label, className, disabled, checked, ...rest } = props;
  return (
    <label className={cn("relative inline-flex min-w-0", disabled ? "cursor-not-allowed opacity-50" : "cursor-pointer", className)}>
      <input type="radio" className="peer sr-only" disabled={disabled} checked={checked} {...rest} />
      <span className={buttonClass({
        variant: "choice",
        selected: checked === true,
        className: "h-auto min-h-8 w-full justify-start whitespace-normal py-1.5 peer-focus-visible:ring-2 peer-focus-visible:ring-ring/40 peer-focus-visible:ring-offset-2 peer-focus-visible:ring-offset-background",
      })}>{label}</span>
    </label>
  );
}

/**
 * 字段容器：标签 / 说明 / 错误三行 + 控件。
 *
 * 标签用 `<label htmlFor>`；`hint` 是常在的说明（灰字），`error` 是出错才出现的红字，
 * 两者都挂在控件的 `aria-describedby` 上。控件本身用 `children` 传入（可以是
 * `Input`，也可以是自定义组合控件）。
 */
export function Field(props: {
  label?: React.ReactNode;
  hint?: React.ReactNode;
  error?: React.ReactNode;
  /** 覆盖自动生成的 id（已有 id 的控件传进来，标签才能正确关联） */
  htmlFor?: string;
  required?: boolean;
  className?: string;
  children: React.ReactElement;
}): React.JSX.Element {
  const autoId = useId();
  const controlId = props.htmlFor ?? autoId;
  const hintId = `${controlId}-hint`;
  const errorId = `${controlId}-error`;

  const describedBy = [
    props.hint !== undefined ? hintId : null,
    props.error !== undefined && props.error !== "" ? errorId : null,
  ]
    .filter((v): v is string => v !== null)
    .join(" ");

  const child = props.children as React.ReactElement<{
    id?: string;
    "aria-describedby"?: string;
    "aria-invalid"?: boolean;
  }>;
  const control: { id: string; "aria-describedby"?: string; "aria-invalid"?: true } = {
    id: child.props.id ?? controlId,
    ...(describedBy.length > 0 ? { "aria-describedby": describedBy } : {}),
    ...(props.error !== undefined && props.error !== ""
      ? { "aria-invalid": true as const }
      : {}),
  };

  return (
    <div className={cn("flex flex-col gap-1", props.className)}>
      {props.label !== undefined && (
        <label htmlFor={control.id} className="text-xs font-medium text-foreground">
          {props.label}
          {props.required === true && <span className="ml-0.5 text-destructive">*</span>}
        </label>
      )}
      {cloneElement(child, control)}
      {props.hint !== undefined && (
        <p id={hintId} className="text-2xs text-muted-foreground">
          {props.hint}
        </p>
      )}
      {props.error !== undefined && props.error !== "" && (
        <p id={errorId} role="alert" className="text-2xs text-destructive">
          {props.error}
        </p>
      )}
    </div>
  );
}
