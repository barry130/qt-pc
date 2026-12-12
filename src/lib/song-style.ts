import { EQ_PRESETS } from "@/lib/fx";
import { DISCOGS_GENRES } from "@/lib/discogs-genres";
import { t, type MessageKey } from "@/lib/i18n";
import type { StyleAnalysisResultPayload, TrackStyleRow } from "@/services/ipc";
import type { Track } from "@/types";

export type SongStyleId = `discogs:${number}`;
export type SongStyleGroupId = "blues" | "brass-military" | "children" | "classical" | "electronic" | "folk-world-country" | "funk-soul" | "hip-hop" | "jazz" | "latin" | "non-music" | "pop" | "reggae" | "rock" | "stage-screen";
export type SongStyleSource = "model" | "manual" | "server" | "legacy";

export interface SongStyleCandidate {
  value: SongStyleGroupId;
  score: number;
}

export interface SongRawTag {
  id?: string;
  value: string;
  score: number;
}

export interface SongStyleWindow {
  candidates: SongStyleCandidate[];
  modelTags: SongRawTag[];
  rms: number;
  updatedAt: number;
  offsetSec: number;
}

export interface SongStyleRecord {
  style: SongStyleGroupId | null;
  confidence: number;
  source: SongStyleSource;
  updatedAt: number;
  candidates: SongStyleCandidate[];
  modelId: string | null;
  modelVersion: string | null;
  modelAttemptedVersion: string | null;
  modelAttemptStatus: string | null;
  rawTags?: SongRawTag[];
  modelTags?: SongRawTag[];
  analysisComplete?: boolean;
  analysisWindowCount?: number;
  analysisWindows?: SongStyleWindow[];
  reportId: string;
}

export interface FeatureReportPayload {
  reportId: string;
  platform: string;
  trackId: string;
  picUrl?: string;
  analyzedAt: string;
  featureVersion: null;
  modelId: string;
  modelVersion: string;
  style: {
    source: "model";
    candidates: SongStyleCandidate[];
  };
  rawTags?: SongRawTag[];
}

export interface StyleEqPreset {
  name: string;
  gains: number[];
}

export const MAX_RAW_TAGS = 12;
export const MAX_MODEL_TAGS = 32;
export const MAX_STYLE_CANDIDATES = 5;
const MAX_GROUP_AGGREGATION_TAGS = 3;
export const SONG_STYLE_ORDER: readonly SongStyleId[] = Array.from(
  { length: 400 },
  (_, index) => `discogs:${index}` as SongStyleId,
);

export const SONG_STYLE_GROUP_ORDER: readonly SongStyleGroupId[] = [
  "blues",
  "brass-military",
  "children",
  "classical",
  "electronic",
  "folk-world-country",
  "funk-soul",
  "hip-hop",
  "jazz",
  "latin",
  "non-music",
  "pop",
  "reggae",
  "rock",
  "stage-screen",
];

const SONG_STYLE_GROUP_LABEL_KEYS: Record<SongStyleGroupId, MessageKey> = {
  blues: "songStyle.group.blues",
  "brass-military": "songStyle.group.brassMilitary",
  children: "songStyle.group.children",
  classical: "songStyle.group.classical",
  electronic: "songStyle.group.electronic",
  "folk-world-country": "songStyle.group.folkWorldCountry",
  "funk-soul": "songStyle.group.funkSoul",
  "hip-hop": "songStyle.group.hipHop",
  jazz: "songStyle.group.jazz",
  latin: "songStyle.group.latin",
  "non-music": "songStyle.group.nonMusic",
  pop: "songStyle.group.pop",
  reggae: "songStyle.group.reggae",
  rock: "songStyle.group.rock",
  "stage-screen": "songStyle.group.stageScreen",
};

export const SONG_STYLE_GROUP_LABELS: Record<SongStyleGroupId, string> = new Proxy(
  {} as Record<SongStyleGroupId, string>,
  {
    get(_target, prop) {
      if (typeof prop === "string" && prop in SONG_STYLE_GROUP_LABEL_KEYS) {
        return t(SONG_STYLE_GROUP_LABEL_KEYS[prop as SongStyleGroupId]);
      }
      return undefined;
    },
    ownKeys() {
      return Object.keys(SONG_STYLE_GROUP_LABEL_KEYS);
    },
    getOwnPropertyDescriptor(_target, prop) {
      if (typeof prop === "string" && prop in SONG_STYLE_GROUP_LABEL_KEYS) {
        return {
          configurable: true,
          enumerable: true,
          value: t(SONG_STYLE_GROUP_LABEL_KEYS[prop as SongStyleGroupId]),
        };
      }
      return undefined;
    },
  },
);

const SONG_STYLE_GROUP_IDS: readonly SongStyleGroupId[] = DISCOGS_GENRES.map((label) =>
  songStyleGroupOfLabel(label),
);

export function isValidSongStyleGroupId(value: string): value is SongStyleGroupId {
  return SONG_STYLE_GROUP_ORDER.includes(value as SongStyleGroupId);
}

export function songStyleGroupOfLabel(label: string): SongStyleGroupId {
  const root = label.split("---", 1)[0] ?? "";
  if (root === "Blues") return "blues";
  if (root === "Brass & Military") return "brass-military";
  if (root === "Children's") return "children";
  if (root === "Classical") return "classical";
  if (root === "Electronic") return "electronic";
  if (root === "Folk, World, & Country") return "folk-world-country";
  if (root === "Funk / Soul") return "funk-soul";
  if (root === "Hip Hop") return "hip-hop";
  if (root === "Jazz") return "jazz";
  if (root === "Latin") return "latin";
  if (root === "Non-Music") return "non-music";
  if (root === "Pop") return "pop";
  if (root === "Reggae") return "reggae";
  if (root === "Rock") return "rock";
  return "stage-screen";
}

export function songStyleGroupOfStyle(style: SongStyleId): SongStyleGroupId {
  const index = Number.parseInt(style.slice("discogs:".length), 10);
  return SONG_STYLE_GROUP_IDS[index] ?? songStyleGroupOfLabel(DISCOGS_GENRES[index] ?? "");
}

export function songStyleGroupLabel(group: SongStyleGroupId): string {
  return t(SONG_STYLE_GROUP_LABEL_KEYS[group]);
}

export function isValidSongStyleId(value: string): value is SongStyleId {
  if (!/^discogs:(?:0|[1-9]\d{0,2})$/.test(value)) return false;
  const index = Number.parseInt(value.slice("discogs:".length), 10);
  return index >= 0 && index < DISCOGS_GENRES.length && DISCOGS_GENRES.length === 400;
}

export function songStyleLabel(style: SongStyleId): string {
  const index = Number.parseInt(style.slice("discogs:".length), 10);
  return DISCOGS_GENRES[index] ?? t("songStyle.unknown");
}

export function aggregateSongStyleCandidates(
  rawTags: readonly SongRawTag[],
): SongStyleCandidate[] {
  const bestByTag = new Map<SongStyleId, number>();
  for (const tag of rawTags) {
    if (!tag.id || !isValidSongStyleId(tag.id)) continue;
    const clamped = clamp01(tag.score);
    if (clamped <= 0) continue;
    const existing = bestByTag.get(tag.id) ?? 0;
    if (clamped > existing) bestByTag.set(tag.id, clamped);
  }
  const scoresByGroup = new Map<SongStyleGroupId, number[]>();
  for (const [styleId, score] of bestByTag.entries()) {
    const group = songStyleGroupOfStyle(styleId);
    const list = scoresByGroup.get(group);
    if (list) list.push(score);
    else scoresByGroup.set(group, [score]);
  }
  return [...scoresByGroup.entries()]
    .map(([value, scores]) => {
      scores.sort((left, right) => right - left);
      let complement = 1;
      const limit = Math.min(MAX_GROUP_AGGREGATION_TAGS, scores.length);
      for (let index = 0; index < limit; index += 1) {
        complement *= 1 - scores[index];
      }
      return { value, score: clamp01(1 - complement) };
    })
    .sort((left, right) => right.score - left.score)
    .slice(0, MAX_STYLE_CANDIDATES);
}

const EQ_PRESET_INDEX = {
  pop: 1,
  rock: 2,
  classical: 3,
  jazz: 4,
  vocal: 5,
  bass: 6,
  electronic: 7,
} as const;

export function eqPresetForStyle(style: SongStyleGroupId): StyleEqPreset {
  const index = (() => {
    if (style === "rock") return EQ_PRESET_INDEX.rock;
    if (style === "classical" || style === "brass-military" || style === "stage-screen" || style === "non-music") return EQ_PRESET_INDEX.classical;
    if (style === "jazz" || style === "blues") return EQ_PRESET_INDEX.jazz;
    if (style === "electronic" || style === "latin") return EQ_PRESET_INDEX.electronic;
    if (style === "hip-hop" || style === "funk-soul" || style === "reggae") return EQ_PRESET_INDEX.bass;
    if (style === "folk-world-country" || style === "pop" || style === "children") return EQ_PRESET_INDEX.vocal;
    return EQ_PRESET_INDEX.pop;
  })();
  const preset = EQ_PRESETS[index] ?? EQ_PRESETS[EQ_PRESET_INDEX.pop];
  return { name: preset.name, gains: [...preset.gains] };
}

export function songStyleKeyOf(trackOrKey: Track | string | null | undefined): string {
  if (!trackOrKey) return "";
  if (typeof trackOrKey === "string") return trackOrKey.trim();
  const trackId = trackOrKey.id.trim();
  if (!trackId) return "";
  return `${trackOrKey.platform.trim() || "unknown"}:${trackId}`;
}

function clamp01(value: number): number {
  return Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0;
}

export function validStyleCandidates(candidates: readonly SongStyleCandidate[]): SongStyleCandidate[] {
  const bestByStyle = new Map<SongStyleGroupId, number>();
  for (const candidate of candidates) {
    if (!isValidSongStyleGroupId(candidate.value)) continue;
    const score = clamp01(candidate.score);
    if (score <= 0) continue;
    bestByStyle.set(candidate.value, Math.max(bestByStyle.get(candidate.value) ?? 0, score));
  }
  return [...bestByStyle.entries()]
    .map(([value, score]) => ({ value, score }))
    .sort((left, right) => right.score - left.score)
    .slice(0, MAX_STYLE_CANDIDATES);
}

let reportSequence = 0;

export function generateReportId(now: number = Date.now()): string {
  reportSequence = (reportSequence + 1) % 1_000_000;
  const random = Math.floor(Math.random() * 0xffffff).toString(16);
  return `rep_${now.toString(36)}_${reportSequence.toString(36)}_${random}`;
}

export function detectSongLanguage(
  track: Pick<Track, "title" | "singer"> | null | undefined,
): string | null {
  if (!track) return null;
  const text = `${track.title ?? ""} ${track.singer ?? ""}`.trim();
  if (!text) return null;
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    if ((code >= 0x3040 && code <= 0x30ff) || (code >= 0x31f0 && code <= 0x31ff)) return "ja";
    if ((code >= 0xac00 && code <= 0xd7af) || (code >= 0x1100 && code <= 0x11ff)) return "ko";
    if (code >= 0x4e00 && code <= 0x9fff) return "zh";
  }
  return "en";
}

function parseModelLabel(value: unknown): SongRawTag | null {
  if (!value || typeof value !== "object") return null;
  const item = value as Record<string, unknown>;
  const id = typeof item.id === "string" ? item.id.trim() : "";
  const name = typeof item.name === "string" ? item.name.trim() : "";
  const score = typeof item.prob === "number" ? item.prob : item.score;
  if (!isValidSongStyleId(id) || typeof score !== "number" || !Number.isFinite(score)) return null;
  return { id, value: name || songStyleLabel(id), score: clamp01(score) };
}

function makeModelRecord(
  root: Record<string, unknown>,
  now: number,
  offsetMs = 0,
): SongStyleRecord | null {
  if (root.modelId !== "discogs-effnet" || root.engine !== "model") return null;
  const modelVersion = typeof root.modelVersion === "string" ? root.modelVersion : null;
  const attemptedVersion =
    typeof root.modelAttemptedVersion === "string" ? root.modelAttemptedVersion : modelVersion;
  const modelStatus =
    typeof root.modelAttemptStatus === "string" ? root.modelAttemptStatus : null;
  const modelTags = Array.isArray(root.labels)
    ? root.labels.map(parseModelLabel).filter((tag): tag is SongRawTag => tag !== null).slice(0, MAX_MODEL_TAGS)
    : [];
  const candidates = aggregateSongStyleCandidates(modelTags);
  const style = candidates[0]?.value ?? null;
  if (style === null || candidates.length === 0) return null;
  const rmsRaw = typeof root.windowRms === "number" ? root.windowRms : 0;
  const offsetRaw = typeof root.offsetMs === "number" ? root.offsetMs : offsetMs;
  const fullTrack = root.fullTrack === true;
  const window: SongStyleWindow = {
    candidates,
    modelTags,
    rms: Number.isFinite(rmsRaw) && rmsRaw > 0 ? rmsRaw : 0,
    updatedAt: now,
    offsetSec: Math.max(0, offsetRaw) / 1000,
  };
  return {
    style,
    confidence: candidates[0]?.score ?? 0,
    source: "model",
    updatedAt: now,
    candidates,
    modelId: "discogs-effnet",
    modelVersion,
    modelAttemptedVersion: attemptedVersion,
    modelAttemptStatus: modelStatus,
    rawTags: modelTags.slice(0, MAX_RAW_TAGS),
    modelTags,
    analysisComplete: fullTrack,
    analysisWindowCount: 1,
    analysisWindows: [window],
    reportId: generateReportId(now + Math.max(0, Math.round(offsetMs))),
  };
}

export function songStyleAnalysisTargets(durationSec: number): number[] {
  if (!Number.isFinite(durationSec) || durationSec <= 0) return [12];
  if (durationSec < 25) return [2];
  if (durationSec < 45) return [8];
  if (durationSec < 60) return [10, Math.max(22, Math.floor(durationSec * 0.5))];
  if (durationSec < 90) {
    return [
      12,
      Math.max(26, Math.floor(durationSec * 0.4)),
      Math.max(42, Math.floor(durationSec * 0.65)),
    ];
  }
  return [
    15,
    Math.max(32, Math.floor(durationSec * 0.4)),
    Math.max(48, Math.floor(durationSec * 0.65)),
  ];
}

export function fuseSongStyleWindowRecords(
  records: readonly SongStyleRecord[],
  analysisComplete: boolean,
  now = Date.now(),
): SongStyleRecord | null {
  if (records.length === 0) return null;
  const latest = records[records.length - 1];
  if (!latest?.modelVersion) return null;
  const groupScores = new Map<SongStyleGroupId, number>();
  const tagScores = new Map<string, { value: string; score: number }>();
  const windows: SongStyleWindow[] = [];
  let totalWeight = 0;
  let updatedAt = 0;
  for (const record of records) {
    if (record.modelId !== "discogs-effnet" || record.modelVersion !== latest.modelVersion) continue;
    const sourceWindows = record.analysisWindows?.length
      ? record.analysisWindows
      : [{
          candidates: record.candidates,
          modelTags: record.modelTags ?? record.rawTags ?? [],
          rms: 0,
          updatedAt: record.updatedAt,
          offsetSec: 0,
        }];
    for (const window of sourceWindows) {
      const weight = Math.max(0.0035, Number.isFinite(window.rms) ? window.rms : 0);
      totalWeight += weight;
      updatedAt = Math.max(updatedAt, window.updatedAt);
      windows.push(window);
      for (const candidate of window.candidates) {
        groupScores.set(candidate.value, (groupScores.get(candidate.value) ?? 0) + candidate.score * weight);
      }
      for (const tag of window.modelTags) {
        if (!tag.id) continue;
        const current = tagScores.get(tag.id);
        tagScores.set(tag.id, {
          value: tag.value,
          score: (current?.score ?? 0) + tag.score * weight,
        });
      }
    }
  }
  if (totalWeight <= 0 || (groupScores.size === 0 && tagScores.size === 0)) return null;
  const modelTags = [...tagScores.entries()]
    .map(([id, tag]) => ({ id, value: tag.value, score: clamp01(tag.score / totalWeight) }))
    .sort((left, right) => right.score - left.score)
    .slice(0, MAX_MODEL_TAGS);
  const candidates = modelTags.length > 0
    ? aggregateSongStyleCandidates(modelTags)
    : [...groupScores.entries()]
        .map(([value, score]) => ({ value, score: clamp01(score / totalWeight) }))
        .sort((left, right) => right.score - left.score)
        .slice(0, MAX_STYLE_CANDIDATES);
  if (candidates.length === 0) return null;
  return {
    style: candidates[0].value,
    confidence: candidates[0].score,
    source: "model",
    updatedAt: updatedAt || now,
    candidates,
    modelId: "discogs-effnet",
    modelVersion: latest.modelVersion,
    modelAttemptedVersion: latest.modelAttemptedVersion,
    modelAttemptStatus: latest.modelAttemptStatus,
    rawTags: modelTags.slice(0, MAX_RAW_TAGS),
    modelTags,
    analysisComplete,
    analysisWindowCount: windows.length,
    analysisWindows: windows.slice(0, 3),
    reportId: generateReportId(now),
  };
}

export interface NativeClassifyOptions {
  offsetMs?: number;
  language?: string | null;
}

export function classifyNativeAnalysisJson(
  jsonText: string,
  _hintBpm = 0,
  now = Date.now(),
  options: NativeClassifyOptions | null = null,
): SongStyleRecord | null {
  if (!jsonText) return null;
  try {
    const parsed: unknown = JSON.parse(jsonText);
    if (!parsed || typeof parsed !== "object") return null;
    return makeModelRecord(
      parsed as Record<string, unknown>,
      now,
      options?.offsetMs ?? 0,
    );
  } catch {
    return null;
  }
}

export function classifyNativeAnalysisPayload(
  payload: StyleAnalysisResultPayload,
  _hintBpm = 0,
  now = Date.now(),
  options: NativeClassifyOptions | null = null,
): SongStyleRecord | null {
  return makeModelRecord(
    payload as unknown as Record<string, unknown>,
    now,
    options?.offsetMs ?? 0,
  );
}

export function needsSongStyleRefresh(
  record: SongStyleRecord | null | undefined,
  modelReady = false,
  modelVersion = "",
): boolean {
  if (!record) return true;
  if ((record.source === "manual" || record.source === "server") && hasIdentifiedSongStyle(record)) {
    return false;
  }
  if (!modelReady || !modelVersion) return true;
  return record.modelId !== "discogs-effnet" ||
    (record.modelAttemptedVersion ?? record.modelVersion ?? "") !== modelVersion ||
    record.analysisComplete !== true;
}

export function hasIdentifiedSongStyle(
  record: SongStyleRecord,
): record is SongStyleRecord & { style: SongStyleGroupId } {
  return (
    record.style !== null &&
    isValidSongStyleGroupId(record.style) &&
    validStyleCandidates(record.candidates).length > 0
  ) || ((record.source === "manual" || record.source === "server") &&
    record.style !== null &&
    isValidSongStyleGroupId(record.style));
}

export function buildFeatureReport(
  track: Pick<Track, "id" | "platform" | "title" | "singer" | "picUrl"> | null | undefined,
  record: SongStyleRecord | null | undefined,
): FeatureReportPayload | null {
  if (!track || !record || record.source === "manual" || record.source === "server") return null;
  if (record.analysisComplete !== true) return null;
  const platform = track.platform.trim();
  const trackId = track.id.trim();
  if (!platform || !trackId || ["local", "podcast", "broadcast"].includes(platform)) return null;
  if (
    record.modelId !== "discogs-effnet" ||
    !record.modelVersion ||
    record.style === null ||
    !isValidSongStyleGroupId(record.style)
  ) {
    return null;
  }
  const candidates = validStyleCandidates(record.candidates);
  if (candidates.length === 0) return null;
  const report: FeatureReportPayload = {
    reportId: record.reportId || generateReportId(record.updatedAt || Date.now()),
    platform,
    trackId,
    ...(track.picUrl && /^https?:\/\/[^\s/?#]+/i.test(track.picUrl.trim())
      ? { picUrl: track.picUrl.trim().slice(0, 2048) }
      : {}),
    analyzedAt: new Date(record.updatedAt > 0 ? record.updatedAt : Date.now()).toISOString(),
    featureVersion: null,
    modelId: record.modelId,
    modelVersion: record.modelVersion,
    style: { source: "model", candidates },
  };
  if (record.rawTags?.length) report.rawTags = record.rawTags.slice(0, MAX_RAW_TAGS);
  return report;
}

export function recordToTrackStyleRow(
  track: Pick<Track, "id" | "platform">,
  record: SongStyleRecord,
): TrackStyleRow {
  return {
    trackKey: `${track.platform}:${track.id}`,
    platform: track.platform,
    trackId: track.id,
    style: record.style ?? "",
    styleLabel: record.style ? songStyleGroupLabel(record.style) : t("songStyle.unidentified"),
    candidatesJson: JSON.stringify(validStyleCandidates(record.candidates)),
    bpm: 0,
    bpmSource: null,
    bpmScore: null,
    confidence: record.confidence,
    source: record.source,
    vocal: "unknown",
    vocalSource: null,
    vocalScore: null,
    language: null,
    languageSource: null,
    featureVersion: null,
    modelId: record.modelId,
    modelVersion: record.modelVersion,
    modelAttemptedVersion: record.modelAttemptedVersion,
    modelAttemptStatus: record.modelAttemptStatus,
    sampleJson: null,
    acousticJson: null,
    rawTagsJson: JSON.stringify({
      rawTags: record.rawTags ?? [],
      modelTags: record.modelTags ?? record.rawTags ?? [],
      analysisComplete: record.analysisComplete === true,
      analysisWindowCount: record.analysisWindowCount ?? 0,
      analysisWindows: record.analysisWindows ?? [],
    }),
    reportId: record.reportId,
    updatedAt: record.updatedAt,
  };
}

function parseJsonSafe<T>(raw: string | null | undefined): T | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

export function trackStyleRowToRecord(row: TrackStyleRow): SongStyleRecord | null {
  const style = isValidSongStyleGroupId(row.style)
    ? row.style
    : isValidSongStyleId(row.style)
      ? songStyleGroupOfStyle(row.style)
      : null;
  const candidatesRaw = parseJsonSafe<unknown>(row.candidatesJson);
  const candidates = validStyleCandidates(Array.isArray(candidatesRaw)
    ? candidatesRaw.flatMap((candidate): SongStyleCandidate[] => {
        if (!candidate || typeof candidate !== "object") return [];
        const entry = candidate as Record<string, unknown>;
        if (
          typeof entry.value !== "string" ||
          !isValidSongStyleGroupId(entry.value) &&
            !isValidSongStyleId(entry.value) ||
          typeof entry.score !== "number" ||
          !Number.isFinite(entry.score)
        ) return [];
        return [{
          value: isValidSongStyleGroupId(entry.value)
            ? entry.value
            : songStyleGroupOfStyle(entry.value),
          score: clamp01(entry.score),
        }];
      })
    : []);
  const rawTagValue = parseJsonSafe<unknown>(row.rawTagsJson);
  const rawTagObject = rawTagValue && !Array.isArray(rawTagValue) && typeof rawTagValue === "object"
    ? rawTagValue as Record<string, unknown>
    : null;
  const rawTags = Array.isArray(rawTagValue)
    ? rawTagValue as SongRawTag[]
    : Array.isArray(rawTagObject?.rawTags) ? rawTagObject.rawTags as SongRawTag[] : [];
  const modelTags = Array.isArray(rawTagObject?.modelTags)
    ? rawTagObject.modelTags as SongRawTag[]
    : rawTags;
  const analysisWindows = Array.isArray(rawTagObject?.analysisWindows)
    ? rawTagObject.analysisWindows as SongStyleWindow[]
    : [];
  const source: SongStyleSource =
    row.source === "manual" || row.source === "server" || row.source === "model"
      ? row.source
      : "legacy";
  return {
    style,
    confidence: clamp01(row.confidence),
    source,
    updatedAt: Number.isFinite(row.updatedAt) ? row.updatedAt : 0,
    candidates,
    modelId: row.modelId ?? null,
    modelVersion: row.modelVersion ?? null,
    modelAttemptedVersion: row.modelAttemptedVersion ?? null,
    modelAttemptStatus: row.modelAttemptStatus ?? null,
    rawTags: rawTags.slice(0, MAX_RAW_TAGS),
    modelTags: modelTags.slice(0, MAX_MODEL_TAGS),
    analysisComplete: rawTagObject?.analysisComplete === true,
    analysisWindowCount: typeof rawTagObject?.analysisWindowCount === "number"
      ? rawTagObject.analysisWindowCount
      : analysisWindows.length,
    analysisWindows: analysisWindows.slice(0, 3),
    reportId: row.reportId || generateReportId(row.updatedAt),
  };
}
