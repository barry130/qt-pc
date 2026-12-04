import { useEffect } from "react";
import { useNavigate } from "@tanstack/react-router";
import { Antenna, Pause, Play, RefreshCw, Square, Star } from "lucide-react";
import { useT, type MessageKey } from "@/lib/i18n";
import { qtresImageSrc } from "@/lib/lrc";
import type { BroadcastStation } from "@/services/ipc";
import { broadcastIsActive, useBroadcastStore, type BroadcastTab } from "@/stores/broadcast";
import { Button, EmptyState, IconButton, PageHeader, RowsSkeleton, Segmented, Spinner } from "@/components/ui";
import { Select } from "@/components/ui/form";

/**
 * 网络广播电台板块（LX-FM 模式）：云听官方专线 / radio-browser 公网 / 央视伴音预置 /
 * 我的收藏四个页签。播放走 broadcast.rs 的独立直播音路（见 stores/broadcast.ts 头注释），
 * 页面只做列表与播放控制。
 */

function StationCover(props: { station: BroadcastStation }): React.JSX.Element {
  const cover = qtresImageSrc(props.station.cover);
  return cover ? (
    <img
      src={cover}
      alt=""
      loading="lazy"
      className="h-12 w-12 shrink-0 rounded-lg object-cover ring-1 ring-inset ring-foreground/[0.06]"
    />
  ) : (
    <div
      className="flex h-12 w-12 shrink-0 items-center justify-center rounded-lg bg-secondary text-muted-foreground"
      aria-hidden="true"
    >
      <Antenna className="h-5 w-5" />
    </div>
  );
}

function StationRow(props: { station: BroadcastStation }): React.JSX.Element {
  const navigate = useNavigate();
  const t = useT();
  const status = useBroadcastStore((s) => s.status);
  const play = useBroadcastStore((s) => s.play);
  const pause = useBroadcastStore((s) => s.pause);
  const resume = useBroadcastStore((s) => s.resume);
  const stop = useBroadcastStore((s) => s.stop);
  const favorites = useBroadcastStore((s) => s.favorites);
  const toggleFavorite = useBroadcastStore((s) => s.toggleFavorite);

  const current = status.stationId === props.station.id;
  const active = current && broadcastIsActive(status);
  const paused = current && status.state === "paused";
  const buffering = current && status.state === "buffering";
  const favorited = favorites.some((item) => item.id === props.station.id);
  const hasLine = props.station.lines.length > 0;
  const program = props.station.currentProgram?.trim();

  return (
    <div
      aria-current={current ? "true" : undefined}
      className={
        "flex min-w-0 items-center gap-3 rounded-lg border border-transparent px-3 py-3 transition-colors duration-fast " +
        (current ? "border-border bg-secondary/70" : "hover:bg-secondary/50")
      }
    >
      <StationCover station={props.station} />
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          <span className="truncate text-sm font-medium text-foreground">{props.station.name}</span>
          {active ? (
            <span className="shrink-0 rounded bg-primary/15 px-1.5 py-0.5 text-2xs font-semibold text-primary">
              {t("broadcast.liveTag")}
            </span>
          ) : null}
          {hasLine && props.station.lines.every(line => line.isHls) ? (
            <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-2xs text-muted-foreground">
              HLS
            </span>
          ) : null}
        </div>
        <div className="mt-1 flex min-w-0 items-center gap-1.5 text-2xs text-muted-foreground">
          <span className="shrink-0">{props.station.region}</span>
          {program ? (
            <span className="truncate">{t("broadcast.onAir", { program })}</span>
          ) : (
            <span className="truncate">{props.station.tags}</span>
          )}
        </div>
      </div>
      <IconButton
        size="lg"
        className={favorited ? "text-primary hover:text-primary" : undefined}
        label={favorited ? t("broadcast.unfavorite") : t("broadcast.favorite")}
        onClick={() => toggleFavorite(props.station)}
      >
        <Star className={"h-4 w-4 " + (favorited ? "fill-current" : "")} />
      </IconButton>
      {active && !paused && !buffering ? (
        <IconButton size="lg" variant="primary" className="rounded-full" onClick={() => void pause()} label={t("broadcast.pause")}>
          <Pause className="h-4 w-4" />
        </IconButton>
      ) : active && paused ? (
        <IconButton size="lg" variant="primary" className="rounded-full" onClick={() => void resume()} label={t("broadcast.resume")}>
          <Play className="h-4 w-4" />
        </IconButton>
      ) : (
        <IconButton
          size="lg"
          variant="primary"
          className="rounded-full"
          disabled={!hasLine || buffering}
          label={t(!hasLine ? "broadcast.noLines" : buffering ? "broadcast.buffering" : "broadcast.play")}
          onClick={() => { void play(props.station); void navigate({ to: "/broadcast/playing" }); }}
        >
          {buffering ? <Spinner size="sm" /> : <Play className="h-4 w-4" />}
        </IconButton>
      )}
      {current ? (
        <IconButton size="lg" onClick={stop} label={t("broadcast.stop")}>
          <Square className="h-4 w-4" />
        </IconButton>
      ) : null}
    </div>
  );
}

function StationList(props: { stations: BroadcastStation[]; emptyKey: MessageKey }): React.JSX.Element {
  const t = useT();
  if (props.stations.length === 0) {
    return <EmptyState title={t("broadcast.empty")} description={t(props.emptyKey)} />;
  }
  return (
    <div className="grid grid-cols-1 gap-x-5 gap-y-1 @min-[52rem]/broadcast:grid-cols-2">
      {props.stations.map((station) => (
        <StationRow key={station.id} station={station} />
      ))}
    </div>
  );
}

function LoadingRow(): React.JSX.Element {
  const t = useT();
  return <RowsSkeleton rows={6} coverSize={44} label={t("broadcast.loading")} />;
}

function ErrorRow(props: { message: string; onRetry: () => void }): React.JSX.Element {
  const t = useT();
  return (
    <EmptyState
      icon={Antenna}
      tone="destructive"
      title={t("broadcast.loadFailed")}
      description={props.message}
      action={<Button variant="outline" size="sm" onClick={props.onRetry}>{t("broadcast.retry")}</Button>}
    />
  );
}

export function BroadcastPage(): React.JSX.Element {
  const t = useT();
  const tab = useBroadcastStore((s) => s.tab);
  const setTab = useBroadcastStore((s) => s.setTab);
  const categories = useBroadcastStore((s) => s.categories);
  const provinces = useBroadcastStore((s) => s.provinces);
  const categoryId = useBroadcastStore((s) => s.categoryId);
  const provinceCode = useBroadcastStore((s) => s.provinceCode);
  const cloudStations = useBroadcastStore((s) => s.cloudStations);
  const cloudLoading = useBroadcastStore((s) => s.cloudLoading);
  const cloudError = useBroadcastStore((s) => s.cloudError);
  const browserProvinceCode = useBroadcastStore((s) => s.browserProvinceCode);
  const browserStations = useBroadcastStore((s) => s.browserStations);
  const browserLoading = useBroadcastStore((s) => s.browserLoading);
  const browserError = useBroadcastStore((s) => s.browserError);
  const cctvStations = useBroadcastStore((s) => s.cctvStations);
  const favorites = useBroadcastStore((s) => s.favorites);
  const loadCloud = useBroadcastStore((s) => s.loadCloud);
  const setCategory = useBroadcastStore((s) => s.setCategory);
  const setProvince = useBroadcastStore((s) => s.setProvince);
  const loadBrowser = useBroadcastStore((s) => s.loadBrowser);

  useEffect(() => {
    // Playback events belong to the shell, independent of this directory.
    void useBroadcastStore.getState().loadCloud();
  }, []);

  const provinceOptions = provinces.filter((province) => province.code !== 0);
  const cloudRegion = provinceCode === 0
    ? t("broadcast.provinceNational")
    : provinces.find((province) => province.code === provinceCode)?.name ?? t("broadcast.region");
  const listKey = tab === "cloud" ? `${tab}:${categoryId}:${provinceCode}` : `${tab}:${browserProvinceCode}`;
  const stations = { cloud: cloudStations, browser: browserStations, cctv: cctvStations, favorites }[tab];
  const loading = (tab === "cloud" && cloudLoading) || (tab === "browser" && browserLoading);
  const error = tab === "cloud" ? cloudError : tab === "browser" ? browserError : null;

  return (
    <div className="@container/broadcast flex h-full min-h-0 min-w-0 flex-col px-6 pb-3">
      <PageHeader
        className="px-0 pb-2.5 pt-3.5"
        title={t("nav.broadcast")}
        description={t("broadcast.pageSubtitle")}
        actions={
          <Segmented<BroadcastTab>
            label={t("nav.broadcast")}
            value={tab}
            onChange={setTab}
            options={[
              { value: "cloud", label: t("broadcast.tabCloud") },
              { value: "browser", label: t("broadcast.tabBrowser") },
              { value: "cctv", label: t("broadcast.tabCctv") },
              { value: "favorites", label: t("broadcast.tabFavorites") },
            ]}
          />
        }
      />

      {tab === "cloud" ? (
        <div className="flex shrink-0 flex-wrap items-center gap-2 border-t border-border/50 pt-2.5">
          <Select
            wrapperClassName="w-36"
            value={categoryId}
            aria-label={t("broadcast.category")}
            aria-describedby="broadcast-filter-scope"
            onChange={(event) => setCategory(Number(event.target.value))}
          >
            {categories.filter((category) => category.id !== 0 && category.name !== "全部" && category.name !== "全部分类").map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </Select>
          <Select
            wrapperClassName="w-36"
            value={provinceCode}
            aria-label={t("broadcast.region")}
            aria-describedby="broadcast-filter-scope"
            onChange={(event) => setProvince(Number(event.target.value))}
          >
            <option value={0}>{t("broadcast.provinceNational")}</option>
            {provinceOptions.map((province) => (
              <option key={province.code} value={province.code}>
                {province.name}
              </option>
            ))}
          </Select>
          <Button variant="outline" size="sm" loading={cloudLoading} icon={<RefreshCw />} onClick={() => void loadCloud(true)}>
            {cloudLoading ? t("broadcast.refreshing") : t("broadcast.refresh")}
          </Button>
          <span className="ml-auto text-xs tabular-nums text-muted-foreground">
            {cloudRegion} · {cloudLoading ? t("broadcast.loading") : t("broadcast.stationCount", { count: String(cloudStations.length) })}
          </span>
        </div>
      ) : null}

      {tab === "browser" ? (
        <div className="flex shrink-0 flex-wrap items-center gap-2 border-t border-border/50 pt-2.5">
          <Select
            wrapperClassName="w-36"
            value={browserProvinceCode}
            aria-label={t("broadcast.region")}
            aria-describedby="broadcast-filter-scope"
            onChange={(event) => void loadBrowser(Number(event.target.value))}
          >
            <option value={0}>{t("broadcast.provincePopular")}</option>
            {provinceOptions.map((province) => (
              <option key={province.code} value={province.code}>
                {province.name}
              </option>
            ))}
          </Select>
          <span className="ml-auto text-xs tabular-nums text-muted-foreground">
            {browserLoading ? t("broadcast.loading") : t("broadcast.stationCount", { count: String(browserStations.length) })}
          </span>
        </div>
      ) : null}

      {tab === "cloud" || tab === "browser" ? (
        <p id="broadcast-filter-scope" className="mt-1.5 shrink-0 text-2xs leading-relaxed text-muted-foreground">
          {t(tab === "cloud" ? "broadcast.cloudScope" : "broadcast.browserScope")}
        </p>
      ) : null}

      <section
        key={listKey}
        aria-label={t("broadcast.stationList")}
        aria-busy={loading}
        tabIndex={0}
        className="mt-2.5 min-h-0 flex-1 overflow-y-auto rounded-lg focus-visible:outline-2 focus-visible:outline-ring"
      >
        {error ? (
          <ErrorRow message={error} onRetry={() => void (tab === "cloud" ? loadCloud(true) : loadBrowser(browserProvinceCode))} />
        ) : loading && stations.length === 0 ? (
          <LoadingRow />
        ) : (
          <StationList stations={stations} emptyKey={tab === "favorites" ? "broadcast.emptyFavorites" : "broadcast.empty"} />
        )}
      </section>
    </div>
  );
}
