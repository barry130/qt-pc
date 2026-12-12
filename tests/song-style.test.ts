import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { EQ_PRESETS } from "@/lib/fx";
import { DISCOGS_GENRES } from "@/lib/discogs-genres";
import {
  MAX_RAW_TAGS,
  MAX_STYLE_CANDIDATES,
  SONG_STYLE_ORDER,
  SONG_STYLE_GROUP_ORDER,
  aggregateSongStyleCandidates,
  buildFeatureReport,
  classifyNativeAnalysisJson,
  eqPresetForStyle,
  fuseSongStyleWindowRecords,
  isValidSongStyleGroupId,
  isValidSongStyleId,
  needsSongStyleRefresh,
  recordToTrackStyleRow,
  songStyleAnalysisTargets,
  songStyleGroupLabel,
  trackStyleRowToRecord,
  type SongStyleRecord,
} from "@/lib/song-style";
import type { Track } from "@/types";

const MODEL_VERSION = "discogs-v1";

function makeTrack(overrides: Partial<Track> = {}): Track {
  return {
    id: "song_001",
    platform: "qq",
    title: "测试曲目",
    singer: "测试歌手",
    album: "测试专辑",
    picUrl: "",
    duration: 210,
    ...overrides,
  };
}

function makeModelRecord(overrides: Partial<SongStyleRecord> = {}): SongStyleRecord {
  const rawTags = overrides.rawTags ?? [
    { id: "discogs:197", value: DISCOGS_GENRES[197] ?? "", score: 0.86 },
  ];
  return {
    style: "hip-hop",
    confidence: 0.86,
    source: "model",
    updatedAt: 1_700_000_000_000,
    candidates: [{ value: "hip-hop", score: 0.86 }],
    modelId: "discogs-effnet",
    modelVersion: MODEL_VERSION,
    modelAttemptedVersion: MODEL_VERSION,
    modelAttemptStatus: "labels-available",
    rawTags,
    modelTags: overrides.modelTags ?? rawTags,
    analysisComplete: true,
    analysisWindowCount: 0,
    analysisWindows: [],
    reportId: "rep_fixed_001",
    ...overrides,
  };
}

describe("song-style 15 大类模型契约", () => {
  it("固定 400 项原始词表与 15 项大类展示词表", () => {
    expect(SONG_STYLE_ORDER).toHaveLength(400);
    expect(new Set(SONG_STYLE_ORDER).size).toBe(400);
    expect(DISCOGS_GENRES).toHaveLength(400);
    expect(SONG_STYLE_GROUP_ORDER).toHaveLength(15);
    expect(new Set(SONG_STYLE_GROUP_ORDER).size).toBe(15);

    const presetNames = new Set(EQ_PRESETS.map((preset) => preset.name));
    for (const groupId of SONG_STYLE_GROUP_ORDER) {
      expect(isValidSongStyleGroupId(groupId)).toBe(true);
      expect(songStyleGroupLabel(groupId).length).toBeGreaterThan(0);
      const eqPreset = eqPresetForStyle(groupId);
      expect(presetNames.has(eqPreset.name)).toBe(true);
      expect(eqPreset.gains).toHaveLength(10);
    }
    expect(isValidSongStyleGroupId("hip-hop")).toBe(true);
    expect(isValidSongStyleGroupId("discogs:197")).toBe(false);
    expect(isValidSongStyleId("discogs:400")).toBe(false);
    expect(isValidSongStyleId("rock")).toBe(false);
    expect(isValidSongStyleId("discogs:01")).toBe(false);
  });

  it("与 Rust 及 qt-uniappx 共享同一份 Discogs 400 类顺序", () => {
    const taxonomyPath = path.resolve(
      process.cwd(),
      "src-tauri/resources/style-analysis/genre-discogs400.json",
    );
    const taxonomy = JSON.parse(fs.readFileSync(taxonomyPath, "utf8")) as {
      classes?: unknown;
    };
    expect(Array.isArray(taxonomy.classes)).toBe(true);
    expect(taxonomy.classes).toEqual(DISCOGS_GENRES);

    const uniappxPath = path.resolve(
      process.cwd(),
      "../qt-uniappx/services/discogs-genres.uts",
    );
    if (!fs.existsSync(uniappxPath)) return;
    const source = fs.readFileSync(uniappxPath, "utf8");
    for (const label of DISCOGS_GENRES) {
      expect(source).toContain(JSON.stringify(label));
    }
  });

  it("只接受 Discogs-EffNet 的模型结果并按大类汇总", () => {
    const payload = {
      engine: "model",
      modelId: "discogs-effnet",
      modelVersion: MODEL_VERSION,
      labels: [
        { id: "discogs:197", name: DISCOGS_GENRES[197], prob: 0.86 },
        { id: "discogs:198", name: DISCOGS_GENRES[198], prob: 0.54 },
      ],
    };
    const record = classifyNativeAnalysisJson(
      JSON.stringify(payload),
      0,
      1_700_000_000_000,
    );
    expect(record).not.toBeNull();
    expect(record?.source).toBe("model");
    expect(record?.style).toBe("hip-hop");
    expect(record?.candidates).toHaveLength(1);
    expect(record?.candidates[0]?.value).toBe("hip-hop");
    expect(record?.candidates[0]?.score).toBeCloseTo(1 - (1 - 0.86) * (1 - 0.54));

    const aggregated = aggregateSongStyleCandidates([
      { id: "discogs:31", value: "Electronic---Abstract", score: 0.4 },
      { id: "discogs:32", value: "Electronic---Acid", score: 0.3 },
      { id: "discogs:197", value: "Hip Hop---Pop Rap", score: 0.5 },
    ]);
    expect(aggregated.map((candidate) => candidate.value)).toEqual(["electronic", "hip-hop"]);
    expect(aggregated[0]?.score).toBeCloseTo(1 - 0.6 * 0.7);
    expect(aggregated[1]?.score).toBeCloseTo(0.5);

    const electronicNoise = Array.from({ length: 15 }, (_, index) => ({
      id: `discogs:${31 + index}`,
      value: DISCOGS_GENRES[31 + index] ?? "",
      score: 0.06,
    }));
    const popIndex = DISCOGS_GENRES.findIndex((label) => label.startsWith("Pop---"));
    expect(popIndex).toBeGreaterThanOrEqual(0);
    const balanced = aggregateSongStyleCandidates([
      { id: `discogs:${popIndex}`, value: DISCOGS_GENRES[popIndex] ?? "", score: 0.45 },
      ...electronicNoise,
    ]);
    expect(balanced[0]?.value).toBe("pop");
    expect(balanced[0]?.score).toBeCloseTo(0.45);
    expect(balanced[1]?.value).toBe("electronic");
    expect(balanced[1]?.score).toBeCloseTo(1 - Math.pow(0.94, 3));

    expect(classifyNativeAnalysisJson(JSON.stringify({
      engine: "dsp",
      modelId: "discogs-effnet",
      labels: [{ id: "discogs:197", name: "Rock", prob: 0.9 }],
    }))).toBeNull();
    expect(classifyNativeAnalysisJson(JSON.stringify({
      engine: "model",
      modelId: "ced-tiny",
      modelVersion: "ced-v1",
      labels: [{ id: "/m/rock", name: "Rock", prob: 0.9 }],
    }))).toBeNull();
  });

  it("大类候选最多 5 条，rawTags 最多 12 条", () => {
    const labels = Array.from({ length: 18 }, (_, index) => ({
      id: `discogs:${index}`,
      name: DISCOGS_GENRES[index],
      prob: Math.max(0.05, 0.9 - index * 0.04),
    }));
    const record = classifyNativeAnalysisJson(JSON.stringify({
      engine: "model",
      modelId: "discogs-effnet",
      modelVersion: MODEL_VERSION,
      labels: [...labels, { ...labels[0] }],
    }));
    expect(record?.candidates.length).toBeLessThanOrEqual(MAX_STYLE_CANDIDATES);
    expect(MAX_STYLE_CANDIDATES).toBe(5);
    expect(record?.rawTags).toHaveLength(MAX_RAW_TAGS);
    expect(new Set(record?.candidates.map((candidate) => candidate.value)).size)
      .toBe(record?.candidates.length);
  });

  it("按曲目时长安排渐进采样点并避开过早纯前奏，限制最长三窗", () => {
    expect(songStyleAnalysisTargets(20)).toEqual([2]);
    expect(songStyleAnalysisTargets(35)).toEqual([8]);
    expect(songStyleAnalysisTargets(50)).toEqual([10, 25]);
    expect(songStyleAnalysisTargets(75)).toEqual([12, 30, 48]);
    expect(songStyleAnalysisTargets(180)).toEqual([15, 72, 117]);
    expect(songStyleAnalysisTargets(200)).toEqual([15, 80, 130]);
    expect(songStyleAnalysisTargets(0)).toEqual([12]);
  });

  it("使用窗口 RMS 融合 15 大类与模型标签，并仅将完整结果用于上报", () => {
    const first = classifyNativeAnalysisJson(JSON.stringify({
      engine: "model",
      modelId: "discogs-effnet",
      modelVersion: MODEL_VERSION,
      offsetMs: 8_000,
      windowRms: 0.2,
      labels: [
        { id: "discogs:197", name: DISCOGS_GENRES[197], prob: 0.8 },
      ],
    }), 0, 1000);
    const second = classifyNativeAnalysisJson(JSON.stringify({
      engine: "model",
      modelId: "discogs-effnet",
      modelVersion: MODEL_VERSION,
      offsetMs: 72_000,
      windowRms: 0.8,
      labels: [
        { id: "discogs:197", name: DISCOGS_GENRES[197], prob: 0.4 },
        { id: "discogs:31", name: DISCOGS_GENRES[31], prob: 0.8 },
      ],
    }), 0, 2000);
    expect(first).not.toBeNull();
    expect(second).not.toBeNull();

    const partial = fuseSongStyleWindowRecords([first!, second!], false, 3000);
    expect(partial?.style).toBe("electronic");
    expect(partial?.analysisComplete).toBe(false);
    expect(partial?.analysisWindowCount).toBe(2);
    expect(partial?.candidates.map((candidate) => candidate.value))
      .toEqual(["electronic", "hip-hop"]);
    expect(partial?.candidates[0].score).toBeCloseTo(0.64);
    expect(partial?.candidates[1].score).toBeCloseTo(0.48);
    expect(buildFeatureReport(makeTrack(), partial)).toBeNull();

    const complete = fuseSongStyleWindowRecords([first!, second!], true, 4000);
    const report = buildFeatureReport(makeTrack(), complete);
    expect(complete?.analysisComplete).toBe(true);
    expect(complete?.analysisWindowCount).toBe(2);
    expect(report?.rawTags?.map((tag) => tag.id)).toEqual(["discogs:31", "discogs:197"]);
    expect(report?.rawTags?.[0].score).toBeCloseTo(0.64);
    expect(report?.rawTags?.[1].score).toBeCloseTo(0.48);
  });

  it("空候选或非法候选不会保存伪结果", () => {
    expect(classifyNativeAnalysisJson(JSON.stringify({
      engine: "model",
      modelId: "discogs-effnet",
      modelVersion: MODEL_VERSION,
      labels: [],
    }))).toBeNull();
    expect(classifyNativeAnalysisJson(JSON.stringify({
      engine: "model",
      modelId: "discogs-effnet",
      modelVersion: MODEL_VERSION,
      labels: [{ id: "discogs:400", name: "Invalid", prob: 0.9 }],
    }))).toBeNull();
  });

  it("buildFeatureReport 只输出曲风模型报告", () => {
    const baseRecord = makeModelRecord();
    expect(buildFeatureReport(makeTrack({ platform: "local" }), baseRecord)).toBeNull();
    expect(buildFeatureReport(makeTrack({ platform: "podcast" }), baseRecord)).toBeNull();
    expect(buildFeatureReport(makeTrack({ platform: "broadcast" }), baseRecord)).toBeNull();
    expect(buildFeatureReport(makeTrack(), { ...baseRecord, source: "manual" })).toBeNull();
    expect(buildFeatureReport(makeTrack(), { ...baseRecord, source: "server" })).toBeNull();
    expect(buildFeatureReport(makeTrack(), { ...baseRecord, candidates: [] })).toBeNull();
    expect(buildFeatureReport(makeTrack(), { ...baseRecord, analysisComplete: false })).toBeNull();
    expect(buildFeatureReport(makeTrack(), { ...baseRecord, style: null })).toBeNull();
    expect(buildFeatureReport(makeTrack(), {
      ...baseRecord,
      candidates: [{ value: "hip-hop", score: 0 }],
    })).toBeNull();
    expect(buildFeatureReport(makeTrack(), {
      ...baseRecord,
      candidates: [{ value: "unknown" as never, score: 0.9 }],
    })).toBeNull();

    const report = buildFeatureReport(
      makeTrack({ platform: "qq", id: "demo_001" }),
      baseRecord,
    );
    expect(report).not.toBeNull();
    expect(report).toEqual({
      reportId: "rep_fixed_001",
      platform: "qq",
      trackId: "demo_001",
      analyzedAt: new Date(baseRecord.updatedAt).toISOString(),
      featureVersion: null,
      modelId: "discogs-effnet",
      modelVersion: MODEL_VERSION,
      style: { source: "model", candidates: [{ value: "hip-hop", score: 0.86 }] },
      rawTags: [{ id: "discogs:197", value: DISCOGS_GENRES[197], score: 0.86 }],
    });

    const candidates = [
      { value: "hip-hop" as const, score: 0.86 },
      { value: "electronic" as const, score: 0.72 },
      { value: "rock" as const, score: 0.63 },
      { value: "pop" as const, score: 0.51 },
      { value: "jazz" as const, score: 0.4 },
    ];
    expect(buildFeatureReport(makeTrack(), makeModelRecord({ candidates }))?.style.candidates)
      .toEqual(candidates);
    expect(buildFeatureReport(makeTrack(), makeModelRecord({
      candidates: [...candidates, { value: "blues", score: 0.2 }],
    }))?.style.candidates).toEqual(candidates);
  });

  it("TrackStyleRow 序列化与反序列化保持曲风与模型字段完整", () => {
    const track = makeTrack({ platform: "wyy", id: "9988" });
    const original = makeModelRecord({
      candidates: [
        { value: "hip-hop", score: 0.81 },
        { value: "electronic", score: 0.54 },
      ],
      reportId: "rep_jazz_1",
    });
    const row = recordToTrackStyleRow(track, original);
    expect(row.trackKey).toBe("wyy:9988");
    expect(row.styleLabel).toBe("嘻哈 / 说唱");
    expect(trackStyleRowToRecord(row)).toEqual(original);
  });

  it("恢复旧缓存先去重和过滤未知，再取分数最高的五个大类", () => {
    const row = recordToTrackStyleRow(makeTrack(), makeModelRecord());
    row.candidatesJson = JSON.stringify([
      { value: "discogs:197", score: 0.1 },
      { value: "unknown", score: 0.9 },
      { value: "latin", score: 0 },
      { value: "pop", score: 0.2 },
      { value: "rock", score: 0.3 },
      { value: "jazz", score: 0.4 },
      { value: "reggae", score: 0.5 },
      { value: "blues", score: 0.6 },
      { value: "hip-hop", score: 0.86 },
    ]);
    const record = trackStyleRowToRecord(row);
    expect(record?.candidates.map(candidate => candidate.value)).toEqual(["hip-hop", "blues", "reggae", "jazz", "rock"]);
    expect(buildFeatureReport(makeTrack(), record)?.style.candidates).toEqual(record?.candidates);
  });

  it("旧记录只作为 legacy 展示，模型就绪后必须刷新", () => {
    const record = makeModelRecord({
      style: null,
      candidates: [],
      source: "legacy",
      modelId: null,
      modelVersion: null,
      modelAttemptedVersion: null,
      modelAttemptStatus: null,
      reportId: "legacy_1",
    });
    expect(needsSongStyleRefresh(record, false, "")).toBe(true);
    expect(needsSongStyleRefresh(record, true, MODEL_VERSION)).toBe(true);
    expect(needsSongStyleRefresh(makeModelRecord(), true, MODEL_VERSION)).toBe(false);
    expect(needsSongStyleRefresh(makeModelRecord(), true, "discogs-v2")).toBe(true);
  });
});
