import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

export interface RecognitionProgress {
  requestId: string;
  phase: "matching" | "retrying";
}

export const onRecognitionProgress = (callback: (progress: RecognitionProgress) => void) =>
  listen<RecognitionProgress>("recognition-progress", (event) => callback(event.payload));

export interface RecognizedSong {
  title: string;
  artist: string;
  album: string;
  coverUrl: string;
  url: string;
  isrc: string;
  offsetSeconds: number | null;
}

export class PlaybackAudioUnavailableError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "PlaybackAudioUnavailableError";
  }
}

/** Native capture owns the microphone; PCM stays out of the WebView and network. */
export async function recognizeSong(requestId: string, source: "mic" | "playback" = "mic"): Promise<RecognizedSong | null> {
  try {
    return await invoke("recognize_song", { requestId, source, samples: null });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const unavailablePrefix = "PLAYBACK_AUDIO_UNAVAILABLE:";
    if (message.startsWith(unavailablePrefix)) {
      throw new PlaybackAudioUnavailableError(message.slice(unavailablePrefix.length), { cause: error });
    }
    throw new Error(message, { cause: error });
  }
}

export const cancelRecognition = (requestId: string): Promise<void> =>
  invoke("recognition_cancel", { requestId });
