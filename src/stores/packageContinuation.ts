import { create } from "zustand";
import type { SearchType } from "@/lib/search-params";
import type { Track } from "@/types";
import { useAuthStore } from "@/stores/auth";
import { capturePauseGeneration, capturePlayActionGeneration } from "@/stores/player";

type Request = { track: Track } | { q: string; type: SearchType };
export function packageContinuation(request: Request) {
  const session = useAuthStore.getState().session;
  const play = capturePlayActionGeneration();
  const pause = capturePauseGeneration();
  return { request, valid: () => session === useAuthStore.getState().session &&
    play === capturePlayActionGeneration() && pause === capturePauseGeneration() };
}
export const usePackageContinuation = create<{ pending: ReturnType<typeof packageContinuation> | null }>(() => ({ pending: null }));

export function clearPackageContinuation(expected: ReturnType<typeof packageContinuation> | null) {
  if (expected && usePackageContinuation.getState().pending === expected) usePackageContinuation.setState({ pending: null });
}
