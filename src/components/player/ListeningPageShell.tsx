import { useNavigate, useRouter } from "@tanstack/react-router";
import { ChevronDown } from "lucide-react";
import { Button } from "@/components/ui";
import { WindowControls } from "@/components/WindowControls";
import { useT } from "@/lib/i18n";

export function ListeningPageShell(props: {
  title: string;
  browse: "/radio" | "/broadcast";
  children: React.ReactNode;
}): React.JSX.Element {
  const t = useT();
  const navigate = useNavigate();
  const router = useRouter();
  return (
    <div className="@container flex h-full flex-col bg-background/72 backdrop-blur-xl codex:bg-background codex:backdrop-blur-none">
      <header className="flex shrink-0 items-center gap-3 border-b border-border/50 bg-card/30 px-6 py-2.5 backdrop-blur-md codex:border-border/60 codex:bg-transparent codex:backdrop-blur-none" data-tauri-drag-region>
        <Button variant="ghost" icon={<ChevronDown />} onClick={() => {
          if (router.history.canGoBack()) router.history.back();
          else void navigate({ to: props.browse });
        }}>{t("listening.back")}</Button>
        <h1 className="flex-1 text-sm font-semibold">{props.title}</h1>
        <Button variant="ghost" onClick={() => void navigate({ to: props.browse })}>
          {t(props.browse === "/radio" ? "listening.settings" : "listening.browse")}
        </Button>
        <WindowControls variant="floating" closeLabel={t("listening.close")} />
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5">{props.children}</div>
    </div>
  );
}
