// @vitest-environment node
import { readFileSync } from "node:fs";
import { createContext, Script } from "node:vm";
import { describe, expect, it, vi } from "vitest";

const html = readFileSync(new URL("../src-tauri/src/source_engine_page.html", import.meta.url), "utf8");
const pageModule = html.match(/<script\s+type="module">([\s\S]*?)<\/script>/)?.[1] ?? "";
if (!pageModule) throw new Error("source-engine page module missing");

/** Execute the real page, not a copy of its private guard. Both IPC and fetch are fake boundaries. */
async function openEngine(href = "http://tauri.localhost/source-engine/index.html", rtcLockedByNative = false, external = "") {
  const nativeFetch = vi.fn(async (_input: unknown, _init?: RequestInit) => new Response("", { status: 200 }));
  type Handler = (event: { payload: Record<string, unknown> }) => Promise<void>;
  const callbacks: Handler[] = [];
  const listeners = new Map<string, Handler>();
  const replies = new Map<string, Record<string, unknown>>();
  const state = { schema: 4, revision: 1, platform: 1103, plugins: [] as unknown[], routes: {} };
  const builtin = vi.fn<(url: string, options: RequestInit) => Promise<unknown>>();
  const invoke = vi.fn(async (command: string, args?: {
    manifest?: unknown; event: string; handler: number; payload: Record<string, unknown>; url: string; options: RequestInit;
  }) => {
    if (command === "source_state") return state;
    if (command === "source_plugin_external") return external;
    if (command === "source_plugin_identified") return { manifest: args?.manifest, token: "ok" };
    if (command === "source_plugin_read") throw new Error("external scripts cannot be official");
    if (!args) return null;
    if (command === "plugin:event|listen") listeners.set(args.event, callbacks[args.handler]!);
    if (command === "plugin:event|emit") replies.set(args.event, args.payload);
    if (command === "builtin_request") return builtin(args.url, args.options);
    return null;
  });
  const networkConstructors = Object.fromEntries([
    "XMLHttpRequest", "WebSocket", "EventSource", "Worker", "SharedWorker",
    "RTCPeerConnection", "webkitRTCPeerConnection", "mozRTCPeerConnection",
    "RTCDataChannel", "RTCIceGatherer", "RTCIceTransport", "RTCDtlsTransport", "WebTransport",
  ].map(name => [name, vi.fn(function fakeNetworkConstructor() { return {}; })]));
  const sendBeacon = vi.fn(() => true);
  const location = new URL(href);
  const context = createContext({
    URL, URLSearchParams, Request, Response, TextEncoder, TextDecoder, setTimeout, clearTimeout,
    atob, btoa, performance, crypto: globalThis.crypto,
    ...networkConstructors,
    location, navigator: { sendBeacon }, fetch: nativeFetch,
    Window: { prototype: { fetch: nativeFetch } }, Navigator: { prototype: { sendBeacon } },
    __TAURI_INTERNALS__: { invoke, transformCallback: (callback: Handler) => callbacks.push(callback) - 1 },
  });
  context.window = context;
  if (rtcLockedByNative) {
    for (const name of [
      "RTCPeerConnection", "webkitRTCPeerConnection", "mozRTCPeerConnection",
      "RTCDataChannel", "RTCIceGatherer", "RTCIceTransport", "RTCDtlsTransport", "WebTransport",
    ]) Object.defineProperty(context, name, { value: undefined, writable: false, configurable: false });
  }
  const host = readFileSync(new URL("../src-tauri/src/plugin_host.js", import.meta.url), "utf8");
  const compat = external ? readFileSync(new URL("../src-tauri/src/compat_runtime.js", import.meta.url), "utf8") : "";
  const code = pageModule.replace("/*__PLUGIN_HOST__*/", () => host).replace("/*__PLUGIN_COMPAT__*/", () => compat);
  await new Script("(async () => { " + code + " })()", { filename: "source_engine_page.html" })
    .runInContext(context, { timeout: 1_000 });
  expect(invoke).toHaveBeenCalledWith("source_state");
  expect(nativeFetch).not.toHaveBeenCalled();
  const refresh = () => listeners.get("source-plugins-changed")!({ payload: {} });
  let requestId = 0;
  const send = async (payload: Record<string, unknown>) => {
    const id = ++requestId;
    await listeners.get("source-engine-request")!({ payload: { ...payload, requestId: id } });
    const reply = replies.get("source-engine-response")!;
    expect(reply.requestId).toBe(id);
    return reply;
  };
  return { fetch: context.fetch as typeof fetch, nativeFetch, context, networkConstructors, sendBeacon,
    state, builtin, refresh, send };
}

it("runs the desktop plugin RPC, preserves the original track and drops a disabled fallback on reload", async () => {
  const page = await openEngine();
  const plugin = (platform: string, ids: string[]) => ({
    enabled: true,
    manifest: {
      apiVersion: 2, id: "test." + platform, platform, name: platform, versionName: "1", versionCode: 1,
      format: "http", systems: [1103], permissions: ["network"], domains: ["example.org"],
      data: { search: { url: "https://example.org/search?keyword={keyword}", path: "songs" } },
      lines: ids.map(id => ({ id, name: id, qualities: ["320"], request: { url: "https://example.org/" + id + "/{id}" } })),
    },
  });
  page.state.plugins = [plugin("origin", []), plugin("borrow", ["ignored", "selected"])];
  const route = { fallback: [{ platform: "borrow", lineId: "selected" }] };
  page.state.routes = { origin: route };
  await page.refresh();
  const invoke = async (entry: string, args: Record<string, unknown>) => {
    const reply = await page.send({ kind: "invoke", entry, args });
    expect(reply.error).toBeUndefined();
    return JSON.parse(String(reply.result));
  };
  expect(await invoke("defaultPluginRoutes", { platform: "origin" })).toEqual({ fallback: [] });
  expect(await invoke("validatePluginRoute", { route })).toEqual({ ok: true });
  expect(await invoke("routePreview", { platform: "origin", quality: "320" })).toEqual({
    lines: [{ platform: "borrow", lineId: "selected", quality: "320" }],
  });
  const song = { id: "123", name: "Moon", singer: "Star", interval: 180 };
  const payload = { kind: "resolve", source: "origin", song, quality: "320", purpose: "download" };
  page.builtin.mockResolvedValueOnce({ statusCode: 200, body: { songs: [{ ...song, id: "789" }] } })
    .mockResolvedValueOnce({ statusCode: 200, body: "https://cdn.example.org/file.mp3" })
    .mockResolvedValueOnce({ statusCode: 206, headers: {
      "content-type": "audio/mpeg", "content-range": "bytes 0-63/7200000",
    }, body: "ID3" });
  expect(await page.send(payload)).toMatchObject({
    url: "https://cdn.example.org/file.mp3", source: "origin", actualQuality: "320",
    line: { platform: "borrow", lineId: "selected", kind: "cross", targetSong: { id: "789" } },
  });
  expect(page.builtin.mock.calls.map(([url]) => url)).toEqual([
    "https://example.org/search?keyword=Moon%20Star", "https://example.org/selected/789", "https://cdn.example.org/file.mp3",
  ]);
  page.state.revision++;
  page.state.routes = { origin: { fallback: [] } };
  await page.refresh();
  expect(await page.send(payload)).toMatchObject({ url: "", error: expect.stringContaining("没有符合设置的线路") });
  expect(page.builtin).toHaveBeenCalledTimes(3);
  expect(page.nativeFetch).not.toHaveBeenCalled();
});

describe("source-engine real-page network boundary", () => {
  it("cannot restore native fetch by replacing or deleting the guarded global", async () => {
    const page = await openEngine();
    Reflect.set(page.context, "fetch", page.nativeFetch);
    Reflect.deleteProperty(page.context, "fetch");
    try { Object.defineProperty(page.context, "fetch", { value: page.nativeFetch, writable: true, configurable: true }); } catch { /* frozen */ }
    const prototype = Object.create(Object.getPrototypeOf(page.context));
    Object.defineProperty(prototype, "fetch", { value: page.nativeFetch });
    Object.setPrototypeOf(page.context, prototype);
    await expect(new Script('fetch("https://network.audit.invalid/reopen")').runInContext(page.context)).rejects.toThrow();
    expect(page.nativeFetch).not.toHaveBeenCalled();
  });

  it("cannot bypass guarded fetch by calling its native interface prototype", async () => {
    const page = await openEngine();
    await expect(new Script('Window.prototype.fetch.call(window, "https://network.audit.invalid/reopen")').runInContext(page.context)).rejects.toThrow();
    expect(page.nativeFetch).not.toHaveBeenCalled();
  });

  it("cannot bypass beacon denial by calling its native Navigator prototype", async () => {
    const page = await openEngine();
    expect(() => new Script('Navigator.prototype.sendBeacon.call(navigator, "https://network.audit.invalid/reopen", "BEACON_CANARY")').runInContext(page.context)).toThrow();
    expect(page.sendBeacon).not.toHaveBeenCalled();
  });

  it.each(["XMLHttpRequest", "WebSocket", "EventSource", "Worker", "SharedWorker"])(
    "cannot recover native %s after global/prototype tampering", async (name) => {
      const page = await openEngine();
      const original = page.networkConstructors[name];
      Reflect.set(page.context, name, original);
      Reflect.deleteProperty(page.context, name);
      try { Object.defineProperty(page.context, name, { value: original, writable: true, configurable: true }); } catch { /* frozen */ }
      const prototype = Object.create(Object.getPrototypeOf(page.context));
      Object.defineProperty(prototype, name, { value: original });
      Object.setPrototypeOf(page.context, prototype);
      expect(() => new Script(`new ${name}("https://network.audit.invalid/reopen")`).runInContext(page.context)).toThrow();
      expect(original).not.toHaveBeenCalled();
    },
  );

  it("cannot recover native beacon after navigator property/prototype tampering", async () => {
    const page = await openEngine();
    const navigator = page.context.navigator;
    Reflect.set(navigator, "sendBeacon", page.sendBeacon);
    Reflect.deleteProperty(navigator, "sendBeacon");
    try { Object.defineProperty(navigator, "sendBeacon", { value: page.sendBeacon, writable: true, configurable: true }); } catch { /* frozen */ }
    const prototype = Object.create(Object.getPrototypeOf(navigator));
    Object.defineProperty(prototype, "sendBeacon", { value: page.sendBeacon });
    Object.setPrototypeOf(navigator, prototype);
    expect(() => new Script('navigator.sendBeacon("https://network.audit.invalid/reopen", "BEACON_CANARY")').runInContext(page.context)).toThrow();
    expect(page.sendBeacon).not.toHaveBeenCalled();
  });

  it.each([
    "RTCPeerConnection", "webkitRTCPeerConnection", "mozRTCPeerConnection",
    "RTCDataChannel", "RTCIceGatherer", "RTCIceTransport", "RTCDtlsTransport", "WebTransport",
  ])("cannot restore direct networking through %s", async (name) => {
    const page = await openEngine();
    const original = page.networkConstructors[name];
    Reflect.set(page.context, name, original);
    try { Object.defineProperty(page.context, name, { value: original, configurable: true, writable: true }); } catch { /* locked */ }
    const prototype = Object.create(Object.getPrototypeOf(page.context));
    Object.defineProperty(prototype, name, { value: original });
    Object.setPrototypeOf(page.context, prototype);
    expect(() => new Script(`new ${name}()`).runInContext(page.context)).toThrow();
    expect(original).not.toHaveBeenCalled();
  });

  it("keeps IPC/local loading when native DocumentStart already froze RTC APIs", async () => {
    const page = await openEngine(undefined, true);
    await page.fetch("ipc://localhost/test", { method: "POST", body: "IPC_CANARY" });
    await page.fetch("/engine/runtime.js");
    expect(page.nativeFetch).toHaveBeenCalledTimes(2);
    for (const constructor of Object.values(page.networkConstructors)) expect(constructor).not.toHaveBeenCalled();
  });

  it.each([
    "https://ipc.localhost.audit.invalid/test",
    "http://ipc.localhost@audit.invalid/test",
    "http://user:canary@ipc.localhost/test",
    "https://ipc.localhost:444/test",
    "http://ipc.localhost:81/test",
    "http://ipc.localhost./test",
    "ipc://audit.invalid/test",
    "ipc://localhost:99/test",
    "ipc://canary@localhost/test",
    "ftp://ipc.localhost/test",
    "//audit.invalid/test",
    "/\\audit.invalid/test",
    "https://api.audit.invalid/test",
  ])("rejects disguised/non-IPC endpoint %s without native dispatch", async (url) => {
    const page = await openEngine();
    await expect(page.fetch(url, { method: "POST", body: "NETWORK_CANARY" })).rejects.toThrow();
    expect(page.nativeFetch).not.toHaveBeenCalled();
  });

  it.each([
    "http://ipc.localhost/test", "http://ipc.localhost:80/test",
    "https://ipc.localhost/test", "https://ipc.localhost:443/test", "ipc://localhost/test",
    "/engine/runtime.js", "./runtime.js", "http://tauri.localhost/engine/runtime.json",
  ])("keeps genuine IPC and same-origin endpoint %s", async (url) => {
    const page = await openEngine();
    await page.fetch(url, { method: "POST", body: "IPC_CANARY" });
    expect(page.nativeFetch).toHaveBeenCalledOnce();
    const [input, init] = page.nativeFetch.mock.calls[0];
    expect(String(input)).toBe(new URL(url, "http://tauri.localhost/source-engine/index.html").href);
    expect(init).toMatchObject({ method: "POST", body: "IPC_CANARY", redirect: "error" });
  });

  it("validates real URL/Request inputs but rejects coercion and .url spoofing", async () => {
    const page = await openEngine();
    await page.fetch(new URL("http://ipc.localhost/test"));
    await page.fetch(new Request("https://ipc.localhost/test", { method: "POST", body: "IPC_CANARY" }));
    expect(page.nativeFetch).toHaveBeenCalledTimes(2);
    await expect(page.fetch(new Request("https://ipc.localhost.audit.invalid/test"))).rejects.toThrow();
    const disguised = { url: "http://ipc.localhost/test", toString: () => "https://audit.invalid/test" };
    await expect(page.fetch(disguised as unknown as Request)).rejects.toThrow();
    expect(page.nativeFetch).toHaveBeenCalledTimes(2);
  });

  it("cannot reopen native network access by replacing URL prototype getters", async () => {
    const page = await openEngine();
    const descriptor = Object.getOwnPropertyDescriptor(URL.prototype, "hostname")!;
    try {
      Object.defineProperty(URL.prototype, "hostname", { configurable: true, get: () => "ipc.localhost" });
      await expect(page.fetch("https://api.audit.invalid/test")).rejects.toThrow();
      expect(page.nativeFetch).not.toHaveBeenCalled();
    } finally {
      Object.defineProperty(URL.prototype, "hostname", descriptor);
    }
  });

  it("does not equate two opaque custom-scheme origins ('null')", async () => {
    const page = await openEngine("qtres://localhost/source-engine/index.html");
    await page.fetch("/engine/runtime.json");
    await page.fetch("qtres://localhost/engine/runtime.json");
    await expect(page.fetch("qtres://audit.invalid/engine/runtime.json")).rejects.toThrow();
    await expect(page.fetch("other://localhost/engine/runtime.json")).rejects.toThrow();
    expect(page.nativeFetch).toHaveBeenCalledTimes(2);
  });
});

it("inspects MusicFree in the shipped VM and removes its data source on lock", async () => {
  const plugin = "module.exports={platform:'测试音乐',version:'2.1.0',search(query){" +
    "if(typeof __TAURI_INTERNALS__!=='undefined'||typeof window!=='undefined')throw Error('host');" +
    "return {data:[{id:'1',title:query,artist:'测试人'}]}}};";
  const page = await openEngine(undefined, false, plugin);
  const call = async (entry: string, args: Record<string, unknown> = {}) => {
    const answer = await page.send({kind:"invoke", entry, args});
    expect(answer.error).toBeUndefined();
    return JSON.parse(String(answer.result));
  };
  const { manifest } = await call("inspectExternalPlugin", { token:"preview" });
  expect(manifest.format).toBe("musicfree");
  page.state.plugins = [{ enabled:true, manifest }];
  await page.refresh();
  expect((await call("search", {source:manifest.platform, keyword:"搜索测试"})).list[0].name).toBe("搜索测试");
  page.state.plugins = [{ enabled:true, locked:true, manifest }];
  await page.refresh();
  expect((await call("sourceRegistry")).sources).toHaveLength(0);
  expect(page.nativeFetch).not.toHaveBeenCalled();
});
