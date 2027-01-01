import { useCallback, useEffect, useRef, useState } from "react";
import { Compass, Ellipsis, FilePlus2, LockKeyhole, Pin, PinOff, Plus, Puzzle, RefreshCw, RotateCcw, Rss, Trash2, X } from "lucide-react";
import { useOfficialSiteUrl } from "@/hooks/useOfficialSiteUrl";
import { useTauriEvent } from "@/hooks/useTauriEvent";
import { useT } from "@/lib/i18n";
import { OFFICIAL_SOURCE_SETUP_PATH, officialSitePath } from "@/lib/official-site";
import { stripErrorUrls } from "@/lib/utils";
import * as ipc from "@/services/ipc";
import { engineInvoke } from "@/source-engine/client";
import {
  changePlugin, decryptPreview, discardPreview, discoverPlugins, getSourceState, installPlugin, isPluginLink,
  type MusicFreeItem, type MusicFreeSubscription, previewPlugin, revokedPlugin, saveRepositories, type CatalogEntry, type LineRef, type PluginAction,
  unlockPlugin, type LockedPreview, type PluginManifest, type PluginPreview, type PluginSlot, type SourceStateVo,
} from "@/source-scripts/source-update";
import { migrateLegacyPlugins, stopLegacyMigration } from "@/source-scripts/plugin-migration";
import { useSourceUpdateStore } from "@/stores/source-update";
import { useMusicSourceStore } from "@/stores/musicSource";
import { useSourceRegistryStore } from "@/stores/sourceRegistry";
import { toastError, toastSuccess } from "@/stores/toast";
import { ContextMenu, type ContextMenuItem } from "@/components/common/ContextMenu";
import { hasSourceLogo, SourceLogo } from "@/components/common/SourceLogo";
import { Badge, Button, ConfirmDialog, EmptyState, IconButton, Input, Modal, Select } from "@/components/ui";
import { SettingsGroup } from "../SettingsSurface";
import { PluginRoutes } from "./PluginRoutes";
import { linesOf, withExternalLines } from "@/source-scripts/plugin-routes";
import { SettingRow } from "../controls";
import { useNavigate } from "@tanstack/react-router";
import { clearPackageContinuation, usePackageContinuation } from "@/stores/packageContinuation";
import { usePlayerStore } from "@/stores/player";
import { useAuthStore } from "@/stores/auth";

const PROMPTED_CLIPBOARD_LINKS = new Set<string>();

function PluginLogo({ platform }: { platform: string }) {
  return hasSourceLogo(platform) ? <SourceLogo platform={platform} size={36} /> : (
    <span className="grid size-9 shrink-0 place-items-center rounded-lg bg-primary/10 text-primary" aria-hidden="true">
      <Puzzle className="size-4" />
    </span>
  );
}

function OnlineSourceChoice(): React.JSX.Element | null {
  const translate = useT();
  const localOnly = useMusicSourceStore((store) => store.activeSourceId === "local");
  const sources = useSourceRegistryStore((store) => store.sources);
  const available = sources.filter((source) => source.id !== "local");
  if (!localOnly || !available.length) return null;
  return (
    <SettingsGroup>
      <SettingRow title={translate("plugin.localMode")} description={translate("plugin.chooseSourceDesc")}>
        <Select
          aria-label={translate("plugin.chooseSource")}
          value=""
          onChange={(event) => {
            const selected = available.find((source) => source.id === event.target.value);
            if (selected) useMusicSourceStore.getState().setActiveSource(selected.id);
          }}
        >
          <option value="" disabled>{translate("plugin.chooseSource")}</option>
          {available.map((source) => <option key={source.id} value={source.id}>{source.name}</option>)}
        </Select>
      </SettingRow>
    </SettingsGroup>
  );
}

function ContinueAfterInstall() {
  const t = useT();
  const platforms = useSourceRegistryStore(state => state.sources);
  const navigate = useNavigate();
  const pending = usePackageContinuation((store) => store.pending);
  const source = useMusicSourceStore((store) => store.activeSourceId);
  const valid = useAuthStore(() => pending?.valid());
  const current = usePlayerStore(() => pending?.valid());
  const cancel = () => clearPackageContinuation(pending);
  if (!pending || !valid || !current) return null;
  const { request } = pending;
  const required = "track" in request ? request.track.platform : source;
  const ready = required !== "local" && platforms.some(item => item.id === required);
  return <div className="flex flex-wrap items-center gap-2 py-3">
    <Button size="sm" disabled={!ready} onClick={() => {
      cancel();
      if (!pending.valid()) return;
      if ("track" in request) void usePlayerStore.getState().play(request.track);
      else void navigate({ to: "/search", search: request });
    }}>{"track" in request ? t("plugin.playTrack", { name: request.track.title }) : t("plugin.continue", { name: request.q })}</Button>
    <Button size="sm" variant="ghost" onClick={cancel}>{t("plugin.cancel")}</Button>
    {!ready && <span className="text-xs text-muted-foreground">{t("plugin.needOnline")}</span>}
  </div>;
}

function Permissions({ preview, busy, onClose, onConfirm }: {
  preview: PluginPreview; busy: boolean; onClose: () => void; onConfirm: () => void;
}) {
  const t = useT();
  const { manifest: meta, sourceUrl, sha256, size } = preview;
  const external = meta.format === "lx" || meta.format === "musicfree";
  const kind = meta.format === "lx" ? "LX" : meta.format === "musicfree" ? "MusicFree" :
    t(meta.format === "script" ? "plugin.script" : "plugin.http");
  const data = meta.format === "http" ? Object.keys(meta.data ?? {}) :
    Object.entries(meta.features ?? {}).filter(([, enabled]) => enabled).map(([name]) => name);
  return (
    <Modal open title={meta.name + " · " + meta.versionName} description={t("plugin.permission")}
      size="wide" onClose={onClose} dismissible={!busy} footer={<>
        <Button variant="ghost" disabled={busy} onClick={onClose}>{t("plugin.cancel")}</Button>
        <Button variant="primary" disabled={busy} onClick={onConfirm}>{t("plugin.install")}</Button>
      </>}>
      <div className="space-y-3 break-words text-xs">
        {preview.recovery && <p className="text-destructive">{t("plugin.recoveryHint")}</p>}
        <div>{kind} · {meta.author || meta.id}{preview.encrypted && " · " + t("plugin.encrypted")}</div>
        {preview.installed && external && <p>{t("plugin.replaceScript")}</p>}
        {meta.format === "lx" && <p>{t("plugin.lxHint")}</p>}
        <ul className="list-disc space-y-1 pl-5">
          <li>{t(external ? "plugin.scriptSandbox" : "plugin.network")}</li>
          {meta.format === "script" && meta.permissions.includes("account") && <li>{t("plugin.accountGrant")}</li>}
          {meta.format === "http" && <li>{t("plugin.domains")} · {meta.domains.join(", ")}</li>}
        </ul>
        {!!data.length && <div>{t("plugin.dataTypes")} · {data.join(" · ")}</div>}
        <div>{t("plugin.own")} · {meta.lines.map(line => line.targetPlatform || line.name).join(" · ") || "—"}</div>
        {Array.isArray(meta.notes) && <p>{meta.notes.filter(item => typeof item === "string").join(" · ")}</p>}
        <div className="break-all text-muted-foreground">{t("plugin.source")} · {sourceUrl ? new URL(sourceUrl).origin : t("plugin.file")}</div>
        <div className="break-all text-muted-foreground">{Math.ceil(size / 1024)} KiB · SHA-256 {sha256}</div>
      </div>
    </Modal>
  );
}

export function PluginCenter(): React.JSX.Element {
  const pending = usePackageContinuation((store) => store.pending);
  const cleanup = useRef<number | undefined>(undefined);
  useEffect(() => {
    window.clearTimeout(cleanup.current);
    return () => {
      if (!pending) return;
      cleanup.current = window.setTimeout(() => clearPackageContinuation(pending), 0);
    };
  }, [pending]);
  const t = useT();
  const siteUrl = useOfficialSiteUrl();
  const { local, entries, offers, errors, setCatalog, setLocal, migration, failedPlatforms } = useSourceUpdateStore();
  const remaining = local?.legacyPending?.length ?? 0;
  const [stopRevision, setStopRevision] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [url, setUrl] = useState("");
  const [repo, setRepo] = useState("");
  const [openedFeed, setOpenedFeed] = useState<MusicFreeSubscription | null>(null);
  const [feeds, setFeeds] = useState<MusicFreeSubscription[]>([]);
  const [clipTip, setClipTip] = useState<string | null>(null);
  const [preview, setPreview] = useState<PluginPreview | null>(null);
  const [unlock, setUnlock] = useState<LockedPreview | { id: string; revision: number } | null>(null);
  const [code, setCode] = useState("");
  const [confirm, setConfirm] = useState<{ slot: PluginSlot; action: "rollback" | "uninstall"; revision: number } | null>(null);
  const [settings, setSettings] = useState<{ state: SourceStateVo; manifest: PluginManifest; defaults: LineRef[] } | null>(null);
  const [error, setError] = useState("");
  const [menu, setMenu] = useState<{ id: string; x: number; y: number } | null>(null);
  const closeMenu = useCallback(() => setMenu(null), []);
  const request = useRef(0);
  const refresh = useCallback(async (catalog: boolean) => {
    try {
      const state = await getSourceState();
      setLocal(state);
      if (!catalog) return;
      const token = ++request.current;
      setRefreshing(true);
      try {
        const result = await discoverPlugins(state);
        if (request.current === token) {
          setLocal(result.local);
          setCatalog(result.local.revision, result.entries, result.errors);
          setFeeds(result.subscriptions ?? []);
          setOpenedFeed(current => result.subscriptions?.some(feed => feed.repository === current?.repository) ? null : current);
        }
      } finally { if (request.current === token) setRefreshing(false); }
    } catch (reason) { setError(stripErrorUrls(String(reason))); }
  }, [setCatalog, setLocal]);
  useEffect(() => { void refresh(true); }, [refresh]);
  useTauriEvent(ipc.SOURCE_PLUGINS_CHANGED_EVENT, () => void refresh(false));

  const clipboardBusy = busy || !!unlock || !!confirm || !!settings || !!menu || stopRevision !== null;
  useEffect(() => {
    let disposed = false;
    const checkClipboard = (): void => {
      if (disposed || clipboardBusy || preview || clipTip !== null) return;
      void (async () => {
        // try 成功路径赋值、catch 直接 return：两条路径都不需要声明处的初值
        let text: string;
        try {
          text = await navigator.clipboard.readText();
        } catch {
          return; // 读不到（未聚焦/权限）就当没有
        }
        const link = text.trim();
        if (
          disposed ||
          clipboardBusy ||
          preview ||
          clipTip !== null ||
          !isPluginLink(link) || !/\.qtplugin(?:[?#]|$)/i.test(link) ||
          PROMPTED_CLIPBOARD_LINKS.has(link)
        ) {
          return;
        }
        PROMPTED_CLIPBOARD_LINKS.add(link);
        if (!disposed) setClipTip(link);
      })();
    };
    checkClipboard();
    window.addEventListener("focus", checkClipboard);
    return () => {
      disposed = true;
      window.removeEventListener("focus", checkClipboard);
    };
  }, [clipboardBusy, preview, clipTip]);

  const run = async (action: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setError("");
    try { await action(); }
    catch (reason) {
      const message = stripErrorUrls(String(reason));
      setError(message);
      toastError(message);
      await refresh(false);
    } finally { setBusy(false); }
  };
  const review = async (item: PluginPreview) => {
    const result = await engineInvoke("validatePluginManifest", { manifest: item.manifest });
    if (!result?.ok) {
      await discardPreview(item.token);
      throw new Error(t("plugin.verify"));
    }
    setPreview(item);
  };
  const stage = (source: CatalogEntry | MusicFreeItem | string | null) => void run(async () => {
    const item = await previewPlugin(source);
    if (!item) {
      if (pending) clearPackageContinuation(pending);
      return;
    }
    if ("pending" in item && item.pending === "subscription") {
      setOpenedFeed(item);
      setUrl("");
      return;
    }
    if ("pending" in item) setUnlock(item);
    else await review(item);
  });
  const unlockCurrent = () => void run(async () => {
    if (!unlock || !code.trim()) return;
    const secret = code.trim();
    setCode("");
    if ("pending" in unlock) {
      const item = await decryptPreview(unlock, secret);
      setUnlock(null);
      await review(item);
    } else {
      await unlockPlugin(unlock.id, unlock.revision, secret);
      setUnlock(null);
      await refresh(false);
      toastSuccess(t("plugin.changed"));
    }
  });
  const closeUnlock = () => {
    if (unlock && "pending" in unlock) void discardPreview(unlock.token);
    setUnlock(null);
    setCode("");
    setError("");
    if (pending) clearPackageContinuation(pending);
  };
  const apply = (slot: PluginSlot, action: PluginAction, revision: number) => void run(async () => {
    await changePlugin(slot.manifest.id, action, revision);
    setConfirm(null);
    await refresh(false);
    toastSuccess(t("plugin.changed"));
  });
  const configure = (state: SourceStateVo, manifest: PluginManifest) => void run(async () => {
    const result = await engineInvoke("defaultPluginRoutes", { platform: manifest.platform });
    if (!Array.isArray(result?.fallback)) throw new Error(t("plugin.verify"));
    setSettings({ state, manifest: withExternalLines(state, manifest), defaults: result.fallback as LineRef[] });
  });
  const repositories = (state: SourceStateVo, next: string[]) => void run(async () => {
    await saveRepositories(next, state.revision);
    setRepo("");
    await refresh(true);
  });
  const subscription = (feed: MusicFreeSubscription, temporary = false) => {
    const address = feed.repository;
    return (
      <section key={address ?? "file"} className="space-y-2">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="mr-auto text-sm font-medium">
            MusicFree · {address ? new URL(address).hostname : t("plugin.file")} ({feed.plugins.length})
          </h3>
          {temporary && local && address && !local.repositories.includes(address) &&
            <Button disabled={busy} onClick={() => repositories(local, [...local.repositories, address])}>
              {t("plugin.addRepo")}
            </Button>}
          {temporary && <IconButton disabled={busy} label={t("plugin.cancel")} onClick={() => setOpenedFeed(null)}><X /></IconButton>}
        </div>
        <div className="grid grid-cols-1 gap-2 lg:grid-cols-2">
          {feed.plugins.map(item => {
            const installed = local?.plugins.find(slot => slot.manifest.format === "musicfree" &&
              (item.sha256 ? slot.sha256 === item.sha256 : slot.sourceUrl === item.url &&
                !!item.versionName && slot.manifest.versionName === item.versionName));
            return (
              <div key={item.url} className="flex items-center gap-2 rounded-xl border border-border/60 p-3">
                <div className="min-w-0 flex-1">
                  <h4 className="truncate font-medium">{item.name}{item.versionName && " · " + item.versionName}</h4>
                  <div className="truncate text-muted-foreground">{new URL(item.url).hostname}</div>
                </div>
                <Button variant="outline" disabled={busy || !!installed} onClick={() => stage(item)}>
                  {t(installed ? "plugin.installed" : "plugin.preview")}
                </Button>
              </div>
            );
          })}
        </div>
      </section>
    );
  };
  const savedFeeds = feeds.filter(feed => feed.repository && local?.repositories.includes(feed.repository)
    && feed.repository !== openedFeed?.repository);
  const available = entries.filter(entry => !local?.plugins.some(slot => slot.manifest.platform === entry.platform &&
    (slot.manifest.versionCode >= entry.versionCode || slot.pinned || offers.some(offer => offer.sha256 === entry.sha256))));
  const remove = confirm?.action === "uninstall";
  const waiting = remaining > 0 && migration !== "running";
  const missing = waiting && !refreshing && !errors.length && !entries.some(item =>
    item.repository === null && item.format === "script" && local?.legacyPending?.includes(item.platform));

  return (
    <div className="@container/plugins max-w-4xl space-y-4 text-xs">
      {local?.legacyDetected && <section className="space-y-2 rounded-lg bg-primary/10 p-3">
        {remaining > 0 && <p role="status">{t(migration === "running" ? "plugin.migrating" : "plugin.legacy", { count: remaining })}</p>}
        {waiting && errors.map((message, index) => <p key={index}>{message}</p>)}
        {waiting && failedPlatforms.length > 0 && <p>{t("plugin.legacyFailed", { names: failedPlatforms.map(id =>
          entries.find(item => item.platform === id && item.repository === null)?.name ?? id).join("、") })}</p>}
        {missing && !failedPlatforms.length && <p>{t("plugin.legacyEmpty")}</p>}
        {local.legacyCustom && <p>{t("plugin.customLegacy")}</p>}
        <div className="flex flex-wrap gap-2">
          {remaining > 0 && <Button disabled={busy || migration === "running"} onClick={() => void run(migrateLegacyPlugins)}>
            {t("plugin.retryLegacy")}
          </Button>}
          <Button variant="ghost" disabled={busy} onClick={() => remaining > 0 ? setStopRevision(local.revision) :
            void run(() => stopLegacyMigration(local.revision))}>
            {t(remaining > 0 ? "plugin.stopLegacy" : "plugin.dismissLegacy")}
          </Button>
        </div>
      </section>}
      {stopRevision !== null && <ConfirmDialog open title={t("plugin.stopLegacy")} description={t("plugin.stopLegacyHint")}
        confirmText={t("plugin.stopLegacy")} busy={busy} onCancel={() => setStopRevision(null)}
        onConfirm={() => void run(async () => {
          setStopRevision(null);
          await stopLegacyMigration(stopRevision);
        })} />}
      <ContinueAfterInstall />
      <OnlineSourceChoice />
      <SettingsGroup title={t("plugin.import")} icon={FilePlus2}
        action={siteUrl ? <Button variant="link" onClick={() => {
          void ipc.openExternalUrl(officialSitePath(siteUrl, OFFICIAL_SOURCE_SETUP_PATH)).catch(() => undefined);
        }}>{t("plugin.manual")}</Button> : undefined}>
        <div className="space-y-2.5 py-4">
          <form className="flex flex-wrap items-center gap-2" onSubmit={event => {
            event.preventDefault();
            if (!busy && url.trim()) stage(url);
          }}>
            <Input value={url} aria-label={t("plugin.link")} placeholder="https://…"
              className="min-w-0 flex-1 basis-40" onChange={event => setUrl(event.target.value)} />
            <Button type="submit" disabled={busy || !url.trim()} variant="primary">{t("plugin.preview")}</Button>
            <Button disabled={busy} icon={<FilePlus2 className="size-4" aria-hidden="true" />} onClick={() => stage(null)}>{t("plugin.local")}</Button>
          </form>
          <p className="leading-relaxed text-muted-foreground">{t("plugin.formats")}</p>
        </div>
      </SettingsGroup>
      {openedFeed && subscription(openedFeed, true)}
      {clipTip && !preview && !unlock && <div className="flex items-center gap-2">
        <span className="min-w-0 flex-1 wrap-anywhere">{t("plugin.clipboard")} · {new URL(clipTip).hostname}</span>
        <Button disabled={busy} onClick={() => { setUrl(clipTip); stage(clipTip); setClipTip(null); }}>{t("plugin.preview")}</Button>
        <IconButton label={t("plugin.cancel")} onClick={() => setClipTip(null)}><X /></IconButton>
      </div>}
      {error && !unlock && <p role="alert" className="text-destructive">{error}</p>}
      <SettingsGroup title={t("plugin.installed")} icon={Puzzle}>
        {local && !local.plugins.length && <EmptyState variant="block" size="sm" icon={Puzzle}
          title={t("plugin.empty")} description={t("plugin.emptyHint")} />}
        {!!local?.plugins.length && (
          <ul className="divide-y divide-border/65">
            {local.plugins.map(slot => {
              const meta = slot.manifest;
              const revoked = revokedPlugin(local, meta);
              const offer = offers.find(item => item.id === meta.id);
              const count = linesOf(withExternalLines(local, meta), local.routes[meta.platform] ?? {}, local.platform).length;
              const status = revoked ? "revoked" : slot.locked ? "locked" : slot.enabled ? "enabled" : "disabled";
              const openedMenu = menu?.id === meta.id ? menu : null;
              const openConfirm = (action: "rollback" | "uninstall") => setConfirm({ slot, revision: local.revision, action });
              const actions: ContextMenuItem[] = [];
              if (openedMenu) {
                if (slot.encrypted && !slot.locked) actions.push({
                  key: "lock", label: t("plugin.lock"), icon: LockKeyhole, onSelect: () => apply(slot, "lock", local.revision),
                });
                actions.push({
                  key: "pin", label: t(slot.pinned ? "plugin.unpin" : "plugin.pin"), icon: slot.pinned ? PinOff : Pin,
                  onSelect: () => apply(slot, slot.pinned ? "unpin" : "pin", local.revision),
                });
                if (slot.previous) actions.push({
                  key: "rollback", label: t("plugin.rollback", { version: slot.previous.manifest.versionName }),
                  icon: RotateCcw, onSelect: () => openConfirm("rollback"),
                });
                actions.push({
                  key: "uninstall", label: t("plugin.uninstall"), icon: Trash2,
                  danger: true, separatorBefore: true, onSelect: () => openConfirm("uninstall"),
                });
              }
              return (
                <li key={meta.id} className="flex flex-wrap items-center gap-x-4 gap-y-2.5 py-3.5">
                  <div className="flex min-w-0 flex-1 basis-52 items-start gap-3">
                    <PluginLogo platform={meta.platform} />
                    <div className="min-w-0 flex-1 space-y-1.5">
                      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5">
                        <h3 className="min-w-0 break-words text-sm font-semibold">{meta.name}</h3>
                        <Badge tone={revoked ? "danger" : slot.locked ? "primary" : slot.enabled ? "success" : "outline"}>
                          {t(`plugin.${status}`)}
                        </Badge>
                        {slot.pinned && <Badge tone="outline" icon={<Pin className="size-2.5" aria-hidden="true" />}>
                          {t("plugin.pinned")}
                        </Badge>}
                      </div>
                      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-muted-foreground">
                        <span className="min-w-0 break-words tabular-nums">{t("plugin.version")} {meta.versionName}</span>
                        {!slot.locked && <span>{t("plugin.routeCount", { count })}</span>}
                        {slot.encrypted && <span>{t("plugin.encrypted")}</span>}
                        {meta.format === "lx" && <span className="min-w-0 break-words">LX · {meta.lines.map(line => line.targetPlatform).join(" / ")}</span>}
                        {meta.format === "musicfree" && <span>MusicFree</span>}
                      </div>
                      {meta.format === "lx" && <p className="leading-relaxed text-muted-foreground">{t("plugin.lxHint")}</p>}
                      {slot.error && <p className="break-words text-destructive">{stripErrorUrls(slot.error)}</p>}
                    </div>
                  </div>
                  <div className="ml-auto flex max-w-full flex-wrap items-center justify-end gap-1.5">
                    {offer && <Button variant="primary" disabled={busy} onClick={() => stage(offer)}
                      className="h-auto min-h-8 max-w-full whitespace-normal break-all py-1.5 text-left">
                      {t(revoked ? "plugin.recover" : "plugin.update", { version: offer.versionName })}
                    </Button>}
                    {slot.locked && <Button variant="primary" disabled={busy || revoked} onClick={() => {
                      setError("");
                      if (slot.managed && meta.format === "script") {
                        void run(async () => {
                          await unlockPlugin(meta.id, local.revision, "");
                          await refresh(false);
                          toastSuccess(t("plugin.changed"));
                        });
                      } else {
                        setUnlock({ id: meta.id, revision: local.revision });
                      }
                    }}>{t("plugin.unlock")}</Button>}
                    {!slot.locked && meta.format !== "lx" && <Button disabled={busy} onClick={() => configure(local, meta)}>
                      {t("plugin.configure")}
                    </Button>}
                    {(!slot.locked || slot.enabled) && <Button variant="ghost" disabled={busy || revoked}
                      onClick={() => apply(slot, slot.enabled ? "disable" : "enable", local.revision)}>
                      {t(slot.enabled ? "plugin.disable" : "plugin.enable")}
                    </Button>}
                    <Button variant="ghost" className="w-8 px-0" disabled={busy} aria-haspopup="menu" aria-expanded={!!openedMenu}
                      aria-label={t("plugin.moreFor", { name: meta.name })} title={t("plugin.more")}
                      onMouseDown={event => { if (openedMenu) event.stopPropagation(); }}
                      onClick={event => {
                        event.currentTarget.focus({ preventScroll: true });
                        const rect = event.currentTarget.getBoundingClientRect();
                        setMenu(openedMenu ? null : { id: meta.id, x: rect.right - 180, y: rect.bottom + 4 });
                      }}>
                      <Ellipsis className="size-4" aria-hidden="true" />
                    </Button>
                    {openedMenu && <ContextMenu x={openedMenu.x} y={openedMenu.y} items={actions} onClose={closeMenu} />}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </SettingsGroup>
      <SettingsGroup title={t("plugin.discover")} icon={Compass} action={
        <Button variant="ghost" disabled={busy} loading={refreshing} icon={<RefreshCw className="size-3.5" aria-hidden="true" />}
          onClick={() => void refresh(true)}>{t("plugin.refresh")}</Button>
      }>
        <div className="space-y-3 py-3.5">
          {entries.some(item => item.offline) && <p className="text-muted-foreground">{t("plugin.offlineHint")}</p>}
          {!waiting && errors.map((message, index) => <p key={index} className="text-muted-foreground">{message}</p>)}
          {savedFeeds.map(feed => subscription(feed))}
          {!refreshing && !available.length && !savedFeeds.length && !errors.length &&
            <p className="py-2 text-sm text-muted-foreground">{t("plugin.noResults")}</p>}
          {!!available.length && <div className="grid gap-x-5 gap-y-1 @min-[38rem]/plugins:grid-cols-2">
            {available.map(entry => (
              <div key={entry.sha256} className="flex min-w-0 flex-wrap items-center gap-3 py-2">
                <div className="flex min-w-0 flex-1 basis-28 items-center gap-2.5">
                  <PluginLogo platform={entry.platform} />
                  <div className="min-w-0">
                    <h3 className="truncate text-sm font-medium" title={entry.name}>{entry.name}</h3>
                    <p className="truncate text-muted-foreground" title={entry.versionName}>
                      {entry.versionName} · {entry.repository ? new URL(entry.repository).hostname : t(entry.offline ? "plugin.offline" : "plugin.official")}
                    </p>
                  </div>
                </div>
                <Button className="ml-auto" variant="outline" disabled={busy} onClick={() => stage(entry)}>{t("plugin.preview")}</Button>
              </div>
            ))}
          </div>}
        </div>
      </SettingsGroup>
      <SettingsGroup title={t("plugin.catalog")} icon={Rss}>
        <div className="space-y-3 py-4">
          {local?.repositories.map(address => <div key={address} className="flex items-center gap-2 rounded-lg bg-background/60 px-2.5 py-1.5">
            <Rss className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
            <span title={address} className="min-w-0 flex-1 truncate">{address}</span>
            <IconButton disabled={busy} label={t("plugin.remove")} onClick={() =>
              repositories(local, local.repositories.filter(item => item !== address))}><X /></IconButton>
          </div>)}
          <form className="flex flex-wrap items-center gap-2" onSubmit={event => {
            event.preventDefault();
            if (local && !busy && repo.trim()) repositories(local, [...local.repositories, repo.trim()]);
          }}>
            <Input aria-label={t("plugin.catalog")} value={repo} placeholder="https://…/plugins.json"
              className="min-w-0 flex-1 basis-32" onChange={event => setRepo(event.target.value)} />
            <Button type="submit" disabled={!local || busy || !repo.trim()}
              icon={<Plus className="size-4" aria-hidden="true" />}>{t("plugin.addRepo")}</Button>
          </form>
        </div>
      </SettingsGroup>
      {unlock && <Modal open title={t("plugin.unlock")} description={t("plugin.unlockHint")}
        onClose={closeUnlock} dismissible={!busy} footer={<>
          <Button variant="ghost" disabled={busy} onClick={closeUnlock}>{t("plugin.cancel")}</Button>
          <Button variant="primary" disabled={busy || !code.trim()} onClick={unlockCurrent}>{t("plugin.unlock")}</Button>
        </>}>
        <Input type="password" autoComplete="off" maxLength={80} value={code} disabled={busy}
          aria-label={t("plugin.unlockCode")} placeholder={t("plugin.unlockCode")}
          onChange={event => setCode(event.target.value)}
          onKeyDown={event => { if (event.key === "Enter" && !event.nativeEvent.isComposing) unlockCurrent(); }} />
        {error && <p role="alert" className="mt-2 text-destructive">{error}</p>}
      </Modal>}
      {preview && <Permissions preview={preview} busy={busy} onClose={() => {
        void discardPreview(preview.token);
        setPreview(null);
        if (pending) clearPackageContinuation(pending);
      }}
        onConfirm={() => void run(async () => {
          await installPlugin(preview.token);
          setPreview(null);
          setUrl("");
          await refresh(false);
          toastSuccess(t("plugin.installedOk", { name: preview.manifest.name, version: preview.manifest.versionName }));
        })} />}
      {settings && <PluginRoutes {...settings} onClose={() => setSettings(null)} onSaved={() => {
        setSettings(null);
        void refresh(false);
        toastSuccess(t("plugin.changed"));
      }} />}
      {confirm && <ConfirmDialog open tone={remove ? "danger" : undefined}
        title={remove ? t("plugin.uninstallTitle", { name: confirm.slot.manifest.name }) :
          t("plugin.rollback", { version: confirm.slot.previous?.manifest.versionName ?? "" })}
        description={t(remove ? "plugin.uninstallHint" : "plugin.rollbackHint")}
        confirmText={t(remove ? "plugin.uninstall" : "plugin.save")} busy={busy}
        onConfirm={() => apply(confirm.slot, confirm.action, confirm.revision)} onCancel={() => setConfirm(null)} />}
    </div>
  );
}
