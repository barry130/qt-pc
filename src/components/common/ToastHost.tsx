import { useEffect, useRef, useState } from "react";
import { Check, CircleAlert, Info } from "lucide-react";
import { cn, errMsg } from "@/lib/utils";
import { toastError, useToastStore, type ToastItem } from "@/stores/toast";

/**
 * 停留与退场时长。成功/普通 3 秒（用户 m09470 的口径），出错给 6 秒 ——
 * 失败原因往往更长也更值得读完，3 秒就飘走等于没报。退场 = 位移 + 淡出
 * 的 transition（.qt-toast 只管进场，见 index.css 侧的注释）。
 */
const STAY_MS: Record<ToastItem["kind"], number> = {
  success: 3000,
  info: 3000,
  error: 6000,
};

/**
 * 带撤销按钮的提示停留更久：3 秒里「看到文案 → 意识到点错了 → 把鼠标移过去」
 * 根本不够，撤销窗口等于没有。给 6 秒，与错误提示同档。
 */
const UNDO_STAY_MS = 6000;
const EXIT_MS = 200;

/** 三种 kind 的图标 + 图标底色 + 进度条颜色（正文都用前景色，红字整段太吵） */
const KIND_STYLE: Record<
  ToastItem["kind"],
  { icon: typeof Info; chip: string; bar: string }
> = {
  success: {
    icon: Check,
    chip: "bg-success/15 text-success",
    bar: "bg-success/70",
  },
  info: { icon: Info, chip: "bg-primary/10 text-primary", bar: "bg-primary/70" },
  error: {
    icon: CircleAlert,
    chip: "bg-destructive/15 text-destructive",
    bar: "bg-destructive/70",
  },
};

function Toast({ item }: { item: ToastItem }): React.JSX.Element {
  const dismiss = useToastStore((s) => s.dismiss);
  const [leaving, setLeaving] = useState(false);
  /** 撤销按钮点过了：一次操作只能撤一次，置灰防连点 */
  const [acted, setActed] = useState(false);
  /**
   * 防连点的真判据用 ref：`acted` 是渲染期快照，同一 tick 里连点两下读到的
   * 都还是 false（React 批处理），只有 ref 能同步拦住第二次。
   */
  const actedRef = useRef(false);
  const stay = item.action ? UNDO_STAY_MS : STAY_MS[item.kind];
  const kind = KIND_STYLE[item.kind];
  const Icon = kind.icon;

  useEffect(() => {
    const exit = window.setTimeout(() => setLeaving(true), stay);
    const gone = window.setTimeout(() => dismiss(item.id), stay + EXIT_MS);
    return () => {
      window.clearTimeout(exit);
      window.clearTimeout(gone);
    };
  }, [dismiss, item.id, stay]);

  /**
   * 撤销：先跑反向操作再收掉这条提示。反向操作失败不能静默 ——
   * 用户以为撤回了，实际库里还少着，所以换成红字错误提示（内容由调用方给）。
   */
  const onAction = async (): Promise<void> => {
    if (actedRef.current || !item.action) return;
    actedRef.current = true;
    setActed(true);
    try {
      await item.action.run();
      dismiss(item.id);
    } catch (err) {
      toastError(`撤销失败：${errMsg(err)}`);
      dismiss(item.id);
    }
  };

  return (
    <div
      role={item.kind === "error" ? "alert" : "status"}
      className={cn(
        // 成对使用浮层颜色：播放页背景会覆盖 popover，但不会覆盖应用的 card。
        // 进场动画（右侧滑入）在 .qt-toast 上；退场走下面这组 transition
        "qt-toast relative flex w-72 max-w-[22rem] items-start gap-2.5 overflow-hidden rounded-xl border bg-popover/95 px-3.5 py-2.5 text-popover-foreground shadow-overlay backdrop-blur-xl transition-[opacity,transform] duration-base ease-expo",
        leaving && "translate-x-3 scale-95 opacity-0",
        item.kind === "error"
          ? "border-destructive/40"
          : item.kind === "success"
            ? "border-success/30"
            : "border-border",
      )}
    >
      <span
        aria-hidden="true"
        className={cn(
          "mt-px flex h-5 w-5 shrink-0 items-center justify-center rounded-full",
          kind.chip,
        )}
      >
        <Icon className="h-3 w-3" strokeWidth={2.5} />
      </span>
      {/* line-clamp 兜底超长文案（歌单名 + 歌名可能很长），不给无限高 */}
      <p className="min-w-0 flex-1 py-px text-xs leading-relaxed break-words line-clamp-3">
        {item.text}
      </p>
      {item.action && (
        // 整层是 pointer-events-none（不挡下面的控件），按钮必须自己收回来
        <button
          type="button"
          disabled={acted}
          onClick={() => void onAction()}
          className="pointer-events-auto -my-0.5 shrink-0 rounded-md px-1.5 py-0.5 text-xs font-medium text-primary transition-colors hover:bg-primary/10 disabled:cursor-default disabled:text-muted-foreground disabled:hover:bg-transparent"
        >
          {item.action.label}
        </button>
      )}
      {/* 剩余时长进度条：从满宽线性收到零（时长随 kind），压在卡片底边 */}
      <span
        aria-hidden="true"
        className={cn(
          "qt-toast-progress absolute inset-x-0 bottom-0 h-0.5 origin-left",
          kind.bar,
        )}
        style={{ animationDuration: `${stay}ms` }}
      />
    </div>
  );
}

/**
 * 轻提示宿主：固定在右上角（标题栏正下方），每条按 kind 停留几秒后滑出。
 *
 * 全局只在 `AppShell` 挂一次，页面用 `toast()/toastSuccess()/toastError()`
 * 往队列里塞文案即可 —— 提示不占任何页面的布局，这是它相对「写在条子里的
 * 回执」的全部意义（m09470）。
 *
 * 整层 `pointer-events-none`：它正好压在页头右侧那排控件上，绝不能替用户挡住
 * 点击（点击穿透到下面的按钮 / 面板）。挂在对话框之前，弹窗起来时盖住它。
 */
export function ToastHost(): React.JSX.Element | null {
  const items = useToastStore((s) => s.items);
  if (items.length === 0) return null;
  return (
    <div
      aria-live="polite"
      // 标题栏高 44px（h-11）+ 8px 间距
      className="pointer-events-none fixed right-4 top-[52px] z-50 flex flex-col items-end gap-2"
    >
      {items.map((item) => (
        <Toast key={item.id} item={item} />
      ))}
    </div>
  );
}
