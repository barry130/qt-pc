import { useEffect, useReducer } from "react";
import { isSessionValid, sessionValidForMs, useAuthStore } from "@/stores/auth";
import type { AuthSession } from "@/types";

export function useRecommendationSession(): AuthSession | null {
  const session = useAuthStore((state) => state.session);
  const [, refresh] = useReducer((revision: number) => revision + 1, 0);
  const validSession = isSessionValid(session) ? session : null;
  useEffect(() => {
    if (!validSession) return;
    let timer: number;
    const check = (): void => {
      window.clearTimeout(timer);
      const remaining = sessionValidForMs(validSession);
      if (remaining > 0) timer = window.setTimeout(check, Math.min(remaining, 2_147_483_647));
      else refresh();
    };
    check();
    window.addEventListener("focus", check);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("focus", check);
    };
  }, [validSession]);
  return validSession;
}
