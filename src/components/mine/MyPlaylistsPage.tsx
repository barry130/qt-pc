import { useCallback, useEffect, useState } from "react";
import { usePlaylistPins } from "@/hooks/useQuickPlaylist";
import { Pin } from "lucide-react";
import { ClipboardPaste, Heart, ImagePlus, Pencil, Plus, SlidersHorizontal } from "lucide-react";
import { errMsg } from "@/lib/utils";
import { useNavigate } from "@tanstack/react-router";
import type { MyPlaylistSummary } from "@/types";
import { useSourceLabelFn } from "@/stores/sourceRegistry";
import * as ipc from "@/services/ipc";
import { pullLikes } from "@/stores/auth";
import { useFavoritesStore } from "@/stores/favorites";
import { useT } from "@/lib/i18n";
import { qtresCoverUrl } from "@/lib/lrc";
import {
  cachedPlaylistCover,
  hasCachedPlaylistCover,
  invalidatePlaylistCoverCache,
  setCachedPlaylistCover,
} from "@/lib/playlist-cover-cache";
import { ImportPlaylistDialog } from "./ImportPlaylistDialog";
import { SmartPlaylistDialog } from "./SmartPlaylistDialog";
import { IconButton } from "@/components/common/IconButton";
import { useKeepAliveActive } from "@/components/layout/keepAliveActive";

import { ConfirmDialog, EmptyState, Input, PageHeader, RowsSkeleton } from "@/components/ui";
/**
 * 我的歌单（路由 /my/playlists，DESIGN §5.3）——「我的歌单」与「收藏」已合成一页。
 *
 * 歌单是唯一的组织单位，`platform` 区分两种来源：
 * - `"local"`：本地自建，曲目就是挂在它 pid 下的收藏（liked_songs.pid）
 * - 其余（qq / wyy / kw / kg）：在线音源收藏的，曲目点开时才向音源取
 *
 * 两类的操作也不同：在线歌单不能重命名（名字归音源所有），
 * 「移除」的语义是**取消收藏**，不是删除；「我喜欢的歌曲」
 * 既不能改名也不能删 —— 散装收藏要靠它落脚。
 *
 * 建单 / 导入 / 重命名 / 本地歌单换封面都在这一页，不再拆成两个页面。
 * 云端收藏在打开本页时自动拉取（pullLikes），不提供手动同步入口。
 *
 * 两个操作手感上的取舍：
 * - 「导入」用 ClipboardPaste 而不是 lucide 的 Import：后者是「箭头插进托盘」，
 *   缩小到 16px 后与侧边栏/播放条的「下载」（箭头插进托盘下方）几乎同形，
 *   用户反馈「和下载太像」。导入歌单的动作实质是「粘贴分享链接」，
 *   剪贴板图标既不同形也说得更准。
 * - 两组行尾的移除入口都不用垃圾桶、用**实心红心**（用户指定）：
 *   歌单详情页里歌单就是恒为已收藏态的实心红心，两处同观感。
 *   在线组列出来的歌单必然处于已收藏态，点红心先确认再取消收藏（不动歌）；
 *   本地组点它是删除歌单（曲目归属一起摘掉），同样先确认。
 * - 本地歌单的「删除」不可逆（曲目归属一起摘掉），确认后才执行；
 *   在线歌单的「取消收藏」只是摘掉一个引用、不动歌，也统一走确认弹窗。
 */
export function MyPlaylistsPage(): React.JSX.Element {
  const tr = useT();
  const navigate = useNavigate();
  const [list, setList] = useState<MyPlaylistSummary[]>([]);
  const [name, setName] = useState("");
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editName, setEditName] = useState("");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [importOpen, setImportOpen] = useState(false);
  /** 智能歌单编辑弹层：null = 关闭；{edit: null} = 新建；带 pid = 改规则 */
  const [smartDialog, setSmartDialog] = useState<{ edit: { pid: string; name: string } | null } | null>(null);
  /** 等待确认删除的本地歌单（删除不可逆，见下方 onRemoveClick） */
  const [removeCandidate, setRemoveCandidate] = useState<MyPlaylistSummary | null>(null);
  const [removeBusy, setRemoveBusy] = useState(false);
  const bumpFavorites = useFavoritesStore((s) => s.bump);

  const load = useCallback(async (): Promise<void> => {
    setLoading(true);
    setError(null);
    // 列表一换，待确认的歌单可能已经不在了
    setRemoveCandidate(null);
    try {
      // 打开时先把云端收藏拉回来（未登录 / 后端不可达由 pullLikes 内部吞掉），
      // 别端的建单/删单/改名才能反映到这个列表
      await pullLikes().catch(() => {});
      // 这里**不吞**错误：读不到歌单时要让用户看见原因，
      // 否则一律显示空态，分不清是「真没有」还是「读失败」
      const l = await ipc.listMyPlaylists();
      setList(Array.isArray(l) ? l : []);
    } catch (err) {
      setError(errMsg(err));
      setList([]);
    } finally {
      setLoading(false);
    }
  }, []);

  // 本页常驻缓存（挂载后不再卸载）：只在首次挂载拉数据的话，别端的建单/删单/改名
  // 永远反映不过来，与上面「打开本页时自动拉取」的说明也不一致。改为每次切回来重拉。
  const active = useKeepAliveActive();

  useEffect(() => {
    if (!active) return;
    void load();
  }, [active, load]);

  const create = async (): Promise<void> => {
    const n = name.trim();
    if (!n) return;
    setError(null);
    try {
      await ipc.createPlaylist(n);
      setName("");
      await load();
    } catch (err) {
      setError(errMsg(err));
    }
  };

  const saveRename = async (id: string): Promise<void> => {
    const n = editName.trim();
    if (!n) {
      setEditingId(null);
      return;
    }
    setError(null);
    try {
      await ipc.renamePlaylist(id, n);
      setEditingId(null);
      await load();
    } catch (err) {
      setError(errMsg(err));
    }
  };

  /**
   * 移除：自建歌单是删除（按 pid），云端卡片歌单是取消收藏（不动歌）。
   *
   * 本地歌单的删除不可逆 —— 里面的曲目必然挂在它名下，删单会把归属一起摘掉
   * （Rust `delete_playlist` 会把失去全部归属的歌下线），所以点击删除后
   * 先用共用弹窗确认。在线歌单的「取消收藏」
   * 只是摘掉一个引用、不动歌，同样先确认再执行。
   */
  const remove = async (p: MyPlaylistSummary): Promise<void> => {
    setError(null);
    setRemoveBusy(true);
    try {
      if (p.isLocal) {
        await ipc.deletePlaylist(p.pid);
        // 删单会摘掉这个歌单下所有曲目的归属，别处列表里的红心必须跟着变空，
        // 否则同一首歌显示两种收藏态（与详情页删单同款）
        bumpFavorites();
      } else {
        await ipc.unfavoritePlaylist(p.platform, p.pid, p.name, p.picUrl);
      }
      await load();
    } catch (err) {
      setError(errMsg(err));
    } finally {
      setRemoveBusy(false);
      setRemoveCandidate(null);
    }
  };

  /** 删除按钮：本地歌单删除与在线歌单取消收藏都先弹确认 */
  const onRemoveClick = (p: MyPlaylistSummary): void => {
    setRemoveCandidate(p);
  };

  const open = (p: MyPlaylistSummary): void => {
    if (p.platform === ipc.LOCAL_PLATFORM) {
      // 本地歌单按永久 pid 查询（本歌单只展示归属自己的收藏歌曲）
      void navigate({ to: "/my/playlist/$id", params: { id: p.pid } });
    } else {
      void navigate({
        to: "/playlist/$platform/$id",
        params: { platform: p.platform, id: p.id },
      });
    }
  };

  /** 导入完成：刷新列表并跳到该歌单详情（与移动端导入后跳转一致） */
  const onImported = (playlist: { id: string; platform: string }): void => {
    setImportOpen(false);
    void load();
    void navigate({
      to: "/playlist/$platform/$id",
      params: { platform: playlist.platform, id: playlist.id },
    });
  };

  /** 导入歌曲完成：刷新列表并跳到目标我方歌单详情（歌曲整单拷入模式） */
  const onSongsImported = (pid: string): void => {
    setImportOpen(false);
    void load();
    void navigate({ to: "/my/playlist/$id", params: { id: pid } });
  };

  /**
   * 换本地歌单封面：选图 → 登录态下 Rust 先上传云端、成功才落本机（与头像
   * 上传同口径，2026-11-14 用户口径：远程上传失败前台不得更新）。成功后本页
   * 乐观替换 picUrl（即新封面路径），下次读列表以本地库为准。
   * 本地组的全部歌单都可换（含远程同步来的卡片歌单，后端会先认领成
   * 本地行）；在线歌单封面归音源/云端所有，不提供入口。
   * 云端同步失败（每日配额 2 次/超限等）本机不更新，原因亮在页首提示里。
   */
  const changeCover = async (p: MyPlaylistSummary): Promise<void> => {
    const path = await ipc.pickImage("选择歌单封面");
    if (!path) return;
    setError(null);
    try {
      const result = await ipc.setPlaylistCover(p.pid, path);
      // 云端失败本机不更新：列表与封面缓存保持原样，只亮原因
      if (result.cloud === "failed") {
        setError(
          tr("playlist.edit.coverCloudSyncFailed", {
            error: result.message ?? tr("playlist.edit.unknownError"),
          }),
        );
        return;
      }
      // 封面换了：废掉这张的封面缓存，让 PlaylistCoverImage 重新读文件
      invalidatePlaylistCoverCache(p.pid);
      setList((prev) =>
        prev.map((it) =>
          it.platform === ipc.LOCAL_PLATFORM && it.pid === p.pid
            ? { ...it, picUrl: result.path }
            : it,
        ),
      );
      if (result.cloud === "offline") {
        setError(tr("playlist.edit.coverOffline"));
      }
    } catch (err) {
      setError(errMsg(err));
    }
  };

  const local = list.filter((p) => p.platform === ipc.LOCAL_PLATFORM);
  const online = list.filter((p) => p.platform !== ipc.LOCAL_PLATFORM);

  return (
    <div className="flex h-full min-w-0 flex-col">
      <PageHeader
        title={tr("nav.myPlaylists")}
        description={`共 ${local.length} 个本地歌单 · ${online.length} 个在线歌单`}
        className="border-b border-border/70"
        actions={<div className="flex max-w-full items-center gap-2">
          <Input
            value={name}
            onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") void create();
            }}
            placeholder="新建歌单名称"
            aria-label="新建歌单名称"
            className="w-52 min-w-0"
          />
          <IconButton
            label="新建歌单"
            variant="primary"
            size="lg"
            disabled={!name.trim()}
            onClick={() => void create()}
          >
            <Plus />
          </IconButton>
          <IconButton
            label="导入"
            variant="outline"
            size="lg"
            hover="secondary"
            onClick={() => setImportOpen(true)}
          >
            <ClipboardPaste />
          </IconButton>
          {/* 智能歌单：按规则现算，不需要往里塞歌 */}
          <IconButton
            label="新建智能歌单"
            variant="outline"
            size="lg"
            hover="secondary"
            onClick={() => setSmartDialog({ edit: null })}
          >
            <SlidersHorizontal />
          </IconButton>
        </div>}
      />

      <div className="min-h-0 flex-1 overflow-y-auto pb-6 pt-2">
        {error && (
          <div className="p-6 text-center text-sm text-destructive">
            操作失败：{error}
          </div>
        )}
        {loading ? (
          <RowsSkeleton rows={6} className="px-2" />
        ) : !error && list.length === 0 ? (
          <EmptyState title="还没有歌单。可以新建一个，或点上方「导入」粘贴分享链接， 也可以在歌单详情页点「收藏」" />
        ) : (
          <>
            <Group
              title="本地歌单"
              items={local}
              emptyHint="还没有自建歌单，上面新建一个吧"
              editingId={editingId}
              editName={editName}
              setEditName={setEditName}
              onOpen={open}
              onStartRename={(p) => {
                setEditingId(p.pid);
                setEditName(p.name);
              }}
              onSaveRename={(id) => void saveRename(id)}
              onCancelRename={() => setEditingId(null)}
              onRemove={(p) => onRemoveClick(p)}
              removeLabel="删除歌单"
              removeIcon={<Heart className="fill-current text-primary" />}
              onChangeCover={(p) => void changeCover(p)}
              onEditRules={(p) => setSmartDialog({ edit: { pid: p.pid, name: p.name } })}
            />
            <Group
              title="收藏的在线歌单"
              items={online}
              emptyHint="还没有收藏在线歌单，点上方「导入」粘贴分享链接，或在歌单详情页点「收藏」"
              editingId={editingId}
              editName={editName}
              setEditName={setEditName}
              onOpen={open}
              onStartRename={() => {}}
              onSaveRename={() => {}}
              onCancelRename={() => setEditingId(null)}
              onRemove={(p) => onRemoveClick(p)}
              removeLabel="取消收藏"
              removeIcon={<Heart className="fill-current text-primary" />}
              hideRename
            />
          </>
        )}
      </div>
      {importOpen && (
        <ImportPlaylistDialog
          onClose={() => setImportOpen(false)}
          onImported={onImported}
          onSongsImported={onSongsImported}
        />
      )}
      {smartDialog && (
        <SmartPlaylistDialog
          playlist={smartDialog.edit}
          onClose={() => setSmartDialog(null)}
          onSaved={() => void load()}
          onError={(msg) => setError(msg)}
        />
      )}
      <ConfirmDialog
        open={removeCandidate !== null}
        title={
          removeCandidate?.isLocal
            ? `确认删除歌单「${removeCandidate.name}」？`
            : `确认取消收藏歌单「${removeCandidate?.name ?? ""}」？`
        }
        description={
          removeCandidate?.isLocal
            ? "歌单里的曲目归属会一起移除，且无法恢复。"
            : "只会取消本地收藏记录，不会影响平台上的歌单。"
        }
        tone={removeCandidate?.isLocal ? "danger" : "primary"}
        confirmText={removeCandidate?.isLocal ? "删除歌单" : "取消收藏"}
        busy={removeBusy}
        onConfirm={() => {
          if (removeCandidate !== null) void remove(removeCandidate);
        }}
        onCancel={() => {
          if (!removeBusy) setRemoveCandidate(null);
        }}
      />
    </div>
  );
}

function Group(props: {
  title: string;
  items: MyPlaylistSummary[];
  emptyHint: string;
  editingId: string | null;
  editName: string;
  setEditName: (v: string) => void;
  onOpen: (p: MyPlaylistSummary) => void;
  onStartRename: (p: MyPlaylistSummary) => void;
  onSaveRename: (id: string) => void;
  onCancelRename: () => void;
  onRemove: (p: MyPlaylistSummary) => void;
  /** 图标按钮的无障碍名称（本地=删除歌单 / 在线=取消收藏），也是悬浮提示 */
  removeLabel: string;
  removeIcon: React.ReactNode;
  /** 云端卡片歌单不可改名（名字归云端/音源所有） */
  hideRename?: boolean;
  /** 本地自建歌单换封面；不传则不显示入口（在线歌单封面归音源/云端所有） */
  onChangeCover?: (p: MyPlaylistSummary) => void;
  /** 智能歌单的「改规则」入口；不传则不显示 */
  onEditRules?: (p: MyPlaylistSummary) => void;
}): React.JSX.Element {
  // 在线歌单的源展示名走数据包注册表（stores/sourceRegistry）
  const sourceLabel = useSourceLabelFn();
  const pins = usePlaylistPins();
  return (
    <div className="px-6 pb-5">
      <h2 className="flex items-center gap-2 pb-3 pt-3 text-sm font-semibold">
        {props.title}
        <span className="text-xs font-normal tabular-nums text-muted-foreground">{props.items.length}</span>
      </h2>
      {/* 空分组也保留标题与引导：另一组有内容时，这组空着要说得清为什么 */}
      {props.items.length === 0 ? (
        <p className="py-2 text-xs text-muted-foreground">{props.emptyHint}</p>
      ) : (
        <ul>
        {[...props.items].sort((first, next) => Number(pins.pinned.includes(next.pid)) - Number(pins.pinned.includes(first.pid))).map((p) => {
          return (
            <li
              key={`${p.platform}:${p.pid}`}
            className="flex items-center gap-3 rounded-lg border-b border-border/40 px-3 py-3 transition-colors duration-fast last:border-b-0 hover:bg-secondary/60 focus-within:bg-secondary/60"
            >
              <PlaylistCoverImage p={p} />

              {props.editingId === p.pid ? (
                <input
                  autoFocus
                  value={props.editName}
                  onChange={(e) => props.setEditName(e.target.value)}
                  onBlur={props.onSaveRename.bind(null, p.pid)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") props.onSaveRename(p.pid);
                    if (e.key === "Escape") props.onCancelRename();
                  }}
                  className="h-8 flex-1 rounded-md border border-input bg-background px-2 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring"
                />
              ) : (
                <button
                  type="button"
                  onClick={() => props.onOpen(p)}
                  className="min-w-0 flex-1 text-left"
                >
                  <div className="flex items-center gap-1.5">
                    <span className="truncate text-sm font-medium">{p.name}</span>
                    {p.isSmart === true && (
                      <span className="shrink-0 rounded bg-primary/10 px-1 py-0.5 text-2xs text-primary">
                        智能
                      </span>
                    )}
                  </div>
                  <div className="mt-1 text-xs text-muted-foreground">
                    {p.platform === ipc.LOCAL_PLATFORM
                      ? p.isSmart === true
                        ? `按规则自动收集 · ${p.trackCount} 首`
                        : `${p.trackCount} 首`
                      : `在线 · ${sourceLabel(p.platform)}`}
                  </div>
                </button>
              )}

              <IconButton label={pins.pinned.includes(p.pid) ? "取消置顶" : "置顶歌单"} disabled={!pins.account} onClick={() => {
                const pinned = pins.pinned.includes(p.pid) ? pins.pinned.filter((pid) => pid !== p.pid) : [p.pid, ...pins.pinned];
                pins.save({ pinned, quick: pins.quick });
              }}><Pin className={pins.pinned.includes(p.pid) ? "fill-current text-primary" : undefined} /></IconButton>
              {p.isSmart === true && props.onEditRules !== undefined && (
                <IconButton
                  label="改规则"
                  hover="secondary"
                  onClick={() => props.onEditRules?.(p)}
                >
                  <SlidersHorizontal />
                </IconButton>
              )}
              {!props.hideRename && (
                <IconButton
                  label="重命名"
                  hover="secondary"
                  onClick={() => props.onStartRename(p)}
                >
                  <Pencil />
                </IconButton>
              )}
              {/* 换封面：本地组全部歌单都能换（含远程同步来的卡片歌单，后端会先认领） */}
              {props.onChangeCover && p.platform === ipc.LOCAL_PLATFORM && (
                <IconButton
                  label="换封面"
                  hover="secondary"
                  onClick={() => props.onChangeCover?.(p)}
                >
                  <ImagePlus />
                </IconButton>
              )}
              {/* 本地歌单删除不可逆：点击后由页面级共用确认弹窗接手 */}
              <span className="flex items-center gap-2">
                <IconButton
                  label={props.removeLabel}
                  hover="secondary"
                  danger
                  onClick={() => props.onRemove(p)}
                >
                  {props.removeIcon}
                </IconButton>
              </span>
            </li>
          );
        })}
        </ul>
      )}
    </div>
  );
}

/**
 * 歌单封面图：在线歌单走 qtres 代取；本地歌单按 pid 异步读封面文件
 * （Rust 转成 data URL，缓存挂在 lib/playlist-cover-cache，详情页换/清
 * 封面后同样从那里废缓存），没有自设封面回退云端卡片封面（远程同步来的
 * 本地歌单，封面在云端；合并视图把卡片 pic_url 填进了 summary），再没
 * 有才落默认图。
 */
function PlaylistCoverImage({ p }: { p: MyPlaylistSummary }): React.JSX.Element {
  const isLocal = p.platform === ipc.LOCAL_PLATFORM;
  const onlineUrl = isLocal ? null : qtresCoverUrl(p.picUrl);
  const [localSrc, setLocalSrc] = useState<string | null>(
    isLocal ? (cachedPlaylistCover(p.pid) ?? null) : null,
  );

  useEffect(() => {
    if (!isLocal || !p.picUrl) return;
    if (hasCachedPlaylistCover(p.pid)) {
      setLocalSrc(cachedPlaylistCover(p.pid) ?? null);
      return;
    }
    let alive = true;
    void ipc
      .getPlaylistCover(p.pid)
      .then((v) => {
        setCachedPlaylistCover(p.pid, v);
        if (alive) setLocalSrc(v);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [isLocal, p.pid, p.picUrl]);

  // 本地歌单：自设封面文件 → 云端卡片封面（qtres 代取）→ 默认图
  const src = isLocal ? (localSrc ?? qtresCoverUrl(p.picUrl)) : onlineUrl;
  if (!src) {
    return (
      <img
        src="/static/icon/xxxhdpi.png"
        alt=""
        className="h-12 w-12 shrink-0 rounded-lg object-cover"
        draggable={false}
      />
    );
  }
  return <img src={src} alt="" className="h-12 w-12 shrink-0 rounded-lg object-cover" />;
}
