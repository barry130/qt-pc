import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  changePlugin, discoverPlugins, HOST_API_VERSION, installPlugin, isPluginLink,
  pluginUpdates, previewPlugin, saveRepositories, saveRoutes, type HttpLine,
} from "@/source-scripts/source-update";
import { borrowable, orderedLines, removeLine, replaceRoutes, setOrder } from "@/source-scripts/plugin-routes";
import { useSourceUpdateStore } from "@/stores/source-update";
import { entry, installed, pluginState } from "./fixtures/plugins";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
beforeEach(() => invoke.mockReset());

describe("plugin catalogs", () => {
  it("accepts HTTPS plugin files and isolated scripts without embedded credentials", () => {
    expect(HOST_API_VERSION).toBe(2);
    expect(isPluginLink("https://example.org/p.qtplugin?a=b")).toBe(true);
    expect(isPluginLink("https://example.org/p.json")).toBe(true);
    expect(isPluginLink("https://example.org/music.js")).toBe(true);
    for (const url of ["http://example.org/p.json", "https://example.org/music.exe", "https://x@example.org/p.qtplugin", "invalid"]) {
      expect(isPluginLink(url)).toBe(false);
    }
  });

  it("filters incompatible entries and keeps other repositories available after a failure", async () => {
    const state = pluginState();
    state.repositories = ["https://example.org/plugins.json"];
    invoke.mockResolvedValueOnce({ plugins: [
      { ...entry(), apiVersion: 1 }, { ...entry(), systems: [1101] },
      { ...entry(), size: 0 }, { ...entry(), sha256: "broken" }, entry(), entry(),
    ] }).mockRejectedValueOnce(new Error("failed https://example.org/trace"));
    const result = await discoverPlugins(state);
    expect(result.entries).toEqual([entry()]);
    expect(result.offers).toEqual([entry()]);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).not.toContain("example.org");
  });

  it("requests native grants only for sealed entries from the official online directory", async () => {
    const offer = { ...entry("wyy", 2), seal: "QTENC1" as const, grantVersion: 1 };
    const args = { url: offer.url, sha256: offer.sha256, size: offer.size };
    invoke.mockResolvedValue(installed("wyy", 2));
    await previewPlugin(offer);
    expect(invoke).toHaveBeenLastCalledWith("source_plugin_stage",
      { ...args, official: { id: offer.id, versionCode: 2 } });
    await previewPlugin({ ...offer, grantVersion: null });
    expect(invoke).toHaveBeenLastCalledWith("source_plugin_stage", args);
    await previewPlugin({ ...offer, repository: "https://other.example/plugins.json" });
    expect(invoke).toHaveBeenLastCalledWith("source_plugin_stage", args);
    await previewPlugin({ ...offer, url: "", offline: true });
    expect(invoke).toHaveBeenLastCalledWith("source_plugin_stage", { ...args, url: "", offlinePlatform: "wyy" });
  });

  it("only grants local file access to verified native catalog entries", async () => {
    const local = pluginState();
    local.repositories = ["https://other.example/third.json"];
    const file = { ...entry("kw"), url: "" };
    const third = { ...entry("kg"), offline: true, sha256: "e".repeat(64) };
    invoke.mockResolvedValueOnce({ plugins: [file], offline: true, invalid: ["qq"] })
      .mockResolvedValueOnce({ plugins: [{ ...third, url: "" }, third], offline: true });
    const result = await discoverPlugins(local);
    expect(result.errors[0]).toContain("qq");
    expect(result.entries).toHaveLength(2);
    expect(result.entries[1]!.offline).toBeUndefined();
    invoke.mockResolvedValueOnce(installed("kw", 2));
    await previewPlugin(result.entries[0]!);
    expect(invoke).toHaveBeenLastCalledWith("source_plugin_stage", {
      offlinePlatform: "kw", url: "", size: file.size, sha256: file.sha256,
    });
    invoke.mockResolvedValueOnce(installed("kg", 2));
    await previewPlugin(result.entries[1]!);
    expect(invoke).toHaveBeenLastCalledWith("source_plugin_stage", {
      url: third.url, size: third.size, sha256: third.sha256,
    });
    local.revokedVersions = { "quietmusic.wyy": [1] };
    expect(pluginUpdates(local, [{ ...entry(), offline: true, url: "" }])).toEqual([]);
  });

  it("selects one upgrade per identity, never from unrelated mirrors, pinned or old versions", () => {
    const state = pluginState();
    state.plugins[1]!.pinned = true;
    const offers = pluginUpdates(state, [entry("wyy", 1), entry("qq"), entry(), entry("wyy", 3),
      { ...entry("wyy", 5), repository: "https://mirror.example.org" },
      { ...entry("wyy", 6), platform: "kw" }, { ...entry("wyy", 7), format: "http" }]);
    expect(offers).toEqual([entry("wyy", 3)]);
  });

  it("offers a signed recovery for a revoked pinned release only from the official repository", () => {
    const state = pluginState();
    state.plugins = [{ ...installed("wyy", 5), pinned: true }];
    state.revokedVersions = { "quietmusic.wyy": [5, 4] };
    const official = entry("wyy", 3);
    expect(pluginUpdates(state, [entry("wyy", 4), official,
      { ...entry("wyy", 6), repository: "https://example.org" }])).toEqual([official]);
    expect(pluginUpdates(state, [entry("wyy", 5)])).toEqual([]);
  });

  it("discards late catalog responses after a concurrent install", () => {
    const state = pluginState();
    const store = useSourceUpdateStore.getState();
    store.setLocal(state);
    store.setCatalog(12, [entry()], []);
    expect(useSourceUpdateStore.getState().offers).toHaveLength(1);
    store.setLocal({ ...state, revision: 13, plugins: [installed("wyy", 2)] });
    store.setCatalog(12, [entry("wyy", 3)], []);
    expect(useSourceUpdateStore.getState().offers).toEqual([]);
  });
});

describe("MusicFree subscriptions", () => {
  const url = "https://catalog.example/sub/main.json";
  const item = { name: "QQ音乐", versionName: "1.9.67", url: "https://example.org/qq.js", sha256: "e".repeat(64) };
  const feed = { pending: "subscription", plugins: [item] };

  it("opens a direct URL, local JSON and saved repository without inspecting or installing scripts", async () => {
    invoke.mockResolvedValueOnce(feed).mockResolvedValueOnce(feed);
    expect(await previewPlugin(url)).toEqual({ ...feed, repository: url });
    expect(await previewPlugin(null)).toEqual({ ...feed, repository: null });
    const local = { ...pluginState(), repositories: [url] };
    invoke.mockResolvedValueOnce({ plugins: [] }).mockResolvedValueOnce(feed);
    const result = await discoverPlugins(local);
    expect(result.subscriptions).toEqual([{ ...feed, repository: url }]);
    expect(result.entries).toEqual([]);
    expect(result.offers).toEqual([]);
    expect(invoke).toHaveBeenCalledTimes(4);
  });

  it("pins the selected bytes, verifies the actual script and refuses nested feeds", async () => {
    const file = { ...installed(), sha256: item.sha256, token: "p",
      manifest: { format: "musicfree", name: "qq", versionName: item.versionName } };
    invoke.mockResolvedValueOnce(file);
    expect(await previewPlugin(item)).toEqual(file);
    expect(invoke).toHaveBeenCalledWith("source_plugin_stage", { url: item.url, sha256: item.sha256 });
    for (const change of [{ format: "lx" }, { versionName: "0.0.1" }]) {
      invoke.mockResolvedValueOnce({ ...file, manifest: { ...file.manifest, ...change } }).mockResolvedValueOnce(undefined);
      await expect(previewPlugin(item)).rejects.toThrow(/MusicFree/);
      expect(invoke).toHaveBeenLastCalledWith("source_plugin_discard", { token: "p" });
    }
    invoke.mockResolvedValueOnce(feed);
    await expect(previewPlugin(item)).rejects.toThrow(/目录条目/);
  });
});

describe("plugin installation boundary", () => {
  it("checks preview identity, version, size and digest, then commits only a token", async () => {
    const offer = entry();
    invoke.mockResolvedValueOnce(installed("qq", 2));
    await expect(previewPlugin(offer)).rejects.toThrow(/身份/);
    expect(invoke).toHaveBeenCalledWith("source_plugin_stage", { url: offer.url, size: offer.size, sha256: offer.sha256 });
    invoke.mockResolvedValueOnce({ ...installed("wyy", 2), token: "staged" });
    const preview = await previewPlugin(offer);
    await installPlugin(preview!.token);
    expect(invoke).toHaveBeenLastCalledWith("source_plugin_install", { token: "staged" });
  });

  it("retains cancellation and distinguishes file and direct URL", async () => {
    invoke.mockResolvedValueOnce(null);
    expect(await previewPlugin(null)).toBeNull();
    expect(invoke).toHaveBeenCalledWith("source_plugin_file");
    invoke.mockResolvedValueOnce(installed());
    await previewPlugin("  https://example.org/one.qtplugin ");
    expect(invoke).toHaveBeenCalledWith("source_plugin_stage", { url: "https://example.org/one.qtplugin" });
  });

  it("carries the expected revision on mutations and deduplicates subscribed repositories", async () => {
    for (const action of ["enable", "disable", "pin", "unpin", "rollback", "uninstall"] as const) {
      await changePlugin("quietmusic.qq", action, 9);
      expect(invoke).toHaveBeenLastCalledWith("source_plugin_change", { id: "quietmusic.qq", action, revision: 9 });
    }
    const repo = "https://example.org/plugins.json";
    await saveRepositories([repo, repo], 2);
    expect(invoke).toHaveBeenLastCalledWith("source_plugin_repositories", { repositories: [repo], revision: 2 });
    await saveRoutes({ qq: { fallback: [] } }, 7);
    expect(invoke).toHaveBeenLastCalledWith("source_plugin_routes", { routes: { qq: { fallback: [] } }, revision: 7 });
  });
});

describe("per-platform routing preferences", () => {
  it("saves independent overrides and restores inherited order", () => {
    const manifest = installed().manifest;
    const general = setOrder({}, "", "", ["b", "a"]);
    const quality = setOrder(general, "", "320", ["c"]);
    const exact = setOrder(quality, "download", "320", ["a"]);
    expect(orderedLines(manifest, exact, "download", "320").map(l => l.id)).toEqual(["a", "c", "b"]);
    expect(orderedLines(manifest, exact, "play", "128").map(l => l.id)).toEqual(["b", "a", "c"]);
    expect(orderedLines(manifest, setOrder(exact, "download", "320"), "download", "320")[0]?.id).toBe("c");
  });

  it("keeps the borrow list within enabled platforms and removes references to deleted custom lines", () => {
    const state = pluginState();
    const line: HttpLine = { id: "user:x", name: "radio", qualities: ["320"], request: { url: "https://example.org/" } };
    const ref = { platform: "qq", lineId: line.id };
    state.routes = {
      wyy: { fallback: [ref], customOrder: [ref] },
      qq: { customLines: [line], noBorrow: ["b"], disabled: ["a"] },
    };
    expect(borrowable(state, "wyy").map(row => row.ref.lineId)).toEqual(["c", line.id]);
    expect(borrowable(state, "bili")).toEqual([]);
    const next = replaceRoutes(state, "qq", removeLine(state.routes.qq!, "qq", line));
    expect(next.wyy?.fallback).toEqual([]);
    expect(next.wyy?.customOrder).toEqual([]);
    expect(state.routes.wyy?.fallback).toEqual([ref]);
  });
});
