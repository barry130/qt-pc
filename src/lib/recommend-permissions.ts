import { hasPermission, isSessionValid, useAuthStore } from "@/stores/auth";
import type { AuthSession } from "@/types";

export function canShowServerRecommendations(
  styleAnalysisEnabled = true,
  session: AuthSession | null = useAuthStore.getState().session,
): boolean {
  return styleAnalysisEnabled && isSessionValid(session);
}

export function canReadServerRecommendations(
  session: AuthSession | null,
  _profile: Record<string, unknown> | null,
  styleAnalysisEnabled = true,
): boolean {
  return canShowServerRecommendations(styleAnalysisEnabled, session);
}

export function canWriteServerRecommendations(session: AuthSession | null, profile: Record<string, unknown> | null): boolean {
  return isSessionValid(session) && hasPermission(profile, "user:qt:recommend:write");
}
