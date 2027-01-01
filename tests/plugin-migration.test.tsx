// @vitest-environment jsdom
import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { useSourceUpdateCheck } from "@/hooks/useSourceUpdateCheck";
import { migrateLegacyPlugins, stopLegacyMigration, waitForMigratingPlatform } from "@/source-scripts/plugin-migration";
import { useSourceUpdateStore } from "@/stores/source-update";
import type { SourceStateVo } from "@/source-scripts/source-update";
import { entry, installed, pluginState } from "./fixtures/plugins";

const invoke = vi.hoisted(() => vi.fn());
const validate = vi.hoisted(() => vi.fn());
const read = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("@/source-engine/client", () => ({ engineInvoke: validate }));
vi.mock("@/services/ipc", () => ({ sourceState: read }));
let current: SourceStateVo;

beforeEach(() => {
  current = { ...pluginState(), migrated: false, plugins: [], legacyDetected: true,
    legacyPending: ["wyy", "qq"], repositories: ["https://other.example/plugins.json"] };
  invoke.mockReset();
  read.mockReset().mockImplementation(async () => current);
  validate.mockReset().mockResolvedValue({ ok: true });
  useSourceUpdateStore.setState(useSourceUpdateStore.getInitialState(), true);
});

it("does not fetch a directory on fresh install, legacy custom-only, or completed migration", async () => {
  for (const legacyCustom of [true, false]) {
    current = { ...current, legacyPending: [], legacyCustom };
    await migrateLegacyPlugins();
  }
  expect(invoke).not.toHaveBeenCalled();
});

it("coalesces startup and manual retry, commits verified first versions together and resumes only gaps", async () => {
  current = { ...current, legacyPending: ["wyy", "qq", "kw", "bd", "other"],
    revokedVersions: { "quietmusic.qq": [9] } };
  const files = [entry("wyy", 1), entry("qq", 9), entry("qq", 1), entry("kw", 1),
    entry("kg", 2), entry("other", 1), entry("bd", 1)].map((item, i) => ({ ...item, sha256: String(i).repeat(64) }));
  const installedIds: string[][] = [];
  let offline = true;
  invoke.mockImplementation(async (name, args) => {
    if (name === "source_plugin_catalog") {
      expect(args).toEqual({ url: null });
      return { plugins: files };
    }
    if (name === "source_plugin_stage") {
      const offer = files.find(item => item.sha256 === args.sha256)!;
      if (offline && offer.platform === "kw") throw new Error("offline");
      return { ...installed(offer.platform, offer.versionCode), token: offer.platform, installed: false };
    }
    if (name !== "source_plugin_migrate" || args.revision !== current.revision || args.skip) throw new Error("invalid batch");
    const ids = args.tokens as string[];
    installedIds.push(ids);
    current = { ...current, revision: current.revision + 1, plugins: [...current.plugins, ...ids.map(id => installed(id))],
      legacyPending: current.legacyPending?.filter(id => !ids.includes(id)) };
    return current.revision;
  });
  validate.mockImplementation(async (_, args) => ({ ok: args.manifest.platform !== "bd" }));
  const first = migrateLegacyPlugins();
  expect(migrateLegacyPlugins()).toBe(first);
  await Promise.all([first, waitForMigratingPlatform("qq")]);
  expect(installedIds).toEqual([["wyy", "qq"]]);
  expect(useSourceUpdateStore.getState().failedPlatforms).toEqual(["kw", "bd"]);
  expect(useSourceUpdateStore.getState().migration).toBe("incomplete");
  expect(invoke.mock.calls.filter(([name]) => name === "source_plugin_catalog")).toHaveLength(1);
  expect(invoke.mock.calls.some(([, args]) => args.sha256 === files[1]?.sha256)).toBe(false);
  offline = false;
  await migrateLegacyPlugins();
  expect(installedIds).toEqual([["wyy", "qq"], ["kw"]]);
  expect(useSourceUpdateStore.getState().failedPlatforms).toEqual(["bd"]);
  expect(useSourceUpdateStore.getState().local?.legacyPending).toEqual(["bd", "other"]);
});

it("migrates pending platforms from signed local files without a backend or third-party request", async () => {
  current = { ...current, repositories: [] };
  const files = [entry("wyy", 1), entry("qq", 1)].map((item, i) => ({ ...item, url: "", sha256: String(i).repeat(64) }));
  invoke.mockImplementation(async (command: string, request: Record<string, unknown>) => {
    if (command === "source_plugin_catalog") return { offline: true, plugins: files };
    if (command === "source_plugin_stage") {
      if (request.url !== "" || typeof request.offlinePlatform !== "string") throw new Error("remote request");
      return { ...installed(request.offlinePlatform), installed: false, token: request.offlinePlatform };
    }
    if (command !== "source_plugin_migrate") throw new Error("unexpected operation");
    expect(request.tokens).toEqual(["wyy", "qq"]);
    current = { ...current, revision: 13, plugins: [installed(), installed("qq")], legacyPending: [], migrated: true };
    return 13;
  });
  await migrateLegacyPlugins();
  expect(current.migrated).toBe(true);
  expect(useSourceUpdateStore.getState().migration).toBe("idle");
  expect(invoke).toHaveBeenCalledTimes(4);
});

it("retries when connectivity returns and permanently respects a manual stop", async () => {
  invoke.mockRejectedValueOnce(new Error("offline"));
  const { unmount } = renderHook(useSourceUpdateCheck);
  await waitFor(() => expect(useSourceUpdateStore.getState().migration).toBe("incomplete"));
  invoke.mockResolvedValueOnce({ plugins: [] });
  await act(async () => { window.dispatchEvent(new Event("online")); });
  await waitFor(() => expect(invoke).toHaveBeenCalledTimes(2));
  invoke.mockImplementationOnce(async () => {
    current = { ...current, revision: 13, legacyPending: [], legacyDetected: false, migrated: true };
    return 13;
  });
  await stopLegacyMigration(12);
  expect(invoke).toHaveBeenLastCalledWith("source_plugin_migrate", { revision: 12, tokens: [], skip: true });
  await act(async () => { window.dispatchEvent(new Event("online")); });
  expect(invoke).toHaveBeenCalledTimes(3);
  expect(useSourceUpdateStore.getState().migration).toBe("idle");
  unmount();
});
