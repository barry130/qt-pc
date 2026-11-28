export const BROADCAST_CAPTION_UPDATE = "broadcast-caption-updated";
export const BROADCAST_CAPTION_REQUEST = "broadcast-caption-request";
export interface BroadcastCaptionSnapshot {
  revision: number;
  stationId: string | null;
  stationName: string | null;
  state: string;
  text: string;
}
