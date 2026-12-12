import { useState } from "react";
import { FolderOpen, Trash2 } from "lucide-react";
import { useT } from "@/lib/i18n";
import { errMsg } from "@/lib/utils";
import { IconButton } from "./IconButton";
import { Popover } from "./Popover";
import { Button, buttonClass } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui";

/**
 * 列表行内操作（本地曲库 / 下载管理共用）：定位文件 + 删除菜单。
 *
 * 删除分两档——只删记录（文件留着）、连磁盘文件一起删；后者不可恢复，
 * 菜单里选中后还要在共用确认弹窗里确认。菜单开关、二次确认、忙碌态、错误上报
 * 都在组件内部，父级只提供「怎么删 / 怎么定位」的回调。
 */

function MenuItem(props: {
  children: React.ReactNode;
  onClick: () => void;
  disabled?: boolean;
  danger?: boolean;
}): React.JSX.Element {
  return (
    <Button
      variant={props.danger ? "danger" : "ghost"}
      role="menuitem"
      disabled={props.disabled}
      onClick={(e) => {
        e.stopPropagation();
        props.onClick();
      }}
      className="w-full justify-start"
    >
      {props.children}
    </Button>
  );
}

export function RowActions(props: {
  /** 提供时显示「在文件夹中显示」按钮（没有落盘文件的下载任务不传） */
  onReveal?: () => Promise<void> | void;
  /** 执行删除；deleteFile = true 表示连磁盘文件一起删 */
  onDelete: (deleteFile: boolean) => Promise<void>;
  /** 失败提示（父级错误条展示） */
  onError: (msg: string) => void;
  /** 外部忙碌态（父级正在执行其它操作时禁用） */
  disabled?: boolean;
  /** 删除文件前的二次确认文案 */
  confirmLabel?: string;
}): React.JSX.Element {
  const tr = useT();
  const [open, setOpen] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const disabled = props.disabled || busy;

  const reveal = async (): Promise<void> => {
    try {
      await props.onReveal?.();
    } catch (err) {
      props.onError(errMsg(err));
    }
  };

  const remove = async (deleteFile: boolean): Promise<void> => {
    setBusy(true);
    try {
      await props.onDelete(deleteFile);
      setOpen(false);
      setConfirmOpen(false);
    } catch (err) {
      props.onError(errMsg(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <Popover
        open={open}
        onOpenChange={setOpen}
        className="relative flex shrink-0 items-center"
        trigger={(t) => (
          <>
            {props.onReveal && (
              <button
                type="button"
                title={tr("rowAction.reveal")}
                aria-label={tr("rowAction.reveal")}
                disabled={disabled}
                onClick={(e) => {
                  e.stopPropagation();
                  void reveal();
                }}
                className={buttonClass({ variant: "ghost", size: "xs", className: "w-[1.625rem] p-0" })}
              >
                <FolderOpen className="h-3.5 w-3.5" />
              </button>
            )}
            <button
              type="button"
              title={tr("rowAction.delete")}
              aria-label={tr("rowAction.delete")}
              aria-haspopup="menu"
              aria-expanded={t.open}
              disabled={disabled}
              onClick={(e) => {
                e.stopPropagation();
                t.toggle();
              }}
              className={buttonClass({ variant: "ghost", size: "xs", className: "w-[1.625rem] p-0 hover:text-destructive" })}
            >
              <Trash2 className="h-3.5 w-3.5" />
            </button>
          </>
        )}
      >
        {() => (
          <div
            role="menu"
            className="qt-dropdown-scroll absolute right-0 top-full z-20 mt-1 w-48 rounded-xl border border-border bg-popover/95 p-1 backdrop-blur-xl shadow-raised"
          >
            <MenuItem disabled={busy} onClick={() => void remove(false)}>
              {tr("rowAction.deleteRecordOnly")}
            </MenuItem>
            <MenuItem danger onClick={() => {
              setOpen(false);
              setConfirmOpen(true);
            }}>
              {tr("rowAction.deleteFileAndRecord")}
            </MenuItem>
          </div>
        )}
      </Popover>
      <ConfirmDialog
        open={confirmOpen}
        title={props.confirmLabel ?? tr("rowAction.confirmDeleteTitle")}
        description={tr("rowAction.confirmDeleteDesc")}
        tone="danger"
        confirmText={tr("rowAction.confirmDeleteButton")}
        busy={busy}
        onConfirm={() => void remove(true)}
        onCancel={() => {
          if (!busy) setConfirmOpen(false);
        }}
      />
    </>
  );
}

/**
 * 批量删除（列表多选后用）：与行内删除同语义，作用于整批选中项。
 * 删除文件不可恢复，菜单里选中后还要在共用确认弹窗里确认。
 */
export function BatchDeleteButton(props: {
  /** 选中数量（0 时禁用），也用于按钮文案与确认提示 */
  count: number;
  /** 执行批量删除；deleteFile = true 表示连磁盘文件一起删 */
  onDelete: (deleteFile: boolean) => Promise<void>;
  /** 删除成功回调（父级清空选择 / 刷新列表） */
  onDeleted: () => void;
  /** 失败提示（父级错误条展示） */
  onError: (msg: string) => void;
}): React.JSX.Element {
  const tr = useT();
  const [open, setOpen] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const count = props.count;

  const remove = async (deleteFile: boolean): Promise<void> => {
    setBusy(true);
    try {
      await props.onDelete(deleteFile);
      setOpen(false);
      setConfirmOpen(false);
      props.onDeleted();
    } catch (err) {
      props.onError(errMsg(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <Popover
        open={open}
        onOpenChange={setOpen}
        trigger={(t) => (
          <IconButton
            label={count > 0 ? tr("rowAction.batchDeleteCount", { count }) : tr("rowAction.batchDelete")}
            variant="outline"
            size="md"
            hover="secondary"
            danger
            ariaHasPopup="menu"
            ariaExpanded={t.open}
            disabled={busy || count === 0}
            onClick={() => t.toggle()}
          >
            <Trash2 />
          </IconButton>
        )}
      >
        {() => (
          <div
            role="menu"
            className="qt-dropdown-scroll absolute left-0 top-full z-20 mt-1 w-52 rounded-xl border border-border bg-popover/95 p-1 backdrop-blur-xl shadow-raised"
          >
            <MenuItem disabled={busy} onClick={() => void remove(false)}>
              {tr("rowAction.deleteRecordOnly")}
            </MenuItem>
            <MenuItem danger onClick={() => {
              setOpen(false);
              setConfirmOpen(true);
            }}>
              {tr("rowAction.deleteFileAndRecord")}
            </MenuItem>
          </div>
        )}
      </Popover>
      <ConfirmDialog
        open={confirmOpen}
        title={tr("rowAction.confirmDeleteBatchTitle", { count })}
        description={tr("rowAction.confirmDeleteDesc")}
        tone="danger"
        confirmText={tr("rowAction.confirmDeleteButton")}
        busy={busy}
        onConfirm={() => void remove(true)}
        onCancel={() => {
          if (!busy) setConfirmOpen(false);
        }}
      />
    </>
  );
}
