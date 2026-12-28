import { useState } from "react";
import { useLocation, useNavigate } from "@tanstack/react-router";
import { ArrowDownCircle, X } from "lucide-react";
import { useSourceUpdateStore } from "@/stores/source-update";
import { Button, IconButton, Modal } from "@/components/ui";
import { useT } from "@/lib/i18n";

export function SourceUpdatePrompt(): React.JSX.Element | null {
  const navigate = useNavigate();
  const path = useLocation({ select: location => location.pathname });
  const offers = useSourceUpdateStore(state => state.offers);
  const [dismissed, setDismissed] = useState(false);
  const t = useT();
  if (!offers.length || dismissed || path.startsWith("/settings/")) return null;
  return (
    <Modal open onClose={() => setDismissed(true)} size="sm" bodyClassName="p-4">
      <div className="flex items-start gap-3">
        <ArrowDownCircle className="mt-0.5 h-4 w-4 text-primary" />
        <div className="min-w-0 flex-1">
          <div className="text-sm font-medium">{t("plugin.updates", { count: offers.length })}</div>
          <div className="mt-2 text-xs text-muted-foreground">{offers.map(item => item.name).join(" · ")}</div>
        </div>
        <IconButton label={t("plugin.later")} onClick={() => setDismissed(true)}><X /></IconButton>
      </div>
      <div className="mt-3 flex justify-end gap-2">
        <Button variant="ghost" onClick={() => setDismissed(true)}>{t("plugin.later")}</Button>
        <Button onClick={() => {
          setDismissed(true);
          void navigate({ to: "/settings/$section", params: { section: "source-package" } });
        }}>{t("plugin.review")}</Button>
      </div>
    </Modal>
  );
}
