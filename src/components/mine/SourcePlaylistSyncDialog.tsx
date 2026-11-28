import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  accountSyncPreview,
  collectAccountPlaylists,
  isAccountSyncNeedsMetaLoginError,
  uncollectAccountPlaylists,
  type AccountSyncRow,
} from "@/lib/source-playlist-sync";
import { setSourceAuthToggle } from "@/lib/source-auth";
import { SourceAuthExpiredError } from "@/lib/source-auth-error";
import type { SourceAccountPlaylist } from "@/source-scripts";
import { toast, toastError } from "@/stores/toast";
import { errMsg } from "@/lib/utils";
import { Badge, Button, Checkbox, LoadingState, Modal } from "@/components/ui";
import { qtresImageSrc } from "@/lib/lrc";

/**
 * 账户歌单同步弹窗（2026-10-26 需求；2026-10-27 改版）：
 * 打开即拉「平台侧**全部**收藏歌单 + 本地是否已收藏」（accountSyncPreview），
 * 每行一个勾选框，勾上 = 希望它在本地「我的歌单」里：
 * - 本地没有的（未勾）→ 勾上即收藏（collectAccountPlaylists）
 * - 本地已收藏的（默认勾上、行尾标「已收藏」）→ 取消勾选即从本地取消收藏
 *   （uncollectAccountPlaylists，只动本地收藏关系，不碰平台侧）
 * 点「应用更改」一次性提交两边的差异。包旧/未登录/平台不支持的错误文案原样
 * 展示（版本提示由 source-scripts 包装层给出）。遮罩/面板样式与
 * ImportPlaylistDialog 同款。
 *
 * 2026-10-27 增：用户报「bili 明明登录了，点同步歌单报未登录」——根因是账号页
 * 的「数据请求使用登录态」开关关着，宿主没把凭据灌进数据包 meta 面，包侧因此
 * 回「未登录」。此时不把误导文案直接摊出来，而是给可操作面板
 * 「开启并使用登录态同步」：一键开开关（setSourceAuthToggle）→ 自动重试预览。
 */
export function SourcePlaylistSyncDialog(props: {
  source: string;
  sourceName: string;
  onClose: () => void;
  /** 收藏/取消收藏动作完成（含部分失败）后回调：页面借此刷新 */
  onDone: () => void;
  /** 弹窗内把「数据请求使用登录态」开关打开后回调：页面借此同步开关态 */
  onMetaLoginEnabled?: (source: string) => void;
  onRelogin?: () => void;
}): React.JSX.Element {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [expired, setExpired] = useState(false);
  /** 已登录但「数据请求使用登录态」关着 —— 可一键开启后重试 */
  const [metaLoginOff, setMetaLoginOff] = useState(false);
  const [enabling, setEnabling] = useState(false);
  const [rows, setRows] = useState<AccountSyncRow[]>([]);
  /** 勾选集合（下标 = rows 下标；打开期间 rows 是不变快照）。初值 = 全部勾上 */
  const [checked, setChecked] = useState<ReadonlySet<number>>(new Set());
  const [busy, setBusy] = useState(false);
  /** 预览请求序号：一键开启重试 / 换源时丢弃过期应答 */
  const loadSeq = useRef(0);

  const load = useCallback((): void => {
    const seq = ++loadSeq.current;
    setLoading(true);
    setError(null);
    setExpired(false);
    setMetaLoginOff(false);
    accountSyncPreview(props.source)
      .then((p) => {
        if (seq !== loadSeq.current) return;
        setRows(p.rows);
        // 勾选语义 = 「希望它在本地我的歌单里」：默认全勾（未收藏的会被收进来，
        // 已收藏的保持不变）；用户把已收藏的取消勾选即表示要取消收藏。
        setChecked(new Set(p.rows.map((_, i) => i)));
        setLoading(false);
      })
      .catch((e) => {
        if (seq !== loadSeq.current) return;
        if (isAccountSyncNeedsMetaLoginError(e)) setMetaLoginOff(true);
        else {
          setExpired(e instanceof SourceAuthExpiredError);
          setError(errMsg(e));
        }
        setLoading(false);
      });
  }, [props.source]);

  useEffect(() => {
    load();
    return () => {
      loadSeq.current += 1;
    };
  }, [load]);

  /** 一键开启「数据请求使用登录态」并重试预览 */
  const enableMetaAndRetry = (): void => {
    if (enabling) return;
    setEnabling(true);
    setSourceAuthToggle(props.source, "meta", true)
      .then(() => {
        setEnabling(false);
        props.onMetaLoginEnabled?.(props.source);
        load();
      })
      .catch((e) => {
        setEnabling(false);
        toastError(`开启失败：${errMsg(e)}`);
      });
  };

  /** 待收藏 / 待取消收藏（按勾选态与原始收藏态求差） */
  const { toCollect, toRemove } = useMemo(() => {
    const collect: SourceAccountPlaylist[] = [];
    const remove: SourceAccountPlaylist[] = [];
    rows.forEach((row, i) => {
      const want = checked.has(i);
      if (want && !row.favorited) collect.push(row.playlist);
      if (!want && row.favorited) remove.push(row.playlist);
    });
    return { toCollect: collect, toRemove: remove };
  }, [rows, checked]);

  const toggleOne = (index: number): void => {
    setChecked((prev) => {
      const next = new Set(prev);
      if (next.has(index)) next.delete(index);
      else next.add(index);
      return next;
    });
  };

  const toggleAll = (): void => {
    setChecked((prev) =>
      prev.size === rows.length ? new Set<number>() : new Set(rows.map((_, i) => i)),
    );
  };

  const apply = (): void => {
    if (busy) return;
    if (toCollect.length === 0 && toRemove.length === 0) return;
    setBusy(true);
    const parts: string[] = [];
    let failed = 0;
    const runCollect = (): Promise<void> =>
      toCollect.length === 0
        ? Promise.resolve()
        : collectAccountPlaylists(props.source, toCollect).then((r) => {
            failed += r.failed;
            if (r.collected > 0) parts.push(`已收藏 ${r.collected} 个`);
            return;
          });
    const runRemove = (): Promise<void> =>
      toRemove.length === 0
        ? Promise.resolve()
        : uncollectAccountPlaylists(props.source, toRemove).then((r) => {
            failed += r.failed;
            if (r.removed > 0) parts.push(`已取消收藏 ${r.removed} 个`);
            return;
          });
    runCollect()
      .then(runRemove)
      .then(() => {
        const summary = parts.length > 0 ? `${parts.join("，")}歌单` : "没有变化";
        if (failed > 0) {
          toastError(`${summary}，${failed} 个失败，可稍后重开同步重试`);
        } else {
          toast(summary);
        }
        props.onDone();
        props.onClose();
      })
      .catch((e) => {
        setBusy(false);
        toastError(`同步失败：${errMsg(e)}`);
      });
  };

  const total = rows.length;
  const favoritedCount = rows.filter((row) => row.favorited).length;
  const changeCount = toCollect.length + toRemove.length;
  const allChecked = total > 0 && checked.size === total;

  return (
    <Modal
      open
      onClose={props.onClose}
      title={`${props.sourceName} · 同步歌单`}
      closeLabel="关闭同步歌单"
      description="勾选要保留在「我的收藏」中的歌单，取消勾选只移除本地收藏。"
      size="md"
      closeOnBackdrop={!busy}
      dismissible={!busy}
      className="max-w-[32rem]"
      footer={
        <>
          <Button variant="ghost" onClick={props.onClose} disabled={busy}>
            {loading || error !== null || metaLoginOff ? "关闭" : "取消"}
          </Button>
          {!loading && error === null && !metaLoginOff && total > 0 ? (
            <Button variant="primary" onClick={apply} loading={busy} disabled={changeCount === 0}>
              {busy ? "同步中…" : `应用更改（${changeCount}）`}
            </Button>
          ) : null}
        </>
      }
    >
        {loading ? (
          <LoadingState label="正在获取平台侧歌单…" />
        ) : metaLoginOff ? (
          <div className="rounded-xl border border-border bg-muted/40 p-4">
            <p className="text-xs leading-relaxed text-muted-foreground">
              同步歌单需要开启「数据请求使用登录态」。
            </p>
            <div className="mt-3 flex justify-end">
              <Button
                variant="primary"
                onClick={enableMetaAndRetry}
                loading={enabling}
              >
                {enabling ? "开启中…" : "开启并使用登录态同步"}
              </Button>
            </div>
          </div>
        ) : error !== null ? (
          <>
            <p role="alert" className="break-words text-xs leading-relaxed text-destructive">{error}</p>
            {expired && props.onRelogin ? (
              <Button
                variant="primary"
                onClick={props.onRelogin}
                className="mt-3"
              >
                重新登录
              </Button>
            ) : /未登录|未登陆/.test(error) ? (
              <p className="mt-2 text-2xs text-muted-foreground">
                请在音源平台管理中重新登录后再同步。
              </p>
            ) : null}
          </>
        ) : total === 0 ? (
          <p className="py-8 text-center text-xs text-muted-foreground">平台侧没有歌单</p>
        ) : (
          <>
            <div className="mb-2 border-b border-border/60 pb-3">
              <Checkbox
                label={`全选（平台侧 ${total} 个，已收藏 ${favoritedCount} 个）`}
                checked={allChecked}
                disabled={busy}
                onChange={toggleAll}
              />
            </div>
            <div className="space-y-1">
              {rows.map((row, i) => (
                <label
                  key={row.playlist.id}
                  className="flex cursor-pointer items-center gap-3 rounded-lg px-2 py-2.5 transition-colors hover:bg-muted/60"
                >
                  <Checkbox
                    checked={checked.has(i)}
                    disabled={busy}
                    onChange={() => toggleOne(i)}
                  />
                  {qtresImageSrc(row.playlist.picUrl, 64) ? (
                    <img
                      src={qtresImageSrc(row.playlist.picUrl, 64) ?? ""}
                      alt=""
                      referrerPolicy="no-referrer"
                      className="h-10 w-10 shrink-0 rounded-lg object-cover"
                    />
                  ) : (
                    <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-muted text-3xs text-muted-foreground">
                      歌单
                    </span>
                  )}
                  <span className="min-w-0 flex-1 truncate text-xs">{row.playlist.name}</span>
                  {row.playlist.trackCount !== undefined ? (
                    <span className="shrink-0 text-2xs text-muted-foreground">
                      {row.playlist.trackCount} 首
                    </span>
                  ) : null}
                  {row.favorited ? (
                    <Badge>已收藏</Badge>
                  ) : null}
                </label>
              ))}
            </div>
          </>
        )}

    </Modal>
  );
}
