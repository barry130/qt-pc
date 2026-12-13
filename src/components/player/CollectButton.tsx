import { useEffect, useRef, useState } from "react";
import { Heart } from "lucide-react";
import type { Track } from "@/types";
import * as ipc from "@/services/ipc";
import { useFavoritesStore } from "@/stores/favorites";
import { CollectMenu } from "@/components/mine/CollectMenu";
import { useQuickPlaylist } from "@/hooks/useQuickPlaylist";
import { Popover } from "@/components/common/Popover";
import { useT } from "@/lib/i18n";

/**
 * 收藏选择器（播放条上的红心）。
 *
 * 收藏不能脱离歌单：点开是**本地歌单清单**（含「我喜欢的歌曲」），
 * 每点一行即在「收藏 / 取消收藏」之间切换 —— 与 qt-uniappx 的
 * `pickerPlaylists()` + `applyPickerSelection()` 同口径。
 * 一首歌可以挂在多个歌单（v6 起多对多），勾上新的不会放开旧的。
 *
 * 面板本体是 `CollectMenu`，与列表行的红心**共用同一个组件**：
 * 查重口径、新建歌单、勾选状态只存在一份实现，两边不可能漂移。
 * 这里只负责播放条特有的圆形按钮外观、定位，以及「曲目切换就收起」。
 */
export function CollectButton(props: { track: Track | null; large?: boolean }): React.JSX.Element {
  const { track, large = false } = props;
  const tr = useT();
  const [open, setOpen] = useState(false);
  const version = useFavoritesStore((s) => s.version);

  // 当前曲目是否已被收藏（面板没开时也要能点亮红心）
  const [liked, setLiked] = useState(false);
  const { quick, member, label } = useQuickPlaylist(track, liked);
  const [quickPid, setQuickPid] = useState("");
  const id = track?.id;
  const platform = track?.platform;
  const latest = useRef(track);
  latest.current = track;
  useEffect(() => {
    if (!id || !platform || !latest.current) {
      setLiked(false);
      return;
    }
    let cancelled = false;
    void ipc
      .isFavorite(latest.current)
      .then((v) => {
        if (!cancelled) setLiked(v);
      })
      .catch(() => {
        if (!cancelled) setLiked(false);
      });
    return () => {
      cancelled = true;
    };
    // version 参与依赖：在列表行里收藏了同一首歌，播放条的红心也要跟着亮
  }, [id, platform, version]);

  // 播放快照会重新创建 track；同一首的进度/元数据刷新不能清掉版本选择。
  useEffect(() => setOpen(false), [track?.platform, track?.id]);

  return (
    <Popover
      open={open}
      onOpenChange={setOpen}
      trigger={(t) => (
        <button
          type="button"
          aria-label={label ?? tr("player.collect")}
          title={label ?? tr("player.collect")}
          aria-expanded={t.open}
          aria-haspopup="menu"
          disabled={!track}
          onClick={(event) => { setQuickPid(event.shiftKey ? "" : quick); t.toggle(); }}
          className={[
            large
              ? "flex h-11 w-11 items-center justify-center rounded-full border border-border/60 bg-background/40 backdrop-blur transition-colors hover:bg-secondary/70"
              : "flex h-8 w-8 items-center justify-center rounded-full transition-colors hover:bg-secondary/50",
            liked ? "text-primary" : "text-foreground/80",
            !track && "cursor-not-allowed opacity-40",
          ].join(" ")}
        >
          <Heart className={[large ? "h-5 w-5" : "h-4 w-4", liked && member !== false ? "fill-current" : ""].join(" ")} />
        </button>
      )}
    >
      {() =>
        track ? (
          <CollectMenu
            quickPid={quickPid}
            track={track}
            onLikedChange={setLiked}
            onClose={() => setOpen(false)}
            className="absolute bottom-full left-1/2 z-30 mb-2 w-56 -translate-x-1/2 rounded-xl border border-border bg-popover/95 p-1 text-popover-foreground shadow-raised backdrop-blur-xl"
          />
        ) : null
      }
    </Popover>
  );
}
