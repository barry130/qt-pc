import { useRef, useState } from "react";
import { Button, ConfirmDialog } from "@/components/ui";
import { useT } from "@/lib/i18n";
import { stripErrorUrls } from "@/lib/utils";
import { likeSessionEpoch } from "@/services/ipc";
import { engineInvoke } from "@/source-engine/client";
import { syncPluginRoutes, type PlatformRoutes, type RouteSession } from "@/source-scripts/source-update";
import { useAuthStore, profileUid } from "@/stores/auth";

function currentUser() {
  const auth = useAuthStore.getState();
  return auth.session && !auth.loading ? profileUid(auth.profile) : "";
}

interface PendingUpload {
  session: RouteSession;
  version: number;
  route: PlatformRoutes;
  draft: PlatformRoutes;
}

export interface CloudBaseline {
  uid: string;
  platform: string;
  version: number;
}

export function PluginRouteSync({ platform, name, revision, draft, baseline, onBaseline, onRead, busy, onBusy }: {
  platform: string;
  name: string;
  revision: number;
  draft: PlatformRoutes;
  baseline: CloudBaseline | null;
  onBaseline: (next: CloudBaseline) => void;
  onRead: (next: PlatformRoutes) => void;
  busy: boolean;
  onBusy: (value: boolean) => void;
}) {
  const t = useT();
  const [pending, setPending] = useState<PendingUpload | null>(null);
  const [feedback, setFeedback] = useState("");
  const [error, setError] = useState("");
  const running = useRef(false);

  function verify(session: RouteSession) {
    if (!session.uid || currentUser() !== session.uid) throw new Error(t("plugin.cloudSession"));
  }

  async function perform(action: "read" | "prepare" | "upload") {
    if (running.current || busy) return;
    running.current = true;
    onBusy(true);
    setError("");
    setFeedback("");
    try {
      if (action === "upload") {
        if (!pending || pending.draft !== draft) throw new Error(t("plugin.cloudStale"));
        verify(pending.session);
        const saved = await syncPluginRoutes(pending.session, { revision: pending.version, route: pending.route });
        verify(pending.session);
        if (saved.schema !== 1 || saved.revision !== pending.version + 1) throw new Error(t("plugin.verify"));
        onBaseline({ uid: pending.session.uid, platform, version: saved.revision });
        setFeedback(t("plugin.cloudDone"));
        return;
      }
      const uid = currentUser();
      if (!uid) throw new Error(t("plugin.cloudSession"));
      const session = { platform, revision, uid, sessionEpoch: await likeSessionEpoch() };
      verify(session);
      const cloud = await syncPluginRoutes(session);
      verify(session);
      const version = cloud.revision;
      if (cloud.schema !== 1 || !Number.isSafeInteger(version) || version < 0 || !cloud.routes) {
        throw new Error(t("plugin.verify"));
      }
      const incoming = cloud.routes[platform];
      if (action === "read" && !incoming) {
        onBaseline({ uid, platform, version });
        setFeedback(t("plugin.cloudEmpty"));
        return;
      }
      if (action === "prepare" && baseline &&
          (baseline.uid !== uid || baseline.platform !== platform || baseline.version !== version)) {
        throw new Error(t("plugin.cloudStale"));
      }
      const result = await engineInvoke(action === "read" ? "mergePublicRoutes" : "publicRoutes", {
        routes: { [platform]: draft },
        ...(action === "read" ? { incoming: { [platform]: incoming } } : {}),
      });
      const next = (result?.routes as Record<string, PlatformRoutes> | undefined)?.[platform];
      if (!next || typeof next !== "object" || Array.isArray(next)) throw new Error(t("plugin.verify"));
      if (action === "prepare") {
        verify(session);
        onBaseline({ uid, platform, version });
        setPending({ session, version, route: next, draft });
        return;
      }
      const checked = await engineInvoke("validatePluginRoute", { route: next });
      verify(session);
      if (!checked?.ok) throw new Error(t("plugin.verify"));
      onBaseline({ uid, platform, version });
      onRead(next);
      setFeedback(t("plugin.cloudLoaded"));
    } catch (reason) {
      setError(stripErrorUrls(String(reason)));
    } finally {
      if (action === "upload") setPending(null);
      onBusy(false);
      running.current = false;
    }
  }

  return (
    <div className="space-y-2 border-t border-border pt-3">
      <p className="text-muted-foreground">{t("plugin.cloudHint")}</p>
      <div className="flex flex-wrap gap-2">
        <Button variant="ghost" disabled={busy} onClick={() => void perform("read")}>{t("plugin.cloudRead")}</Button>
        <Button variant="ghost" disabled={busy} onClick={() => void perform("prepare")}>{t("plugin.cloudUpload")}</Button>
      </div>
      {feedback && <p role="status">{feedback}</p>}
      {error && <p role="alert" className="text-destructive">{error}</p>}
      {pending && <ConfirmDialog open busy={busy} title={t("plugin.cloudUpload")}
        description={t("plugin.cloudConfirm", { name })} confirmText={t("plugin.cloudUpload")}
        onCancel={() => setPending(null)} onConfirm={() => perform("upload")} />}
    </div>
  );
}
