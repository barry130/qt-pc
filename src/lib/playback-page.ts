/** A playback route describes the active session, never starts one. */
export function playbackPage(fm: boolean, broadcast: boolean): "/playing" | "/radio/playing" | "/broadcast/playing" {
  return broadcast ? "/broadcast/playing" : fm ? "/radio/playing" : "/playing";
}

export function isPlaybackPage(path: string): boolean {
  return path === "/playing" || path === "/radio/playing" || path === "/broadcast/playing";
}
