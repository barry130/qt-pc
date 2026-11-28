import { useNavigate } from "@tanstack/react-router";
import { Mic } from "lucide-react";
import { IconButton } from "@/components/common/IconButton";
import { useT } from "@/lib/i18n";

export function SongRecognitionButton(): React.JSX.Element {
  const navigate = useNavigate();
  const t = useT();
  return (
    <IconButton label={t("recognition.title")} size="md" hover="secondary"
      onClick={() => void navigate({ to: "/recognition" })}>
      <Mic aria-hidden />
    </IconButton>
  );
}
