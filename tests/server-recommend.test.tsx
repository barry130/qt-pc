// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router";
import type {
  AstralRecommendBatchAck,
  AstralRecommendationResponse,
  RecommendQueueItem,
  TrackStyleRow,
  RecommendFeatureRef,
  RecommendFeatureStatus,
} from "@/services/ipc";
import type { AuthSession, Track } from "@/types";

interface MockBoundary {
  styleRows: TrackStyleRow[];
  storageFailure: boolean;
  nextFeatureStatuses: (items: RecommendFeatureRef[]) => Promise<RecommendFeatureStatus[]>;
  settings: Map<string, string>;
  queueByAccount: Map<string, RecommendQueueItem[]>;
  ackedIds: string[];
  listensBatches: Record<string, unknown>[];
  dailyCalls: Array<{ platforms?: string[]; limit?: number; taste?: string }>;
  fmCalls: Array<{
    requestId: string;
    platforms?: string[];
    limit?: number;
    excludeSongIds?: string[];
    taste?: string;
  }>;
  preferenceCalls: Array<{ platform: string; trackId: string; value: string }>;
  playContextCalls: Array<{
    playSource: string;
    recommendationId: string | null;
    accountId: string;
  }>;
  dislikedTracks: Track[];
  nextBatchAck: () => Promise<AstralRecommendBatchAck>;
  nextDailyResponse: () => AstralRecommendationResponse;
  nextFmResponse: () => AstralRecommendationResponse | Promise<AstralRecommendationResponse>;
  queueRevision: number;
  playIntentSeq: number;
}

const boundary = vi.hoisted((): MockBoundary => ({
  styleRows: [],
  storageFailure: false,
  nextFeatureStatuses: async () => [],
  settings: new Map<string, string>(),
  queueByAccount: new Map<string, RecommendQueueItem[]>(),
  ackedIds: [],
  listensBatches: [],
  dailyCalls: [],
  fmCalls: [],
  preferenceCalls: [],
  playContextCalls: [],
  dislikedTracks: [],
  nextBatchAck: async () => ({ batchId: "batch-default", plays: [], featureReports: [] }),
  nextDailyResponse: () => ({
    recommendationId: "rec-daily-default",
    mode: "daily",
    taste: "heart",
    date: new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Shanghai",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(new Date()),
    ruleVersion: 1,
    coldStart: false,
    status: "ready",
    expiresAt: Date.now() + 3_600_000,
    items: [],
  }),
  nextFmResponse: () => ({
    recommendationId: "rec-fm-default",
    mode: "fm",
    taste: "heart",
    date: new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Shanghai",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(new Date()),
    ruleVersion: 1,
    coldStart: false,
    status: "ready",
    expiresAt: Date.now() + 3_600_000,
    items: [],
  }),
  queueRevision: 1,
  playIntentSeq: 0,
}));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: async (command: string, args: Record<string, unknown> = {}) => {
    if (command === "get_setting") {
      return boundary.settings.get(String(args.key)) ?? null;
    }
    if (command === "set_setting") {
      if (boundary.storageFailure) throw new Error("disk full");
      boundary.settings.set(String(args.key), String(args.value));
      return;
    }
    if (command === "recommend_queue_list") {
      const accountId = String(args.accountId ?? "");
      return boundary.queueByAccount.get(accountId) ?? [];
    }
    if (command === "recommend_queue_ack") {
      const ids = Array.isArray(args.itemIds) ? (args.itemIds as string[]) : [];
      boundary.ackedIds.push(...ids);
      for (const [accountId, items] of boundary.queueByAccount) {
        boundary.queueByAccount.set(accountId, items.filter((item) => !ids.includes(item.itemId)));
      }
      return ids.length;
    }
    if (command === "style_get_all") return boundary.styleRows;
    if (command === "astral_recommend_feature_status") {
      return boundary.nextFeatureStatuses((args.body as { items: RecommendFeatureRef[] }).items);
    }
    if (command === "recommend_queue_enqueue_feature") {
      const accountId = String(args.accountId);
      const itemId = `${accountId}:feature:${String(args.reportId)}`;
      const queue = boundary.queueByAccount.get(accountId) ?? [];
      if (!queue.some((item) => item.itemId === itemId)) queue.push({
        itemId, kind: "feature", accountId, platform: String(args.platform), trackId: String(args.trackId), payloadJson: String(args.payloadJson), createdAt: Date.now(),
      });
      boundary.queueByAccount.set(accountId, queue);
      return;
    }
    if (command === "recommend_set_play_context") {
      boundary.playContextCalls.push({
        playSource: String(args.playSource ?? ""),
        recommendationId:
          typeof args.recommendationId === "string" ? args.recommendationId : null,
        accountId: String(args.accountId ?? ""),
      });
      return;
    }
    if (command === "astral_recommend_listens_batch" || command === "astral_recommend_anonymous_listens_batch") {
      const batch = (args.batch ?? {}) as Record<string, unknown>;
      boundary.listensBatches.push(batch);
      return boundary.nextBatchAck();
    }
    if (command === "astral_recommend_daily") {
      boundary.dailyCalls.push({
        platforms: Array.isArray(args.platforms) ? (args.platforms as string[]) : undefined,
        limit: typeof args.limit === "number" ? args.limit : undefined,
        taste: typeof args.taste === "string" ? args.taste : undefined,
      });
      return boundary.nextDailyResponse();
    }
    if (command === "astral_recommend_fm") {
      const body = (args.body ?? {}) as {
        requestId: string;
        platforms?: string[];
        limit?: number;
        excludeSongIds?: string[];
        taste?: string;
      };
      boundary.fmCalls.push(body);
      return boundary.nextFmResponse();
    }
    if (command === "astral_recommend_preference") {
      boundary.preferenceCalls.push({
        platform: String(args.platform ?? ""),
        trackId: String(args.trackId ?? ""),
        value: String(args.value ?? ""),
      });
      return;
    }
    if (command === "add_dislike_song") {
      boundary.dislikedTracks.push(args.track as Track);
      return;
    }
    if (command === "set_play_mode") {
      return;
    }
    if (command === "queue_append_if_current") {
      const tracks = Array.isArray(args.tracks) ? (args.tracks as Track[]) : [];
      boundary.queueRevision += 1;
      usePlayerStore.setState((prev) => ({
        queue: [...prev.queue, ...tracks],
      }));
      return { applied: true, queueRevision: boundary.queueRevision };
    }
    if (command === "queue_append") {
      const tracks = Array.isArray(args.tracks) ? (args.tracks as Track[]) : [];
      usePlayerStore.setState((prev) => ({
        queue: [...prev.queue, ...tracks],
      }));
      return;
    }
    if (command === "next_track") {
      return;
    }
    if (command === "begin_play_intent") {
      boundary.playIntentSeq += 1;
      return boundary.playIntentSeq;
    }
    if (command === "abandon_play_intent") {
      return;
    }
    if (command === "clear_play_url_cache") {
      return 0;
    }
    if (command === "style_model_status" || command === "style_model_verify") {
      return {
        installed: false,
        runtimeReady: false,
        modelLoaded: false,
        downloading: false,
        progressBytes: 0,
        totalBytes: 0,
        modelDir: "",
        modelId: "discogs-effnet",
        modelVersion: "discogs-test-v1",
        error: null,
      };
    }
    if (command === "style_model_unload" || command === "style_model_cancel" || command === "style_analysis_stop_manual") {
      return;
    }
    throw new Error(`Unexpected native fixture command: ${command}`);
  },
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: async () => () => undefined,
  emit: async () => undefined,
}));

import {
  buildListensBatch,
  canUseServerRecommend,
  collectAckedItemIds,
  flushRecommendQueue,
  isServerRecommendLoggedIn,
  resetRecommendUploadBackoff,
  syncServerRecommendPreference,
} from "@/lib/server-recommend";
import {
  generateDailyRecommend,
  loadPreference,
  loadTodayResult,
} from "@/lib/daily-recommend";
import { RecommendationSourceControl } from "@/components/common/RecommendationSourceControl";
import { SongStyleBadge } from "@/components/player/SongStyleBadge";
import * as ipc from "@/services/ipc";
import {
  resolveRecommendationOrigin,
  useRecommendationSourceStore,
} from "@/stores/recommendation-source";
import { useAuthStore } from "@/stores/auth";
import { useDislikesStore } from "@/stores/dislikes";
import { usePlayerStore } from "@/stores/player";
import { beginFmRestore, reconnectLiveFm, useRadioStore } from "@/stores/radio";
import { readResumeFlag } from "@/lib/fm-resume-flag";
import { SERVER_DAILY_CACHE_KEY } from "@/lib/storageKeys";
import { useSourceRegistryStore } from "@/stores/sourceRegistry";
import { deriveAccountId, useSongStyleStore } from "@/stores/song-style";
import { readRecommendUploadState } from "@/lib/recommend-upload-recovery";
import { recordToTrackStyleRow, type SongStyleRecord } from "@/lib/song-style";
import {
  canReadServerRecommendations,
  canShowServerRecommendations,
  canWriteServerRecommendations,
} from "@/lib/recommend-permissions";

function makeValidSession(): AuthSession {
  return {
    expiresAt: Date.now() + 3_600_000,
    persistence: "memory-only",
  };
}

function makeAdminProfile(accountId = "admin-1"): Record<string, unknown> {
  return {
    id: accountId,
    username: accountId,
    permissions: ["user:qt:recommend:read", "user:qt:recommend:write"],
  };
}

function makeNormalProfile(accountId = "user-1"): Record<string, unknown> {
  return {
    id: accountId,
    username: accountId,
    permissions: [],
  };
}

function makeNestedAdminProfile(accountId = "nested-admin-1"): Record<string, unknown> {
  return {
    username: "nested-admin",
    user: {
      id: accountId,
    },
    permissions: ["user:qt:recommend:read", "user:qt:recommend:write"],
  };
}

function shanghaiToday(): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

async function renderSourceControl(feature: "daily" | "fm") {
  const root = createRootRoute({ component: Outlet });
  const indexRoute = createRoute({
    getParentRoute: () => root,
    path: "/",
    component: () => <RecommendationSourceControl feature={feature} />,
  });
  const accountsRoute = createRoute({
    getParentRoute: () => root,
    path: "/source-accounts",
    component: () => <p>Accounts</p>,
  });
  const settingsRoute = createRoute({
    getParentRoute: () => root,
    path: "/settings/$section",
    component: () => <p>Settings</p>,
  });
  const router = createRouter({
    routeTree: root.addChildren([indexRoute, accountsRoute, settingsRoute]),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  render(<RouterProvider router={router} />);
  await screen.findByRole("radiogroup", {
    name: feature === "daily" ? "每日推荐来源" : "私人 FM 来源",
  });
  return router;
}

beforeEach(() => {
  vi.restoreAllMocks();
  window.scrollTo = vi.fn();
  boundary.settings.clear();
  boundary.styleRows = [];
  boundary.storageFailure = false;
  boundary.nextFeatureStatuses = async () => [];
  boundary.queueByAccount.clear();
  boundary.ackedIds = [];
  boundary.listensBatches = [];
  boundary.dailyCalls = [];
  boundary.fmCalls = [];
  boundary.preferenceCalls = [];
  boundary.playContextCalls = [];
  boundary.dislikedTracks = [];
  boundary.queueRevision = 1;
  boundary.playIntentSeq = 0;
  boundary.nextBatchAck = async () => ({ batchId: "batch-default", plays: [], featureReports: [] });
  resetRecommendUploadBackoff();

  useAuthStore.setState({
    session: makeValidSession(),
    profile: makeAdminProfile(),
  });
  useSongStyleStore.setState({
    styleAnalysisEnabled: true,
    modelStatus: null,
    modelVerified: false,
    modelVerifying: false,
    modelVerifyError: null,
  });
  useRecommendationSourceStore.setState({
    daily: { origin: "app", sourceId: "" },
    fm: { origin: "app", sourceId: "" },
    loaded: true,
    dailyRevision: 0,
    fmRevision: 0,
  });
  useSourceRegistryStore.setState({
    ready: true,
    generation: 1,
    sources: [
      {
        id: "qq",
        name: "QQ音乐",
        short: "QQ",
        color: "green",
        accountRecommendations: { daily: false, fm: false },
      },
      {
        id: "wyy",
        name: "网易云音乐",
        short: "网易",
        color: "red",
        accountRecommendations: { daily: true, fm: true },
      },
      {
        id: "bd",
        name: "波点音乐",
        short: "波点",
        color: "blue",
        accountRecommendations: { daily: false, fm: false },
      },
    ],
  });
  usePlayerStore.setState({
    queue: [],
    queueIndex: 0,
    positionMs: 0,
    state: null,
  });
  useRadioStore.setState(useRadioStore.getInitialState());
});

describe("buildListensBatch protocol sanitization", () => {
  it("filters under-30s plays, cleans null fields, preserves AC/DC, and validates feature rules", () => {
    const nowMs = Date.parse("2026-12-08T12:10:00.000Z");
    const startedAt = "2026-12-08T12:00:00.000Z";
    const endedAt = "2026-12-08T12:01:00.000Z";

    const items: RecommendQueueItem[] = [
      {
        itemId: "play-short",
        kind: "play",
        accountId: "admin-1",
        platform: "qq",
        trackId: "song-short",
        createdAt: nowMs,
        payloadJson: JSON.stringify({
          play: {
            eventId: "ev-short",
            platform: "qq",
            trackId: "song-short",
            startedAt,
            endedAt,
            listenedMs: 29_999,
            trackDurationMs: 200_000,
            endReason: "user_next",
            playSource: "manual",
          },
        }),
      },
      {
        itemId: "play-local",
        kind: "play",
        accountId: "admin-1",
        platform: "local",
        trackId: "local-1",
        createdAt: nowMs,
        payloadJson: JSON.stringify({
          play: {
            eventId: "ev-local",
            platform: "local",
            trackId: "local-1",
            startedAt,
            endedAt,
            listenedMs: 45_000,
            endReason: "completed",
            playSource: "manual",
          },
        }),
      },
      {
        itemId: "play-valid",
        kind: "play",
        accountId: "admin-1",
        platform: "qq",
        trackId: "song-acdc",
        createdAt: nowMs,
        payloadJson: JSON.stringify({
          play: {
            eventId: "ev-valid",
            platform: "qq",
            trackId: "song-acdc",
            startedAt,
            endedAt,
            listenedMs: 45_000,
            trackDurationMs: 0,
            endReason: "completed",
            playSource: "daily_recommend",
            recommendationId: "   ",
          },
          track: {
            platform: "qq",
            trackId: "song-acdc",
            title: "Back In Black",
            artists: ["AC/DC", "   "],
            album: "",
            durationMs: 0,
            recordingVersion: "   ",
            isrc: "",
          },
        }),
      },
      {
        itemId: "feat-invalid",
        kind: "feature",
        accountId: "admin-1",
        platform: "qq",
        trackId: "song-acdc",
        createdAt: nowMs,
        payloadJson: JSON.stringify({
          reportId: "rep-invalid",
          featureVersion: "acoustic-v1",
          platform: "qq",
          trackId: "song-acdc",
          analyzedAt: endedAt,
          modelId: "ced-tiny",
          modelVersion: "efe3a5cfad74e56598d855d055006903adc00e38",
          sample: { offsetMs: 8000, durationMs: 6400, sampleRateHz: 16000 },
          style: {
            source: "model",
            candidates: [
              { value: "discogs:197", score: 0.9 },
            ],
          },
          rawTags: [{ id: "discogs:197", value: "Rock", score: 0.9 }],
        }),
      },
      {
        itemId: "feat-bad-source",
        kind: "feature",
        accountId: "admin-1",
        platform: "qq",
        trackId: "song-acdc",
        createdAt: nowMs,
        payloadJson: JSON.stringify({
          reportId: "rep-bad-source",
          platform: "qq",
          trackId: "song-acdc",
          analyzedAt: endedAt,
          style: {
            source: "tag",
            candidates: [{ value: "discogs:197", score: 0.88 }],
          },
        }),
      },
    ];

    const built = buildListensBatch(items, {
      installationId: "inst-test",
      batchId: "batch-test",
      nowMs,
      timeZone: "Asia/Shanghai",
    });

    expect(built.droppedItemIds).toEqual([
      "play-short",
      "play-local",
      "feat-invalid",
      "feat-bad-source",
    ]);
    expect(built.playItemIds).toEqual(["play-valid"]);
    expect(built.featureItemIds).toEqual([]);
    expect(built.droppedItemIds).toEqual(["play-short", "play-local", "feat-invalid", "feat-bad-source"]);

    const plays = built.batch.plays as Record<string, unknown>[];
    const tracks = built.batch.tracks as Record<string, unknown>[];
    const featureReports = built.batch.featureReports as Record<string, unknown>[];

    expect(plays).toHaveLength(1);
    expect(plays[0].trackDurationMs).toBeNull();
    expect(plays[0].recommendationId).toBeNull();

    expect(tracks).toHaveLength(1);
    expect(tracks[0].artists).toEqual(["AC/DC"]);
    expect(tracks[0].album).toBeNull();
    expect(tracks[0].durationMs).toBeNull();
    expect(tracks[0].recordingVersion).toBeNull();
    expect(tracks[0].isrc).toBeNull();

    expect(featureReports).toHaveLength(0);
  });

  it("truncates batch by maxBytes while keeping overflow items for later upload", () => {
    const nowMs = Date.parse("2026-12-08T12:10:00.000Z");
    const makePlayItem = (suffix: string): RecommendQueueItem => ({
      itemId: `play-${suffix}`,
      kind: "play",
      accountId: "admin-1",
      platform: "qq",
      trackId: `track-${suffix}`,
      createdAt: nowMs,
      payloadJson: JSON.stringify({
        play: {
          eventId: `ev-${suffix}`,
          platform: "qq",
          trackId: `track-${suffix}`,
          startedAt: "2026-12-08T12:00:00.000Z",
          endedAt: "2026-12-08T12:01:00.000Z",
          listenedMs: 45_000,
          endReason: "completed",
          playSource: "manual",
        },
      }),
    });

    const built = buildListensBatch([makePlayItem("1"), makePlayItem("2")], {
      installationId: "inst-test",
      batchId: "batch-limit",
      nowMs,
      maxBytes: 520,
    });

    expect(built.playItemIds).toEqual(["play-1"]);
    expect(built.droppedItemIds).toEqual([]);
  });

  it.each([
    { candidates: [] },
    { candidates: [{ value: "unknown", score: 0.8 }, { value: "pop", score: 0 }] },
  ])("uploads the best five distinct Discogs-EffNet candidates and drops unidentified reports %#", ({ candidates }) => {
    const nowMs = Date.parse("2026-12-08T12:10:00.000Z");
    const built = buildListensBatch(
      [
        {
          itemId: "feature-discogs",
          kind: "feature",
          accountId: "admin-1",
          platform: "qq",
          trackId: "discogs-track",
          createdAt: nowMs,
          payloadJson: JSON.stringify({
            reportId: "rep-discogs",
            featureVersion: "acoustic-v1",
            platform: "qq",
            trackId: "discogs-track",
            analyzedAt: "2026-12-08T12:00:00.000Z",
            modelId: "discogs-effnet",
            modelVersion: "99d4b0ef1fd5d798f2afe049285c7d551e768e07",
            style: {
              source: "model",
              candidates: [
                { value: "reggae", score: 0 },
                { value: "rock", score: 0.01 },
                { value: "latin", score: 0.05 },
                { value: "pop", score: 0.72 },
                { value: "jazz", score: 0.61 },
                { value: "electronic", score: 0.5 },
                { value: "blues", score: 0.4 },
                { value: "rock", score: 0.84 },
              ],
            },
            rawTags: [{ id: "discogs:308", value: "Rock---Alternative Rock", score: 0.84 }],
          }),
        },
        {
          itemId: "feature-unidentified",
          kind: "feature",
          accountId: "admin-1",
          platform: "qq",
          trackId: "unidentified-track",
          createdAt: nowMs,
          payloadJson: JSON.stringify({
            reportId: "rep-unidentified",
            platform: "qq",
            trackId: "unidentified-track",
            analyzedAt: "2026-12-08T12:00:00.000Z",
            modelId: "discogs-effnet",
            modelVersion: "99d4b0ef1fd5d798f2afe049285c7d551e768e07",
            style: { source: "model", candidates },
          }),
        },
      ],
      {
        installationId: "inst-test",
        batchId: "batch-discogs",
        nowMs,
        timeZone: "Asia/Shanghai",
      },
    );

    expect(built.featureItemIds).toEqual(["feature-discogs"]);
    expect(built.droppedItemIds).toEqual(["feature-unidentified"]);
    expect(built.batch.featureReports).toEqual([
      expect.objectContaining({
        modelId: "discogs-effnet",
        modelVersion: "99d4b0ef1fd5d798f2afe049285c7d551e768e07",
        style: {
          source: "model",
          candidates: [
            { value: "rock", score: 0.84 },
            { value: "pop", score: 0.72 },
            { value: "jazz", score: 0.61 },
            { value: "electronic", score: 0.5 },
            { value: "blues", score: 0.4 },
          ],
        },
      }),
    ]);
  });
});

describe("collectAckedItemIds & account-isolated flushRecommendQueue", () => {
  it("only accepts or duplicate items, and keeps every rejected item for correction", () => {
    const result = collectAckedItemIds(
      {
        batchId: "batch-ack-test",
        plays: [
          { index: 0, id: "ev-0", status: "accepted" },
          { index: 1, id: "ev-1", status: "duplicate" },
          { index: 2, id: "ev-2", status: "retryable" },
          { index: 3, id: "ev-3", status: "rejected", code: "invalid_field" },
        ],
        featureReports: [
          { index: 0, id: "rep-0", status: "rejected", code: "qualified_play_required" },
          { index: 1, id: "rep-1", status: "rejected", code: "bad_schema" },
        ],
      },
      ["p-0", "p-1", "p-2", "p-3"],
      ["f-0", "f-1"],
    );

    expect(result.ackedIds).toEqual(["p-0", "p-1"]);
    expect(result.retryIds).toEqual(["p-2"]);
    expect(result.rejected.map((entry) => entry.itemId)).toEqual(["p-3", "f-0", "f-1"]);
  });

  it("isolates queue by accountId and does not ack if account switches mid-flight", async () => {
    const nowMs = Date.now();
    const startedAt = new Date(nowMs - 60_000).toISOString();
    const endedAt = new Date(nowMs - 10_000).toISOString();

    boundary.queueByAccount.set("admin-1", [
      {
        itemId: "item-admin-1",
        kind: "play",
        accountId: "admin-1",
        platform: "qq",
        trackId: "t-a1",
        createdAt: nowMs,
        payloadJson: JSON.stringify({
          play: {
            eventId: "ev-a1",
            platform: "qq",
            trackId: "t-a1",
            startedAt,
            endedAt,
            listenedMs: 40_000,
            endReason: "completed",
            playSource: "manual",
          },
        }),
      },
    ]);
    boundary.queueByAccount.set("admin-2", [
      {
        itemId: "item-admin-2",
        kind: "play",
        accountId: "admin-2",
        platform: "wyy",
        trackId: "t-a2",
        createdAt: nowMs,
        payloadJson: JSON.stringify({
          play: {
            eventId: "ev-a2",
            platform: "wyy",
            trackId: "t-a2",
            startedAt,
            endedAt,
            listenedMs: 40_000,
            endReason: "completed",
            playSource: "manual",
          },
        }),
      },
    ]);

    const uploadDeferred: { resolve: ((ack: AstralRecommendBatchAck) => void) | null } = {
      resolve: null,
    };
    boundary.nextBatchAck = () =>
      new Promise<AstralRecommendBatchAck>((resolve) => {
        uploadDeferred.resolve = resolve;
      });

    const flushPromise = flushRecommendQueue({ force: true });
    await vi.waitFor(() => {
      expect(boundary.listensBatches).toHaveLength(1);
    });

    const uploadedPlays = boundary.listensBatches[0].plays as Array<{ eventId: string }>;
    expect(uploadedPlays.map((entry) => entry.eventId)).toEqual(["ev-a1"]);

    useAuthStore.setState({
      session: makeValidSession(),
      profile: makeAdminProfile("admin-2"),
    });

    uploadDeferred.resolve?.({
      batchId: "batch-midflight",
      plays: [{ index: 0, id: "ev-a1", status: "accepted" }],
      featureReports: [],
    });
    const ackedCount = await flushPromise;

    expect(ackedCount).toBe(0);
    expect(boundary.ackedIds).toEqual([]);
  });
});

describe("server recommendation contract guards", () => {
  it("derives the account id from nested Astral /me responses", () => {
    expect(deriveAccountId(makeValidSession(), makeNestedAdminProfile("77"))).toBe("77");
    expect(deriveAccountId(makeValidSession(), { user: { uid: "88" } })).toBe("88");
  });

  it("leaves new platform support to the server dictionary without rewriting identifiers", () => {
    const nowMs = Date.now();
    const items: RecommendQueueItem[] = [
      {
        itemId: "item-qq",
        kind: "play",
        accountId: "admin-1",
        platform: "qq",
        trackId: "track-qq",
        createdAt: nowMs,
        payloadJson: JSON.stringify({
          play: {
            eventId: "ev-qq",
            platform: "qq",
            trackId: "track-qq",
            startedAt: new Date(nowMs - 60_000).toISOString(),
            endedAt: new Date(nowMs - 10_000).toISOString(),
            listenedMs: 40_000,
            endReason: "completed",
            playSource: "manual",
          },
        }),
      },
      {
        itemId: "item-bodian",
        kind: "play",
        accountId: "admin-1",
        platform: "bodian",
        trackId: "track-bodian",
        createdAt: nowMs,
        payloadJson: JSON.stringify({
          play: {
            eventId: "ev-bodian",
            platform: "bodian",
            trackId: "track-bodian",
            startedAt: new Date(nowMs - 60_000).toISOString(),
            endedAt: new Date(nowMs - 10_000).toISOString(),
            listenedMs: 40_000,
            endReason: "completed",
            playSource: "manual",
          },
        }),
      },
    ];

    const built = buildListensBatch(items, {
      installationId: "inst-test",
      batchId: "batch-platforms",
      nowMs,
    });
    const plays = built.batch.plays as Array<{ eventId: string; platform: string }>;

    expect(plays.map((play) => play.eventId)).toEqual(["ev-qq", "ev-bodian"]);
    expect(built.playItemIds).toEqual(["item-qq", "item-bodian"]);
    expect(built.droppedItemIds).toEqual([]);
  });
});

describe("cached feature recovery and durable rejection handling", () => {
  function cacheFeature(trackId: string, source: "model" | "manual" | "server" = "model"): void {
    boundary.styleRows.push(recordToTrackStyleRow({
      id: trackId, platform: "qq",
    }, {
      style: "hip-hop", source, confidence: 0.86,
      candidates: [{ value: "hip-hop", score: 0.86 }],
      updatedAt: Date.now() - 1000, reportId: `report-${trackId}`,
      analysisComplete: true,
      analysisWindowCount: 3,
      modelId: source === "model" ? "discogs-effnet" : null,
      modelVersion: source === "model" ? "discogs-v1" : null,
      modelAttemptedVersion: source === "model" ? "discogs-v1" : null,
      modelAttemptStatus: source === "model" ? "labels-available" : null,
      rawTags: source === "model"
        ? [{ id: "discogs:197", value: "Rock", score: 0.86 }]
        : undefined,
    }));
  }

  it("recovers only the current account's qualified cache, never replays history, and persists feature receipts", async () => {
    for (const id of ["heard", "unheard", "already-received"]) cacheFeature(id);
    cacheFeature("manual", "manual");
    cacheFeature("server", "server");
    boundary.nextFeatureStatuses = async (items) => {
      expect(items.map((item) => item.trackId)).toEqual(["heard", "unheard", "already-received"]);
      return items.map((item) => ({ ...item, qualified: item.trackId !== "unheard", received: item.trackId === "already-received" }));
    };
    boundary.nextBatchAck = async () => {
      const batch = boundary.listensBatches.at(-1)!;
      expect(batch.plays).toEqual([]);
      const reports = batch.featureReports as { reportId: string; style: unknown; acoustic: unknown }[];
      expect(reports).toHaveLength(1);
      expect(reports[0].style).toEqual({ source: "model", candidates: [{ value: "hip-hop", score: 0.86 }] });
      expect(reports[0].acoustic).toBeUndefined();
      return { batchId: String(batch.batchId), plays: [], featureReports: [{ index: 0, id: reports[0].reportId, status: "accepted" }] };
    };
    expect(await flushRecommendQueue({ force: true })).toBe(1);
    expect((await readRecommendUploadState("admin-1")).received).toContain("report-heard");
    expect(boundary.queueByAccount.get("admin-1")).toEqual([]);
    resetRecommendUploadBackoff();
    boundary.nextFeatureStatuses = async (items) => {
      expect(items.map((item) => item.trackId)).toEqual(["unheard"]);
      return items.map((item) => ({ ...item, qualified: false, received: false }));
    };
    await flushRecommendQueue({ force: true });
    expect(boundary.listensBatches).toHaveLength(1);
  });

  it("quarantines permanent rejections with the original payload and does not acknowledge disk failures", async () => {
    cacheFeature("bad");
    boundary.nextFeatureStatuses = async (items) => items.map((item) => ({ ...item, qualified: true, received: false }));
    boundary.nextBatchAck = async () => ({ batchId: String(boundary.listensBatches.at(-1)!.batchId), plays: [], featureReports: [
      { index: 0, id: "report-bad", status: "rejected", code: "invalid_item", message: "invalid automatic source" },
    ] });
    expect(await flushRecommendQueue({ force: true })).toBe(0);
    const state = await readRecommendUploadState("admin-1");
    const rejection = Object.values(state.rejected)[0];
    expect(rejection.code).toBe("invalid_item");
    expect(JSON.parse(rejection.item.payloadJson).reportId).toBe("report-bad");
    resetRecommendUploadBackoff();
    await flushRecommendQueue({ force: true });
    expect(boundary.listensBatches).toHaveLength(1);

    boundary.queueByAccount.set("admin-1", [rejection.item]);
    boundary.storageFailure = true;
    await flushRecommendQueue({ force: true });
    expect(boundary.queueByAccount.get("admin-1")).toHaveLength(1);
  });

  it("ignores stale reconciliation and mismatched/ambiguous item receipts", async () => {
    cacheFeature("stale");
    boundary.nextFeatureStatuses = async (items) => {
      useAuthStore.setState({ session: makeValidSession(), profile: makeNormalProfile("user-b") });
      return items.map((item) => ({ ...item, qualified: true, received: false }));
    };
    expect(await flushRecommendQueue({ force: true })).toBe(0);
    expect(boundary.listensBatches).toEqual([]);
    const settled = collectAckedItemIds({ batchId: "b", featureReports: [], plays: [
      { index: 0, id: "wrong", status: "accepted" },
      { index: 1, id: "b", status: "accepted" }, { index: 1, id: "b", status: "rejected" },
      { index: 0.5, id: "a", status: "accepted" },
    ] }, ["queue-a", "queue-b"], [], { plays: ["a", "b"], features: [] });
    expect(settled.ackedIds).toEqual([]);
    expect(settled.retryIds).toEqual(["queue-a", "queue-b"]);
  });

  it("deduplicates concurrent flushes across the anonymous-queue check await", async () => {
    cacheFeature("concurrent-a");
    let releaseAnonymousCheck!: () => void;
    const anonymousGate = new Promise<void>((resolve) => {
      releaseAnonymousCheck = resolve;
    });
    const originalList = ipc.recommendQueueList;
    const listSpy = vi.spyOn(ipc, "recommendQueueList").mockImplementation(async (accountId, limit) => {
      if (accountId === "anonymous") {
        await anonymousGate;
        return [];
      }
      return originalList(accountId, limit);
    });
    boundary.nextFeatureStatuses = async (items) =>
      items.map((item) => ({ ...item, qualified: true, received: false }));
    boundary.nextBatchAck = async () => {
      const batch = boundary.listensBatches.at(-1)!;
      const reports = batch.featureReports as { reportId: string }[];
      return {
        batchId: String(batch.batchId),
        plays: [],
        featureReports: reports.map((report, index) => ({
          index,
          id: report.reportId,
          status: "accepted",
        })),
      };
    };

    const first = flushRecommendQueue({ force: true });
    const second = flushRecommendQueue({ force: true });
    releaseAnonymousCheck();
    const [firstResult, secondResult] = await Promise.all([first, second]);
    expect(firstResult).toBe(1);
    expect(secondResult).toBe(1);
    expect(boundary.listensBatches).toHaveLength(1);
    expect(listSpy.mock.calls.filter(([accountId]) => accountId === "anonymous")).toHaveLength(1);
    listSpy.mockRestore();
  });

  it("rejects array-shaped rejected state and caps persisted rejections", async () => {
    boundary.settings.set("qt-recommend-upload-state-v3:bad-shape", JSON.stringify({ received: [], rejected: [] }));
    await expect(readRecommendUploadState("bad-shape")).rejects.toThrow();

    const existingRejected: Record<string, unknown> = {};
    for (let idx = 0; idx < 510; idx += 1) {
      existingRejected[`old-${idx}`] = {
        itemId: `old-${idx}`,
        code: "invalid_item",
        message: "old",
        at: 1000 + idx,
        item: {
          itemId: `old-${idx}`,
          kind: "feature",
          accountId: "admin-1",
          platform: "qq",
          trackId: `t-${idx}`,
          payloadJson: "{}",
          createdAt: 1000 + idx,
        },
      };
    }
    boundary.settings.set(
      "qt-recommend-upload-state-v3:admin-1",
      JSON.stringify({ received: [], rejected: existingRejected }),
    );
    cacheFeature("cap-new");
    boundary.nextFeatureStatuses = async (items) =>
      items.map((item) => ({ ...item, qualified: true, received: false }));
    boundary.nextBatchAck = async () => ({
      batchId: String(boundary.listensBatches.at(-1)!.batchId),
      plays: [],
      featureReports: [{ index: 0, id: "report-cap-new", status: "rejected", code: "invalid_item", message: "bad" }],
    });
    await flushRecommendQueue({ force: true });
    const nextState = await readRecommendUploadState("admin-1");
    expect(Object.keys(nextState.rejected)).toHaveLength(500);
    expect(nextState.rejected["old-0"]).toBeUndefined();
    expect(Object.values(nextState.rejected).some((entry) => entry.item.trackId === "cap-new")).toBe(true);
  });
});

describe("App recommendation read/write permissions", () => {
  it("flushes guest plays anonymously even when style analysis is off", async () => {
    useAuthStore.setState({ session: null, profile: null });
    useSongStyleStore.setState({ styleAnalysisEnabled: false });
    const anonymousBatch = vi.spyOn(ipc, "astralRecommendAnonymousListensBatch");
    const accountBatch = vi.spyOn(ipc, "astralRecommendListensBatch");
    const now = Date.now();
    boundary.queueByAccount.set("anonymous", [{
      itemId: "guest-play", accountId: "anonymous", kind: "play", platform: "qq", trackId: "guest-track", createdAt: now,
      payloadJson: JSON.stringify({ play: {
        eventId: "guest-event", platform: "qq", trackId: "guest-track", listenedMs: 40_000,
        startedAt: new Date(now - 40_000).toISOString(), endedAt: new Date(now).toISOString(),
        endReason: "completed", playSource: "manual",
      } }),
    }]);
    boundary.nextBatchAck = async () => ({
      batchId: String(boundary.listensBatches.at(-1)?.batchId),
      plays: [{ index: 0, id: "guest-event", status: "accepted" }], featureReports: [],
    });
    expect(await flushRecommendQueue()).toBe(1);
    expect(anonymousBatch).toHaveBeenCalledOnce();
    expect(accountBatch).not.toHaveBeenCalled();
    expect(boundary.queueByAccount.get("anonymous")).toEqual([]);
  });

  it.each([
    ["user:qt:recommend:read", true, false],
    ["user:qt:recommend:write", true, true],
    ["user:qt:recommend:*", true, true],
    ["user:qt:*", true, true],
    ["*:*:*", true, true],
    ["admin:qt:admin", true, false],
    ["admin:qt:recommend:*", true, false],
    ["qt_admin", true, false],
  ])("%s grants read=%s and write=%s", (permission, read, write) => {
    const profile = { id: "permission-user", permissions: [permission] };
    const session = makeValidSession();
    expect(canReadServerRecommendations(session, profile)).toBe(read);
    expect(canUseServerRecommend(session, profile)).toBe(read);
    expect(canWriteServerRecommendations(session, profile)).toBe(write);
    expect(canReadServerRecommendations(null, profile)).toBe(false);
    expect(canReadServerRecommendations(session, profile, false)).toBe(false);
    expect(canShowServerRecommendations(true)).toBe(true);
    expect(canShowServerRecommendations(false)).toBe(false);
    expect(canWriteServerRecommendations({ ...session, expiresAt: 0 }, profile)).toBe(false);
  });

  it.each([
    ["user:qt:recommend:read", false],
    ["user:qt:recommend:write", true],
    ["admin:qt:admin", false],
  ])("%s controls actual preference and upload calls independently", async (permission, write) => {
    useAuthStore.setState({ profile: { id: "admin-1", permissions: [permission] } });
    const list = vi.spyOn(ipc, "recommendQueueList").mockResolvedValue([]);
    await flushRecommendQueue({ force: true });
    // 有写权限时先检查一次匿名积压，再读取本账号队列。
    expect(list).toHaveBeenCalledTimes(write ? 2 : 0);
    await syncServerRecommendPreference({ platform: "qq", id: "song-permission" }, "like");
    expect(boundary.preferenceCalls).toHaveLength(write ? 1 : 0);
  });
});

describe("RecommendationSourceControl read permission & downgrade", () => {
  it("keeps the selected server source past the local expiry while still signed in", async () => {
    useRecommendationSourceStore.setState({ daily: { origin: "server", sourceId: "" } });
    await renderSourceControl("daily");
    vi.useFakeTimers();
    try {
      act(() => useAuthStore.setState({ session: { ...makeValidSession(), expiresAt: Date.now() + 61_000 } }));
      expect(screen.getByRole("radio", { name: /轻听服务端/ })).toBeTruthy();
      act(() => vi.advanceTimersByTime(62_000));
      expect(screen.getByRole("radio", { name: /轻听服务端/ }).getAttribute("aria-checked")).toBe("true");
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["daily", "fm"] as const)("%s hides the server choice on logout without losing the stored preference", async (feature) => {
    useRecommendationSourceStore.setState({ [feature]: { origin: "server", sourceId: "" } });
    await renderSourceControl(feature);
    expect(screen.getByRole("radio", { name: /轻听服务端/ }).getAttribute("aria-checked")).toBe("true");
    act(() => useAuthStore.setState({ session: null, profile: null }));
    expect(screen.queryByRole("radio", { name: /轻听服务端/ })).toBeNull();
    expect(screen.getByRole("radio", { name: "应用推荐" }).getAttribute("aria-checked")).toBe("true");
    expect(useRecommendationSourceStore.getState()[feature].origin).toBe("server");
    act(() => useAuthStore.setState({ session: { ...makeValidSession(), expiresAt: 0 } }));
    expect(screen.getByRole("radio", { name: /轻听服务端/ }).getAttribute("aria-checked")).toBe("true");
  });

  it("shows 轻听服务端 with Beta badge for normal users without admin permission and saves origin=server on click", async () => {
    const session = { ...makeValidSession(), expiresAt: 0 };
    useAuthStore.setState({ session, profile: makeNormalProfile("user-1") });
    expect(isServerRecommendLoggedIn(session)).toBe(true);
    await renderSourceControl("daily");
    const serverTab = screen.getByRole("radio", { name: /轻听服务端/ });
    expect(serverTab).toBeTruthy();
    expect(serverTab.textContent).toContain("Beta");
    expect(serverTab.textContent).not.toContain("仅限登录");

    fireEvent.click(serverTab);
    await vi.waitFor(() => {
      expect(useRecommendationSourceStore.getState().daily.origin).toBe("server");
    });
  });

  it("hides 轻听服务端 when style analysis is disabled and downgrades server origin to app", async () => {
    useAuthStore.setState({
      session: makeValidSession(),
      profile: makeNormalProfile("user-1"),
    });
    useSongStyleStore.setState({ styleAnalysisEnabled: false });
    useRecommendationSourceStore.setState({
      daily: { origin: "server", sourceId: "" },
      loaded: true,
    });

    expect(resolveRecommendationOrigin("server", false)).toBe("app");
    expect(resolveRecommendationOrigin("server", true)).toBe("server");

    await renderSourceControl("daily");
    expect(screen.queryByRole("radio", { name: /轻听服务端/ })).toBeNull();
    const appTab = screen.getByRole("radio", { name: "应用推荐" });
    expect(appTab.getAttribute("aria-checked")).toBe("true");
  });
});

describe("Daily recommend server origin with taste & account cache isolation", () => {
  it.each(["fetch", "cache"])("在日推 %s 期间换号，旧结果不返回也不写入缓存", async (phase) => {
    useRecommendationSourceStore.setState({ daily: { origin: "server", sourceId: "" }, loaded: true });
    const switchAccount = () => useAuthStore.setState({ session: makeValidSession(), profile: makeAdminProfile("admin-2") });
    vi.spyOn(ipc, "astralRecommendDaily").mockImplementationOnce(async () => {
      if (phase === "fetch") switchAccount();
      return {
        recommendationId: "rec-old", mode: "daily", taste: "heart", date: shanghaiToday(),
        ruleVersion: 1, coldStart: false, status: "ready", expiresAt: Date.now() + 3_600_000,
        items: [{
          songId: "123", platform: "qq", trackId: "old", title: "旧账号推荐", artists: ["歌手"],
          durationMs: 180_000, score: 0.8, reason: "taste",
        }],
      };
    });
    vi.spyOn(ipc, "getSetting").mockImplementation(async (key) => {
      if (phase === "cache" && key === SERVER_DAILY_CACHE_KEY) switchAccount();
      return boundary.settings.get(key) ?? null;
    });
    await expect(generateDailyRecommend({ force: true, taste: "heart" })).rejects.toMatchObject({ code: "STALE_CONTEXT" });
    expect(boundary.settings.has(SERVER_DAILY_CACHE_KEY)).toBe(false);
  });

  it("fetches with taste and enabled platforms, and isolates cache by accountId:taste", async () => {
    useAuthStore.setState({ session: { ...makeValidSession(), expiresAt: 0 }, profile: makeNormalProfile() });
    useRecommendationSourceStore.setState({
      daily: { origin: "server", sourceId: "" },
      loaded: true,
    });

    let fetchCount = 0;
    boundary.nextDailyResponse = () => {
      fetchCount += 1;
      return {
        recommendationId: `rec-daily-${fetchCount}`,
        mode: "daily",
        taste: boundary.dailyCalls[boundary.dailyCalls.length - 1]?.taste ?? "heart",
        date: shanghaiToday(),
        ruleVersion: 1,
        coldStart: false,
        status: "ready",
        expiresAt: Date.now() + 3_600_000,
        items: [
          {
            songId: `1000${fetchCount}`,
            platform: "bd",
            trackId: `bd-track-${fetchCount}`,
            title: `服务端推荐 ${fetchCount}`,
            artists: ["测试歌手"],
            album: "测试专辑",
            durationMs: 210_000,
            score: 0.92,
            reason: "favorite",
          },
        ],
      };
    };

    const firstResult = await generateDailyRecommend({ taste: "heart" });
    expect(firstResult.origin).toBe("server");
    expect(firstResult.taste).toBe("heart");
    expect(firstResult.items).toHaveLength(1);
    expect(firstResult.items[0].track.platform).toBe("bd");
    expect(firstResult.items[0].reason).toBe("来自你的收藏偏好");
    expect(boundary.dailyCalls).toHaveLength(1);
    expect(boundary.dailyCalls[0].taste).toBe("heart");
    expect(boundary.dailyCalls[0].platforms).toEqual(["qq", "wyy", "bd"]);

    const cachedHeart = await loadTodayResult(undefined, "heart");
    expect(cachedHeart?.items[0].track.id).toBe("bd-track-1");

    const cachedExploreBefore = await loadTodayResult(undefined, "explore");
    expect(cachedExploreBefore).toBeNull();

    const exploreResult = await generateDailyRecommend({ taste: "explore" });
    expect(exploreResult.taste).toBe("explore");
    expect(exploreResult.items[0].track.id).toBe("bd-track-2");
    expect(boundary.dailyCalls).toHaveLength(2);
    expect(boundary.dailyCalls[1].taste).toBe("explore");

    useAuthStore.setState({
      session: makeValidSession(),
      profile: makeAdminProfile("admin-2"),
    });
    const otherAccountCache = await loadTodayResult(undefined, "heart");
    expect(otherAccountCache).toBeNull();
  });
});

describe("local consumption of unclassified style caches", () => {
  const track: Track = {
    id: "unclassified", platform: "qq", title: "测试曲目", singer: "测试歌手",
    album: "", picUrl: "", duration: 180,
  };
  const weakRecord: SongStyleRecord = {
    style: "hip-hop", source: "legacy", confidence: 0, candidates: [],
    updatedAt: Date.now(), modelId: null, modelVersion: null,
    modelAttemptedVersion: null, modelAttemptStatus: null, reportId: "weak-report",
  };

  it.each([
    ["legacy automatic", weakRecord, false],
    ["manual", { ...weakRecord, source: "manual" as const }, true],
    ["server", { ...weakRecord, source: "server" as const }, true],
  ])("%s cache controls badge, AutoEQ and profile without inventing style", async (_name, record, recognized) => {
    useSongStyleStore.setState({ records: { "qq:unclassified": record }, autoStyleEq: false, loaded: true });
    usePlayerStore.setState({ state: { ...usePlayerStore.getState().state!, track } });
    const apply = vi.spyOn(useSongStyleStore.getState(), "applyAutoStyleEq").mockResolvedValue(null);
    vi.spyOn(ipc, "styleSave").mockResolvedValue(undefined);
    await useSongStyleStore.getState().setAutoStyleEq(true);
    await useSongStyleStore.getState().saveRecord(track, record);
    expect(apply).toHaveBeenCalledTimes(recognized ? 2 : 0);

    render(<SongStyleBadge track={track} interactive />);
    const badge = screen.getByRole("button", { name: recognized ? "嘻哈 / 说唱" : "曲风未判定" });
    fireEvent.click(badge);
    expect(screen.getByRole("dialog", { name: "曲风识别" })).toBeTruthy();
    if (!recognized) {
      expect(screen.queryByText("低音增强预设")).toBeNull();
      expect(screen.getByRole("button", { name: "嘻哈 / 说唱" }).getAttribute("aria-pressed")).toBe("false");
    }
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();

    boundary.styleRows = [recordToTrackStyleRow(track, record)];
    vi.spyOn(ipc, "getTopSingers").mockResolvedValue([]);
    vi.spyOn(ipc, "listHistory").mockResolvedValue([]);
    vi.spyOn(ipc, "listFavorites").mockResolvedValue([track]);
    vi.spyOn(ipc, "listDislikes").mockResolvedValue([]);
    vi.spyOn(ipc, "listMyPlaylists").mockResolvedValue([]);
    vi.spyOn(ipc, "getTopTracks").mockResolvedValue([]);
    const preference = await loadPreference();
    expect(preference.style?.tags.includes("嘻哈 / 说唱") ?? false).toBe(recognized);
  });
});

describe("Private FM server origin flow", () => {
  function prepareFm(): void {
    useRecommendationSourceStore.setState({ fm: { origin: "server", sourceId: "" }, loaded: true });
    vi.spyOn(usePlayerStore.getState(), "playQueue").mockImplementation(async (tracks) => {
      usePlayerStore.setState({ queue: [...tracks], queueIndex: 0 });
      return { applied: true, queueRevision: 1, ticket: 1, target: null };
    });
    boundary.nextFmResponse = () => ({
      recommendationId: `rec-${boundary.fmCalls.length}`, mode: "fm", taste: "heart",
      date: shanghaiToday(), ruleVersion: 1, coldStart: false, status: "ready",
      expiresAt: Date.now() + 3_600_000,
      items: [{
        songId: String(boundary.fmCalls.length), platform: "qq",
        trackId: `fm-${boundary.fmCalls.length}`, title: "FM", artists: ["歌手"],
        durationMs: 180_000, score: 0.8, reason: "taste",
      }],
    });
  }

  it("本地到期时间已过但仍登录时可以启动和补歌，退出登录后停止", async () => {
    useAuthStore.setState({ session: { ...makeValidSession(), expiresAt: 0 }, profile: makeNormalProfile() });
    prepareFm();
    await useRadioStore.getState().start();
    expect(useRadioStore.getState().origin).toBe("server");
    useAuthStore.setState({ profile: makeNormalProfile() });
    await useRadioStore.getState().refill();
    expect(boundary.fmCalls).toHaveLength(2);
    expect(useRadioStore.getState().active).toBe(true);
    useAuthStore.setState({ session: null, profile: null });
    expect(useRadioStore.getState().active).toBe(false);
  });

  it.each([
    ["退出登录", () => useAuthStore.setState({ session: null, profile: null }), false],
    ["同账号重新登录", () => useAuthStore.setState({ session: makeValidSession() }), false],
    ["账号资料变更为另一用户", () => useAuthStore.setState({ profile: makeAdminProfile("admin-2") }), false],
    ["关闭曲风识别", () => useSongStyleStore.setState({ styleAnalysisEnabled: false }), false],
    ["同账号刷新资料", () => useAuthStore.setState({ profile: makeAdminProfile() }), true],
  ] as const)("读取原生队列期间%s，按最新身份决定是否续播", async (_label, change, resume) => {
    useAuthStore.setState({ session: { ...makeValidSession(), expiresAt: 0 } });
    prepareFm();
    await useRadioStore.getState().start();
    const tracks = usePlayerStore.getState().queue;
    expect(readResumeFlag()).toBe(true);
    useRadioStore.setState(useRadioStore.getInitialState());
    const readQueue = vi.spyOn(ipc, "getQueue").mockImplementationOnce(async () => {
      change();
      return { tracks, index: 0, queueRevision: 1 };
    });
    const controller = new AbortController();
    const finish = beginFmRestore(controller);
    await reconnectLiveFm(() => !controller.signal.aborted).finally(finish);
    expect(readQueue).toHaveBeenCalledOnce();
    expect(useRadioStore.getState()).toMatchObject({ active: resume, queueClaimed: resume, restoring: false });
    expect(readResumeFlag()).toBe(resume);
    expect(usePlayerStore.getState().queue).toBe(tracks);
  });

  it("本地屏蔽写入期间换号，旧 FM 不向新账号同步屏蔽偏好", async () => {
    prepareFm();
    await useRadioStore.getState().start();
    const track = usePlayerStore.getState().queue[0];
    const pending = useRadioStore.getState().dislike(track);
    expect(boundary.dislikedTracks).toEqual([track]);
    useAuthStore.setState({ session: makeValidSession(), profile: makeAdminProfile("admin-2") });
    await pending;
    expect(boundary.preferenceCalls).toEqual([]);
  });

  it("屏蔽列表写入和撤销期间换号，本地规则生效且不向新账号写入偏好", async () => {
    const track: Track = {
      platform: "qq", id: "feedback", title: "屏蔽测试", singer: "歌手", album: "", picUrl: "", duration: 180,
    };
    vi.spyOn(ipc, "addDislikeSong").mockResolvedValue(7);
    vi.spyOn(ipc, "removeDislikeRule").mockResolvedValue(true);
    vi.spyOn(ipc, "listDislikes").mockResolvedValue([]);
    const store = useDislikesStore.getState();
    const ban = store.banSong(track);
    useAuthStore.setState({ profile: makeAdminProfile("admin-2") });
    expect(await ban).toBe(true);
    expect(store.ruleIdForSong(track)).toBe(7);
    const unban = store.unbanSong(track);
    useAuthStore.setState({ session: makeValidSession(), profile: makeAdminProfile() });
    expect(await unban).toBe(true);
    expect(store.ruleIdForSong(track)).toBeNull();
    expect(boundary.preferenceCalls).toEqual([]);
  });

  it("补批失败仅原请求重试沿用 ID，成功或切换口味后换 ID", async () => {
    prepareFm();
    await useRadioStore.getState().start();
    const respond = boundary.nextFmResponse;
    boundary.nextFmResponse = () => { throw new Error("response lost"); };
    await useRadioStore.getState().refill(3);
    expect(boundary.fmCalls).toHaveLength(2);
    expect(useRadioStore.getState().accountFailureCount).toBe(1);
    boundary.nextFmResponse = respond;
    useRadioStore.setState({ retryAt: 0 });
    await useRadioStore.getState().refill(8);
    expect(boundary.fmCalls).toHaveLength(3);
    expect(boundary.fmCalls[2]).toEqual(boundary.fmCalls[1]);
    await useRadioStore.getState().refill(8);
    expect(boundary.fmCalls).toHaveLength(4);
    expect(boundary.fmCalls[3].requestId).not.toBe(boundary.fmCalls[2].requestId);

    boundary.nextFmResponse = () => { throw new Error("response lost again"); };
    await useRadioStore.getState().refill(8);
    expect(boundary.fmCalls).toHaveLength(5);
    useRadioStore.getState().setTaste("heart");
    useRadioStore.setState({ retryAt: 0 });
    await useRadioStore.getState().refill(8);
    expect(boundary.fmCalls[5]).toEqual(boundary.fmCalls[4]);

    useRadioStore.getState().setTaste("explore");
    useRadioStore.getState().setTaste("heart");
    boundary.nextFmResponse = respond;
    useRadioStore.setState({ retryAt: 0 });
    await useRadioStore.getState().refill(8);
    expect(boundary.fmCalls).toHaveLength(7);
    expect(boundary.fmCalls[6].taste).toBe("heart");
    expect(boundary.fmCalls[6].requestId).not.toBe(boundary.fmCalls[4].requestId);
  });

  it.each(["start", "refill"])("换号后 %s 的旧 FM 响应不能接管或追加队列", async (phase) => {
    prepareFm();
    if (phase === "refill") await useRadioStore.getState().start();
    const respond = boundary.nextFmResponse;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    boundary.nextFmResponse = async () => { await gate; return respond(); };
    const task = phase === "start" ? useRadioStore.getState().start() : useRadioStore.getState().refill(8);
    for (let i = 0; i < 50 && boundary.fmCalls.length < (phase === "start" ? 1 : 2); i++) await Promise.resolve();
    expect(boundary.fmCalls).toHaveLength(phase === "start" ? 1 : 2);
    const originalQueue = [...usePlayerStore.getState().queue];
    useAuthStore.setState({ session: makeValidSession(), profile: makeAdminProfile("admin-2") });
    release();
    await task;
    expect(useRadioStore.getState().active).toBe(false);
    expect(useRadioStore.getState().queueClaimed).toBe(false);
    expect(usePlayerStore.getState().queue).toEqual(originalQueue);
  });

  it("starts with taste, refills with excludeSongIds string[] and fresh requestId, and syncs block on dislike", async () => {
    useRecommendationSourceStore.setState({
      fm: { origin: "server", sourceId: "" },
      loaded: true,
    });

    vi.spyOn(usePlayerStore.getState(), "playQueue").mockImplementation(async (tracks) => {
      usePlayerStore.setState({
        queue: [...tracks],
        queueIndex: 0,
      });
      return { applied: true, queueRevision: 1, ticket: 1, target: null };
    });

    let batchIndex = 0;
    boundary.nextFmResponse = () => {
      batchIndex += 1;
      return {
        recommendationId: `rec-fm-${batchIndex}`,
        mode: "fm",
        taste: boundary.fmCalls[boundary.fmCalls.length - 1]?.taste ?? "heart",
        date: shanghaiToday(),
        ruleVersion: 1,
        coldStart: false,
        status: "ready",
        expiresAt: Date.now() + 3_600_000,
        items: [
          {
            songId: `90000000000000000${batchIndex}`,
            platform: "qq",
            trackId: `fm-track-${batchIndex}`,
            title: `FM 曲目 ${batchIndex}`,
            artists: ["歌手甲"],
            album: "FM 专辑",
            durationMs: 180_000,
            score: 0.88,
            reason: batchIndex === 1 ? "familiar_artist" : "explore",
          },
        ],
      };
    };

    await useRadioStore.getState().start();

    expect(boundary.fmCalls).toHaveLength(1);
    expect(boundary.fmCalls[0].taste).toBe("heart");
    expect(boundary.fmCalls[0].excludeSongIds).toEqual([]);
    expect(useRadioStore.getState().origin).toBe("server");
    expect(useRadioStore.getState().serverRecommendationId).toBe("rec-fm-1");
    expect(useRadioStore.getState().serverExcludeSongIds).toEqual(["900000000000000001"]);

    useRadioStore.getState().setTaste("explore");
    expect(useRadioStore.getState().taste).toBe("explore");

    await useRadioStore.getState().refill();
    expect(boundary.fmCalls).toHaveLength(2);
    expect(boundary.fmCalls[1].taste).toBe("explore");
    expect(boundary.fmCalls[1].excludeSongIds).toEqual(["900000000000000001"]);
    expect(boundary.fmCalls[1].requestId).not.toBe(boundary.fmCalls[0].requestId);
    expect(useRadioStore.getState().serverExcludeSongIds).toEqual([
      "900000000000000001",
      "900000000000000002",
    ]);

    const firstTrack = usePlayerStore.getState().queue[0];
    expect(firstTrack).toBeTruthy();
    await useRadioStore.getState().dislike(firstTrack);

    expect(boundary.preferenceCalls).toContainEqual({
      platform: "qq",
      trackId: "fm-track-1",
      value: "block",
    });
  });
});

describe("SongStyleBadge Discogs-EffNet quick install and reanalyze", () => {
  const trackA: Track = {
    id: "ced-a",
    platform: "wyy",
    title: "半夏青春",
    singer: "任然",
    album: "",
    picUrl: "",
    duration: 210,
  };
  const trackB: Track = {
    id: "ced-b",
    platform: "wyy",
    title: "另一首歌",
    singer: "测试歌手",
    album: "",
    picUrl: "",
    duration: 200,
  };
  const modelRecord: SongStyleRecord = {
    style: "hip-hop",
    source: "model",
    confidence: 0.77,
    candidates: [{ value: "hip-hop", score: 0.77 }],
    modelId: "discogs-effnet",
    modelVersion: "discogs-v1",
    modelAttemptedVersion: "discogs-v1",
    modelAttemptStatus: "labels-available",
    reportId: "report-model",
    updatedAt: Date.now(),
  };
  const legacyRecord: SongStyleRecord = {
    ...modelRecord,
    source: "legacy",
    modelId: null,
    modelVersion: null,
    modelAttemptedVersion: null,
    modelAttemptStatus: null,
  };
  const notInstalledStatus: ipc.StyleModelStatus = {
    installed: false,
    runtimeReady: false,
    downloading: false,
    progressBytes: 0,
    totalBytes: 0,
    modelDir: "",
    modelId: "discogs-effnet",
    modelVersion: "99d4b0ef1fd5d798f2afe049285c7d551e768e07",
    error: null,
  };
  const readyStatus: ipc.StyleModelStatus = {
    installed: true,
    runtimeReady: true,
    downloading: false,
    progressBytes: 18_027_718,
    totalBytes: 18_027_718,
    modelDir: "C:/models/style-discogs-effnet",
    modelId: "discogs-effnet",
    modelVersion: "99d4b0ef1fd5d798f2afe049285c7d551e768e07",
    error: null,
  };

  function setupPlayback(track: Track, status: "playing" | "paused" = "playing"): void {
    usePlayerStore.setState({
      state: {
        ...usePlayerStore.getState().state!,
        track,
        status,
        streamCacheComplete: true,
      },
    });
  }

  it("shows all four other reported candidates even when their scores are far below the primary", async () => {
    const record: SongStyleRecord = {
      ...modelRecord,
      analysisComplete: true,
      candidates: [
        ...modelRecord.candidates,
        { value: "jazz", score: 0.19 },
        { value: "rock", score: 0.13 },
        { value: "pop", score: 0.07 },
        { value: "latin", score: 0.02 },
        { value: "blues", score: 0.01 },
      ],
    };
    useSongStyleStore.setState({ records: { "wyy:ced-a": record }, analyzingKey: null, loaded: true });
    setupPlayback(trackA);
    vi.spyOn(ipc, "styleModelStatus").mockResolvedValue(readyStatus);
    render(<SongStyleBadge track={trackA} interactive />);
    fireEvent.click(screen.getByRole("button", { name: "嘻哈 / 说唱" }));
    expect(await screen.findByText("爵士乐 19%")).toBeTruthy();
    expect(screen.getByText("摇滚 13%")).toBeTruthy();
    expect(screen.getByText("流行音乐 7%")).toBeTruthy();
    expect(screen.getByText("拉丁音乐 2%")).toBeTruthy();
    expect(screen.queryByText("布鲁斯 / 蓝调 1%")).toBeNull();
    expect(screen.queryByText(/没有足够可信的曲风标签/)).toBeNull();
  });

  it("downloads Discogs-EffNet and triggers reanalyze once when playing the same track", async () => {
    useSongStyleStore.setState({ records: { "wyy:ced-a": legacyRecord }, analyzingKey: null, loaded: true });
    setupPlayback(trackA, "playing");
    vi.spyOn(ipc, "styleModelStatus").mockResolvedValue(notInstalledStatus);
    const installSpy = vi.spyOn(ipc, "styleModelInstall").mockResolvedValue(readyStatus);
    const reanalyzeSpy = vi.spyOn(useSongStyleStore.getState(), "reanalyzeTrack").mockResolvedValue(undefined);

    render(<SongStyleBadge track={trackA} interactive />);
    fireEvent.click(screen.getByRole("button", { name: "嘻哈 / 说唱" }));

    const installBtn = await screen.findByRole("button", { name: "下载并应用" });
    fireEvent.click(installBtn);

    await waitFor(() => {
      expect(installSpy).toHaveBeenCalledTimes(1);
      expect(reanalyzeSpy).toHaveBeenCalledTimes(1);
      expect(reanalyzeSpy).toHaveBeenCalledWith(trackA);
    });
    expect(screen.getByRole("status").textContent).toContain("正在重新识别");
  });

  it("keeps existing style record and surfaces error when install fails", async () => {
    useSongStyleStore.setState({ records: { "wyy:ced-a": legacyRecord }, analyzingKey: null, loaded: true });
    setupPlayback(trackA, "playing");
    vi.spyOn(ipc, "styleModelStatus").mockResolvedValue(notInstalledStatus);
    vi.spyOn(ipc, "styleModelInstall").mockRejectedValue(new Error("网络连接超时"));
    const reanalyzeSpy = vi.spyOn(useSongStyleStore.getState(), "reanalyzeTrack").mockResolvedValue(undefined);

    render(<SongStyleBadge track={trackA} interactive />);
    fireEvent.click(screen.getByRole("button", { name: "嘻哈 / 说唱" }));

    fireEvent.click(await screen.findByRole("button", { name: "下载并应用" }));

    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toContain("网络连接超时");
    });
    expect(reanalyzeSpy).not.toHaveBeenCalled();
    expect(useSongStyleStore.getState().records["wyy:ced-a"]).toEqual(legacyRecord);
  });

  it("skips reanalyzing the old track when playback switches during install", async () => {
    useSongStyleStore.setState({ records: { "wyy:ced-a": legacyRecord }, analyzingKey: null, loaded: true });
    setupPlayback(trackA, "playing");
    vi.spyOn(ipc, "styleModelStatus").mockResolvedValue(notInstalledStatus);
    let finishInstall!: (status: ipc.StyleModelStatus) => void;
    const installSpy = vi.spyOn(ipc, "styleModelInstall").mockImplementation(
      () => new Promise<ipc.StyleModelStatus>((resolve) => {
        finishInstall = resolve;
      }),
    );
    const reanalyzeSpy = vi.spyOn(useSongStyleStore.getState(), "reanalyzeTrack").mockResolvedValue(undefined);

    const { rerender } = render(<SongStyleBadge track={trackA} interactive />);
    fireEvent.click(screen.getByRole("button", { name: "嘻哈 / 说唱" }));
    fireEvent.click(await screen.findByRole("button", { name: "下载并应用" }));

    await waitFor(() => {
      expect(installSpy).toHaveBeenCalledTimes(1);
    });
    setupPlayback(trackB, "playing");
    rerender(<SongStyleBadge track={trackB} interactive />);
    finishInstall(readyStatus);

    await waitFor(() => {
      expect(reanalyzeSpy).not.toHaveBeenCalled();
    });
  });

  it("reanalyzes directly without redownloading when Discogs-EffNet is already ready", async () => {
    useSongStyleStore.setState({ records: { "wyy:ced-a": legacyRecord }, analyzingKey: null, loaded: true });
    setupPlayback(trackA, "playing");
    vi.spyOn(ipc, "styleModelStatus").mockResolvedValue(readyStatus);
    const installSpy = vi.spyOn(ipc, "styleModelInstall").mockResolvedValue(readyStatus);
    const reanalyzeSpy = vi.spyOn(useSongStyleStore.getState(), "reanalyzeTrack").mockResolvedValue(undefined);

    render(<SongStyleBadge track={trackA} interactive />);
    fireEvent.click(screen.getByRole("button", { name: "嘻哈 / 说唱" }));

    fireEvent.click(await screen.findByRole("button", { name: "应用并重新识别" }));

    await waitFor(() => {
      expect(reanalyzeSpy).toHaveBeenCalledTimes(1);
    });
    expect(installSpy).not.toHaveBeenCalled();
  });

  it("hides the Discogs-EffNet prompt when the current record already used discogs-effnet", async () => {
    useSongStyleStore.setState({
      records: {
        "wyy:ced-a": { ...modelRecord, source: "model", modelId: "discogs-effnet" },
      },
      analyzingKey: null,
      loaded: true,
    });
    setupPlayback(trackA, "playing");
    vi.spyOn(ipc, "styleModelStatus").mockResolvedValue(readyStatus);

    render(<SongStyleBadge track={trackA} interactive />);
    fireEvent.click(screen.getByRole("button", { name: "嘻哈 / 说唱" }));

    expect(screen.queryByText("Discogs-EffNet 音乐曲风模型")).toBeNull();
  });

  it("hides SongStyleBadge completely when style analysis is disabled", () => {
    useSongStyleStore.setState({
      records: {
        "wyy:ced-a": { ...modelRecord, source: "model", modelId: "discogs-effnet" },
      },
      styleAnalysisEnabled: false,
      loaded: true,
    });
    setupPlayback(trackA, "playing");

    const { container } = render(<SongStyleBadge track={trackA} interactive />);
    expect(container.firstChild).toBeNull();
  });
});
