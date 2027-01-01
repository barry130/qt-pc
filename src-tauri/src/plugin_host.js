// QuietMusic plugin host, API 2. Portable source shared by WebView and the SDK.
// Only the native installer can supply an official factory. HTTP descriptors are always data.
(function (root) {
  "use strict";
  const own = (obj, key) => obj != null && Object.prototype.hasOwnProperty.call(obj, key);
  const list = value => Array.isArray(value) ? value : [];
  const distinct = items => [...new Set(items)];
  const record = value => value !== null && typeof value === "object" && !Array.isArray(value);
  const string = value => typeof value === "number" || typeof value === "string" ? String(value) : "";
  const invalidKey = key => ["__proto__", "constructor", "prototype"].includes(key);
  const validId = value => typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,79}$/.test(value) && !invalidKey(value);
  const short = (value, max = 128) => typeof value === "string" && value.trim().length > 0 && value.length <= max;
  const reserved = ["wyy", "qq", "kw", "kg", "bili", "migu", "bd", "qs"];
  const ordinary = ["128", "320", "flac", "flac24bit"];
  const qualityOptions = ordinary.map((id, i) => ({ id, name: ["标准 128k", "高品 320k", "无损 FLAC", "母带 24bit"][i] }));
  const capabilities = {
    search: "search", searchArtists: "artist", artistSongs: "artist", searchAlbums: "album", albumDetail: "album",
    searchPlaylists: "playlists", playlistCategories: "playlists", playlistDetail: "playlists",
    recommendations: "playlists", charts: "charts", chartDetail: "charts", audioChartPrograms: "charts",
    audioProgramDetail: "charts", latest: "latest", hotWords: "hotWords", lyric: "lyric", cover: "cover",
    accountFmNext: "account", accountDailySongs: "account", accountPlaylists: "account",
  };
  const accountEntries = ["authQrCreate", "authQrPoll", "authQrCompleteVerification", "authImportCookie",
    "authUser", "authSendSms", "authDailyCheckIn", "authLoginByPhone", "authLoginByPassword"];
  const check = (test, message) => { if (!test) throw new Error(message); };
  const keyOf = item => item.platform + "/" + item.lineId;
  const allowedFields = ["id", "musicId", "name", "singer", "album", "interval", "isrc", "version",
    "quality", "platform", "keyword", "page", "size"];
  const safePath = value => typeof value === "string" && value.length <= 200 &&
    (value === "" || value.split(".").every(k => /^[\w-]+$/.test(k) && !invalidKey(k)));
  const defaultFallback = {
    wyy: ["kw"], kw: ["wyy"], kg: ["kw", "wyy"], qq: ["kw", "wyy"], migu: ["kw", "wyy"],
  };

  function at(value, path) {
    if (!path) return value;
    check(safePath(path), "无效的响应路径");
    for (const key of path.split(".")) {
      if (!own(value, key)) return undefined;
      value = value[key];
    }
    return value;
  }

  // JavaScriptCore on mobile has no browser URL class. Native networking also
  // validates the resolved target.
  function absoluteUrl(value) {
    if (typeof URL === "function") return new URL(value);
    check(!/[\s\\\u0000-\u001f]/.test(value), "地址无效");
    const parts = /^(https?):\/\/([a-z0-9.-]+)(?::(\d+))?(?:[/?#]|$)/i.exec(value);
    check(parts && parts[2].split(".").every(label => label && !/^-|-$/.test(label)), "地址无效");
    const protocol = parts[1].toLowerCase() + ":";
    const port = parts[3] === (protocol === "https:" ? "443" : "80") ? "" : parts[3] || "";
    return { protocol, hostname: parts[2].toLowerCase(), port };
  }

  function media(value) {
    if (typeof value !== "string" || value.length > 16384 || /[\r\n\\]/.test(value)) return "";
    try {
      const url = absoluteUrl(value);
      return /^(http|https):$/.test(url.protocol) && !url.username && !url.password ? value : "";
    } catch { return ""; }
  }

  function template(value, args, encode) {
    check(typeof value === "string" && value.length <= 4096, "请求模板无效");
    return value.replace(/\{([^{}]+)\}/g, (_, key) => {
      check(allowedFields.includes(key), "请求模板字段未授权");
      const raw = string(args[key]);
      return encode ? encodeURIComponent(raw) : raw;
    });
  }

  function validateEndpoint(rule, domains) {
    check(record(rule) && ["GET", "POST"].includes(rule.method || "GET"), "仅支持 GET 或 POST");
    check(/^https:\/\/[^/?#{}\\@]+(?:[/?]|$)/i.test(rule.url) && !/[\r\n\\#]/.test(rule.url), "请填写固定域名的 HTTPS 地址");
    const url = absoluteUrl(template(rule.url, {}, true));
    check(url.protocol === "https:" && !url.username && !url.password && !url.port, "地址只能使用 HTTPS 默认端口");
    check(url.hostname.includes(".") && !/^(?:\d+\.){3}\d+$|(?:^|\.)(?:localhost|local|internal)$/i.test(url.hostname),
      "请使用公网域名");
    if (domains) check(domains.includes(url.hostname), "请求超出声明的域名");
    if (rule.body != null) {
      check(rule.method === "POST" && record(rule.body) && Object.keys(rule.body).length <= 30, "请填写 JSON 对象作为 POST 参数");
      for (const [key, value] of Object.entries(rule.body)) {
        check(validId(key), "无效的参数名");
        template(value, {}, false);
      }
    }
    check(rule.path === undefined || safePath(rule.path), "无效的结果路径");
    if (rule.fields != null) {
      check(record(rule.fields) && Object.values(rule.fields).every(safePath), "无效的映射字段");
    }
    const keys = ["url", "method", "body", "path", "fields", "qualityMap"];
    check(Object.keys(rule).every(key => keys.includes(key)), "声明中存在未授权的请求选项");
    if (rule.qualityMap !== undefined) check(record(rule.qualityMap) && Object.entries(rule.qualityMap)
      .every(([key, value]) => validId(key) && short(value)), "音质参数映射无效");
    return url.hostname;
  }

  function validateLine(line, http, domains) {
    check(record(line) && validId(line.id) && short(line.name), "无效的线路标识或名称");
    check(Array.isArray(line.qualities) && line.qualities.length > 0 && line.qualities.length <= 32 &&
      line.qualities.every(validId), "请指定支持的音质");
    if (line.systems != null) check(Array.isArray(line.systems) && line.systems.every(Number.isSafeInteger), "无效的系统列表");
    if (http) {
      check(!line.requiresLogin && (!line.kind || line.kind === "http") && !line.id.startsWith("official:"), "自定义线路仅允许匿名请求");
      validateEndpoint(line.request, domains);
    }
    return line;
  }

  function validateManifest(meta) {
    check(record(meta) && meta.apiVersion === 2 && ["script", "http", "lx", "musicfree"].includes(meta.format), "仅支持 API 2 平台插件");
    check(/^[a-z][a-z0-9_-]{0,31}$/.test(meta.platform) && validId(meta.platform) &&
      !["local", "podcast", "broadcast", "all", "aggregate", "download", "file"].includes(meta.platform) && validId(meta.id) && short(meta.name), "无效的平台或插件标识");
    check(Number.isSafeInteger(meta.versionCode) && meta.versionCode > 0 && short(meta.versionName), "无效的插件版本");
    check(Array.isArray(meta.systems) && meta.systems.length > 0 && meta.systems.every(Number.isSafeInteger), "未声明支持的系统");
    check(Array.isArray(meta.permissions) && meta.permissions.every(p => ["network", "account"].includes(p)), "无效的插件权限");
    const http = meta.format === "http";
    const external = meta.format === "lx" || meta.format === "musicfree";
    if (external) {
      const prefix = meta.format === "lx" ? "lx" : "mf";
      const hash = meta.id.slice(3);
      check(/^[a-f0-9]{20}$/.test(hash) && meta.id === prefix + "." + hash && meta.platform === prefix + "_" + hash &&
        !meta.auth && meta.permissions.length === 1 && meta.permissions[0] === "network", "外部脚本身份或权限无效");
      if (prefix === "mf") check(record(meta.data) && Array.isArray(meta.methods), "MusicFree 数据能力无效");
    } else if (http) {
      check(!reserved.includes(meta.platform) && !/^quietmusic\./i.test(meta.id) && !meta.auth &&
        meta.permissions.length === 1 && meta.permissions[0] === "network", "HTTP 插件不能占用官方平台或请求账号权限");
      check(Array.isArray(meta.domains) && meta.domains.length > 0 && meta.domains.length <= 20 &&
        meta.domains.every(domain => /^[a-z0-9.-]+\.[a-z]{2,}$/i.test(domain)), "请声明网络域名");
      check(record(meta.data || {}) && Object.keys(meta.data || {}).every(key => ["search", "lyric", "cover"].includes(key)),
        "HTTP 插件只支持搜索、歌词和封面数据");
      for (const rule of Object.values(meta.data || {})) validateEndpoint(rule, meta.domains);
    } else {
      check(meta.id === "quietmusic." + meta.platform, "可执行插件必须使用官方标识");
    }
    check(Array.isArray(meta.lines) && meta.lines.length <= 64 && (meta.lines.length || Object.keys(meta.data || {}).length),
      "插件应声明数据接口或播放线路");
    const ids = new Set();
    for (const line of meta.lines) {
      validateLine(line, http, meta.domains);
      if (external) {
        const key = meta.id.replace(".", ":");
        const target = { wy: "wyy", tx: "qq", kg: "kg", kw: "kw", mg: "migu" };
        check(!line.requiresLogin && !line.request && line.kind === meta.format && line.qualities.every(q => ordinary.includes(q)) &&
          (meta.format === "lx" ? own(target, line.lxSource) && target[line.lxSource] === line.targetPlatform &&
            line.id === key + ":" + line.targetPlatform : line.id === key), "外部脚本线路声明无效");
      }
      check(!ids.has(line.id), "重复的线路标识 " + line.id);
      ids.add(line.id);
    }
    return meta;
  }

  function validateRoute(route, manifest) {
    check(record(route), "无效的路由设置");
    const local = new Set(list(manifest?.lines).map(item => item.id));
    check(route.customLines === undefined || Array.isArray(route.customLines) && route.customLines.length <= 24, "最多添加 24 条自定义线路");
    for (const line of list(route.customLines)) {
      validateLine(line, true);
      check(line.id.startsWith("user:") && !local.has(line.id), "自定义线路标识重复或无效");
      local.add(line.id);
    }
    if (route.strategy != null) check(["original", "quality", "strict", "custom"].includes(route.strategy), "换源策略无效");
    for (const key of ["order", "disabled", "noBorrow", "noDownload", "disabledData"]) {
      if (route[key] != null) check(Array.isArray(route[key]) && route[key].every(validId), "无效的线路或数据列表");
    }
    for (const key of ["byQuality", "byPurpose", "dataOrder"]) {
      if (route[key] != null) check(record(route[key]) && Object.entries(route[key])
        .every(([id, items]) => validId(id) && Array.isArray(items) && items.every(validId)), "无效的优先级");
    }
    for (const key of ["fallback", "customOrder"]) {
      if (route[key] != null) check(Array.isArray(route[key]) && route[key].length <= 128 &&
        route[key].every(item => validId(item?.platform) && validId(item?.lineId) &&
          (item.quality == null || validId(item.quality))), "无效的换源规则");
    }
    return route;
  }

  async function httpRequest(rule, args, request, domains) {
    const domain = validateEndpoint(rule, domains);
    const url = template(rule.url, args, true);
    check(absoluteUrl(url).hostname === domain, "请求域名不符");
    const options = { method: rule.method || "GET", timeoutMs: 4500, redirect: "manual" };
    if (rule.body) {
      options.headers = { "Content-Type": "application/json" };
      options.body = JSON.stringify(Object.fromEntries(Object.entries(rule.body).map(([key, value]) =>
        [key, template(value, args, false)])));
    }
    const response = await request(url, options);
    check(response.statusCode >= 200 && response.statusCode < 300, "自定义接口响应异常");
    let body = response.body;
    if (typeof body === "string" && /^\s*[\[{]/.test(body)) body = JSON.parse(body);
    return at(body, rule.path);
  }

  async function httpData(meta, entry, args, request) {
    if (entry === "getSourceQualities") return { mode: "platform", qualities: [], aliases: {} };
    const rule = meta.data?.[entry];
    check(rule && ["search", "lyric", "cover"].includes(entry), "该插件未提供所需数据");
    const data = await httpRequest(rule, { ...args, ...args.song, platform: meta.platform }, request, meta.domains);
    const field = (obj, key) => string(at(obj, rule.fields?.[key] ?? key));
    if (entry === "cover") return { url: media(typeof data === "string" ? data : field(data, "url")) };
    if (entry === "lyric") return {
      lyric: typeof data === "string" ? data : field(data, "lyric"), translation: field(data, "translation"),
      wordByWord: field(data, "wordByWord"), romanization: field(data, "romanization"),
    };
    const songs = list(data).slice(0, 200).map(item => ({
      id: field(item, "id"), name: field(item, "name"), singer: field(item, "singer"),
      album: field(item, "album"), picUrl: media(field(item, "picUrl")), interval: Number(field(item, "interval")) || 0,
      version: field(item, "version"), isrc: field(item, "isrc"), musicId: field(item, "musicId") || null,
    })).filter(song => song.id && song.name);
    return { list: songs };
  }

  // Explicit public IDs keep request templates, credentials and third-party identifiers local.
  // The service enforces the same contract. Unknown IDs survive imports at their original position.
  const publicLines = {
    wyy: ["official:wyy", "wyy-nianxin", "wyy-bileizhen"],
    qq: ["official:qq", "qq-vkeys-flac", "qq-vkeys-hires", "qq-tang", "qq-vkeys-128", "qq-xunhuisi", "qq-vkeys-320"],
    kw: ["official:kw", "kw-core", "kw-mobile"],
    kg: ["official:kg", "kg-xinghai", "kg-core"],
    bili: ["official:bili", "bili-core"],
    migu: ["migu-core"],
    bd: ["bd-core"],
    qs: ["qs-molan", "qs-core"],
  };
  const publicQualities = ["128", "320", "flac", "flac24bit", "standard", "higher", "exhigh", "lossless", "hires", "jyeffect", "jymaster", "Q000", "AI00"];
  const publicData = distinct(Object.values(capabilities)).filter(id => id !== "account");
  const purposes = ["play", "download", "preload"];
  const orderKeys = {
    byPurpose: [...purposes, ...purposes.flatMap(p => publicQualities.map(q => p + ":" + q))],
    byQuality: publicQualities, dataOrder: ["lyric", "cover"],
  };
  const publicLine = (platform, id) => own(publicLines, platform) && publicLines[platform].includes(id);
  const lineReference = ref => record(ref) && publicLine(ref.platform, ref.lineId) &&
    (ref.quality == null || publicQualities.includes(ref.quality));

  function portableRule(platform, route) {
    const output = {};
    if (["original", "quality", "strict", "custom"].includes(route.strategy)) output.strategy = route.strategy;
    for (const key of ["hideAggregate", "allowMatch"]) {
      if (typeof route[key] === "boolean") output[key] = route[key];
    }
    for (const key of ["order", "disabled", "noBorrow", "noDownload", "disabledData"]) {
      if (Array.isArray(route[key])) output[key] = distinct(route[key].filter(id =>
        key === "disabledData" ? publicData.includes(id) : publicLine(platform, id)));
    }
    for (const key of ["fallback", "customOrder"]) {
      if (!Array.isArray(route[key])) continue;
      output[key] = route[key].filter(lineReference).map(({ platform, lineId, quality }) =>
        quality && key === "customOrder" ? { platform, lineId, quality } : { platform, lineId });
    }
    for (const [key, allowed] of Object.entries(orderKeys)) {
      if (!record(route[key])) continue;
      output[key] = {};
      for (const id of allowed) {
        const values = route[key][id];
        if (Array.isArray(values)) output[key][id] = distinct(values.filter(item =>
          key === "dataOrder" ? reserved.includes(item) : publicLine(platform, item)));
      }
    }
    return output;
  }

  function publicRoutes(routes) {
    check(record(routes), "无效的线路设置");
    return Object.fromEntries(reserved.filter(id => own(routes, id) && record(routes[id]))
      .map(id => [id, portableRule(id, routes[id])]));
  }

  function replacePublic(previous, incoming, shared) {
    // Replace just the public positions, never reorder local-only entries relative to one another.
    const next = list(incoming);
    const result = [];
    let position = 0;
    for (const value of list(previous)) {
      if (!shared(value)) result.push(value);
      else if (position < next.length) result.push(next[position++]);
    }
    result.push(...next.slice(position));
    return result.length || Array.isArray(incoming) ? result : undefined;
  }

  function mergePublicRoutes(routes, incoming) {
    const result = { ...routes };
    for (const [id, value] of Object.entries(publicRoutes(incoming))) {
      const old = routes[id] || {};
      const rule = { ...old };
      const localLine = key => publicLine(id, key);
      for (const key of ["strategy", "hideAggregate", "allowMatch"]) rule[key] = value[key];
      for (const key of ["order", "disabled", "noBorrow", "noDownload"]) {
        rule[key] = replacePublic(old[key], value[key], localLine);
      }
      rule.disabledData = replacePublic(old.disabledData, value.disabledData, name => publicData.includes(name));
      for (const key of ["fallback", "customOrder"]) {
        rule[key] = replacePublic(old[key], value[key], lineReference);
        check(list(rule[key]).length <= 128, "合并后换源规则超过 128 条");
      }
      for (const [key, allowed] of Object.entries(orderKeys)) {
        const group = { ...old[key] };
        for (const name of allowed) {
          const entries = replacePublic(group[name], value[key]?.[name],
            key === "dataOrder" ? target => reserved.includes(target) : localLine);
          if (entries) group[name] = entries;
          else delete group[name];
        }
        rule[key] = Object.keys(group).length ? group : undefined;
      }
      result[id] = validateRoute(rule);
    }
    return result;
  }

  function defaultRoutes(platform) {
    return list(own(defaultFallback, platform) && defaultFallback[platform]).map(target =>
      ({ platform: target, lineId: target === "kw" ? "kw-core" : "wyy-nianxin" }));
  }

  function fallbackMatch(hits, song) {
    const normalize = text => string(text).toLowerCase().replace(/\s+/g, "");
    const exact = (a, b) => normalize(a) === normalize(b);
    if (!normalize(song.name) || !normalize(song.singer) || /^(unknown|群星|未知歌手)$/i.test(song.singer)) return null;
    return hits.find(hit => hit.id && exact(hit.name, song.name) && exact(hit.singer, song.singer) &&
      exact(hit.version, song.version) && !(hit.isrc && song.isrc && !exact(hit.isrc, song.isrc)) &&
      !(hit.interval && song.interval && hit.durationReliable !== false && song.durationReliable !== false &&
        Math.abs(hit.interval - song.interval) > 12)) || null;
  }

  function timeout(task, ms) {
    let timer;
    const limit = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("请求超时")), Math.max(1, ms));
    });
    return Promise.race([task, limit]).finally(() => clearTimeout(timer));
  }

  function remember(map, key, value) {
    map.set(key, value);
    if (map.size > 256) map.delete(map.keys().next().value);
  }

  function create(options) {
    const { platform, request, load } = options;
    const plugins = new Map();
    const factories = new Map();
    const running = new Map();
    const results = new Map();
    const statuses = new Map();
    const accounts = new Set();
    const routes = options.routes || {};
    let policy = { version: 1, enabled: null, order: [] };
    let epoch = 0;
    const authRevisions = new Map();
    const authWrites = new Map();
    const revision = key => authRevisions.get(key) || 0;
    // A playback permission change must not discard in-flight account metadata, or vice versa.
    const capture = (ids, scope) => ({
      epoch, accounts: distinct(ids).map(id => {
        const key = scope + "/" + id;
        return [key, revision(key)];
      }),
    });
    let disposed = false;

    const pluginIds = new Set();
    for (const slot of list(options.plugins)) {
      const meta = validateManifest(slot.manifest);
      check(!plugins.has(meta.platform) && !pluginIds.has(meta.id), "平台或插件重复 " + meta.platform);
      pluginIds.add(meta.id);
      validateRoute(routes[meta.platform] || {}, meta);
      plugins.set(meta.platform, slot);
    }
    const metadata = id => plugins.get(id)?.manifest;
    const route = id => own(routes, id) ? routes[id] : {};
    const allowed = id => plugins.has(id) && plugins.get(id).enabled !== false && metadata(id).systems.includes(platform) &&
      (policy.enabled === null || policy.enabled.includes(id));
    const available = id => {
      check(!disposed && allowed(id), "音乐源未安装或已关闭：" + id);
      return metadata(id);
    };
    const current = token => check(!disposed && (typeof token === "number" ? token === epoch :
      token.epoch === epoch && token.accounts.every(([id, version]) => revision(id) === version)), "音乐源设置已变化，请重试");
    const invalidate = (ids, scope) => {
      if (ids) {
        for (const id of ids) {
          const key = scope + "/" + id;
          authRevisions.set(key, revision(key) + 1);
        }
        if (scope === "meta") return;
      } else epoch++;
      running.clear();
      results.clear();
      statuses.clear();
    };
    const ordered = () => distinct([...policy.order, ...plugins.keys()]).filter(id => allowed(id) && metadata(id).format !== "lx");
    const lxSlots = [...plugins.values()].filter(slot => slot.manifest.format === "lx" && slot.enabled !== false && slot.manifest.systems.includes(platform));
    async function external(meta) {
      const compat = options.compat || root.QuietMusicCompat;
      check(compat && options.loadExternal && ["lx", "musicfree"].includes(meta.format), "第三方插件引擎不可用");
      const source = await options.loadExternal(meta.id);
      check(!disposed && typeof source === "string" && source.length, "插件已锁定或关闭");
      return { compat, source };
    }
    const api = async id => {
      const meta = available(id);
      check(meta.format === "script", "仅签名插件可用");
      if (!factories.has(id)) {
        const factory = Promise.resolve().then(async () => {
          const plugin = await load(meta.id);
          available(id);
          check(typeof plugin?.create === "function" && typeof plugin.describe === "function", "插件接口缺失");
          const descriptor = plugin.describe();
          check(Array.isArray(descriptor?.lines) && descriptor.lines.length === meta.lines.length &&
            descriptor.lines.every((line, index) => {
              const expected = meta.lines[index];
              return line.id === expected.id && line.kind === expected.kind &&
                !!line.requiresLogin === !!expected.requiresLogin &&
                JSON.stringify(line.qualities) === JSON.stringify(expected.qualities);
            }), "插件线路与清单不一致");
          const instance = plugin.create({ platform, request: (url, options) => {
            available(id);
            return request(url, options);
          } });
          check(typeof instance?.data?.setSourcePolicy === "function" && typeof instance.resolve === "function",
            "插件缺少数据或播放接口");
          await instance.data.setSourcePolicy(policy);
          available(id);
          return instance;
        });
        factories.set(id, factory);
        factory.then(() => {
          if (!disposed && allowed(id)) options.onLoad?.(meta.id, true);
        }, () => {
          if (factories.get(id) !== factory) return;
          factories.delete(id);
          if (!disposed && allowed(id)) options.onLoad?.(meta.id, false);
        });
      }
      return factories.get(id);
    };
    async function tools(preferred) {
      const candidates = distinct([preferred, ...ordered()]);
      for (const id of candidates) {
        if (!allowed(id) || metadata(id).format !== "script") continue;
        try { return await api(id); } catch { /* Another installed plugin can provide shared pure functions. */ }
      }
      return null;
    }

    function canUse(id, entry) {
      if (!allowed(id)) return false;
      const meta = metadata(id);
      const feature = capabilities[entry] || entry;
      const disabled = list(route(id).disabledData);
      if (disabled.includes(entry) || disabled.includes(feature)) return false;
      if (entry === "getSourceQualities") return true;
      if (meta.format === "lx") return false;
      if (meta.format === "musicfree") return !accountEntries.includes(entry) && feature !== "account" && meta.data?.[entry] === true;
      if (meta.format === "http") return !!meta.data?.[entry];
      if (accountEntries.includes(entry) || feature === "account") return !disabled.includes("account") && !!meta.auth && meta.permissions.includes("account");
      // Discovery can be absent while an existing album, chart or playlist remains readable.
      return ["playlistDetail", "albumDetail", "artistSongs", "chartDetail", "audioProgramDetail"].includes(entry) ||
        meta.features?.[feature] !== false;
    }

    function allLines(id) {
      const meta = metadata(id);
      // Signed v2 manifests can still contain input aliases alongside their native tiers.
      // Normalize a view only, preserving the signed descriptor for load-time verification.
      const profile = list(meta?.auth?.officialQualities);
      const lines = list(meta?.lines).map(line => {
        if (!line.requiresLogin || !profile.length) return line;
        const qualities = profile.map(item => item.id).filter(key => line.qualities.includes(key));
        return { ...line, qualities };
      });
      const extensions = lxSlots.flatMap(({ manifest }) => manifest.lines.filter(line => line.targetPlatform === id)
        .map(line => ({ ...line, provider: manifest.platform })));
      return [...lines, ...extensions, ...list(route(id).customLines).map(line => ({ ...line, kind: "http", custom: true }))];
    }

    function registry() {
      const sources = [...plugins.values()].filter(slot => slot.manifest.format !== "lx" && slot.enabled !== false &&
        slot.manifest.systems.includes(platform)).map(({ manifest: meta, enabled }) => {
        const http = meta.format === "http";
        const info = http ? { name: meta.name, short: meta.short || meta.name, color: meta.color,
          latestUsesOffset: false, qualities: distinct(allLines(meta.platform).flatMap(line => line.qualities)) } : meta;
        const features = { ...info.features };
        for (const name of ["search", "lyric", "cover", "latest", "charts", "playlists", "artist", "album", "hotWords"]) {
          if (http) features[name] = !!meta.data?.[name];
          if (list(route(meta.platform).disabledData).includes(name)) features[name] = false;
        }
        const lines = allLines(meta.platform).filter(line => !line.systems || line.systems.includes(platform))
          .map(({ request: unused, ...line }) => line);
        const qualities = distinct([...list(info.qualities), ...lines.filter(line => !line.requiresLogin).flatMap(line => line.qualities)]);
        const auth = list(route(meta.platform).disabledData).includes("account") ? undefined : info.auth;
        return { ...info, auth, lines, qualities, id: meta.platform, pluginId: meta.id,
          enabled: enabled !== false && meta.systems.includes(platform), features };
      });
      const all = new Map(qualityOptions.map(item => [item.id, item]));
      for (const { manifest, enabled } of plugins.values()) {
        if (enabled === false || !manifest.systems.includes(platform)) continue;
        for (const item of list(manifest.qualityOptions)) if (validId(item.id)) all.set(item.id, item);
        for (const line of allLines(manifest.platform)) for (const id of line.qualities) {
          if (!all.has(id) && !line.requiresLogin) all.set(id, { id, name: id });
        }
      }
      return { sources, qualities: [...all.values()], sourcePolicyVersion: 1, hostApiVersion: 2 };
    }

    async function data(id, entry, args) {
      const meta = available(id);
      check(canUse(id, entry), "当前平台未启用此数据功能");
      const token = capture([id], "meta");
      let value;
      if (meta.format === "http") value = await httpData(meta, entry, args, request);
      else if (meta.format === "musicfree") {
        const { compat, source } = await external(meta);
        current(token);
        value = await compat.data(source, meta, entry, args, (url, opts) => { current(token); return request(url, opts); }, platform);
      } else {
        const pending = authWrites.get("meta/" + id);
        if (pending) await pending;
        current(token);
        const instance = await api(id);
        current(token);
        value = JSON.parse(await instance.data[entry]({ ...args, source: id }));
      }
      current(token);
      return value;
    }

    async function batches(entry, args, requireSuccess = false) {
      const selected = list(args.sources);
      const ids = ordered().filter(id => canUse(id, entry) && route(id).hideAggregate !== true &&
        (!selected.length || selected.includes(id)));
      const results = await Promise.allSettled(ids.map(id => {
        const params = entry === "latest" ? { limit: Math.ceil(Number(args.limit ?? 30) / ids.length) + 1,
          offset: metadata(id).latestUsesOffset ? Number(args.offset || 0) : 0 } : args;
        return timeout(data(id, entry, params), 6000);
      }));
      if (requireSuccess && results.length && results.every(result => result.status === "rejected")) {
        throw new Error("所有参与搜索的音源均搜索失败，请重试");
      }
      return results.flatMap((result, index) => result.status !== "fulfilled" ? [] :
        [{ source: ids[index], list: list(result.value?.list) }]);
    }

    async function aggregate(entry, args) {
      const items = await batches(entry, args);
      if (entry === "charts") return { list: items.flatMap(item => item.list) };
      if (entry === "hotWords") return { list: distinct(items.flatMap(item => item.list)).slice(0, 30) };
      const songs = [];
      const max = Math.max(0, ...items.map(item => item.list.length));
      for (let i = 0; i < max; i++) for (const item of items) {
        if (songs.length >= (args.limit ?? 30)) return { list: songs };
        if (item.list[i]) songs.push({ ...item.list[i], platform: item.source });
      }
      return { list: songs };
    }

    async function searchMerged(args) {
      const items = await batches("search", args, true);
      const helpers = await tools(items[0]?.source);
      const size = Number(args.size ?? 30);
      const full = size > 0 && items.some(item => item.list.length >= size);
      if (helpers) return { list: helpers.mergeSearchResults(items, string(args.keyword), {
        preferSource: policy.order.length ? undefined : args.preferSource, dropJunk: args.dropJunk, limit: args.limit,
      }), full };
      const merged = items.flatMap(item => item.list.map(song => ({ source: item.source, song })));
      return { list: merged.slice(0, args.limit ?? merged.length), full };
    }

    async function searchMany(args) {
      const helpers = await tools();
      const run = keyword => batches("search", { ...args, keyword });
      const keywords = distinct(list(args.keywords).map(value => string(value).trim()).filter(Boolean));
      if (helpers) return helpers.runKeywordSearches(run, keywords, { concurrency: args.concurrency, budgetMs: args.budgetMs });
      const groups = [];
      const end = Date.now() + Math.min(18000, Math.max(1000, Number(args.budgetMs) || 15000));
      for (const keyword of keywords.slice(0, 32)) {
        if (Date.now() >= end) break;
        const batches = await run(keyword);
        groups.push({ keyword, batches, ok: !!batches.length });
      }
      return { groups, truncated: groups.length < keywords.length,
        merged: groups.flatMap(group => group.batches.flatMap(batch => batch.list.map(song => ({ source: batch.source, song })))) };
    }

    async function matchingSong(id, original, supplied) {
      const helpers = await tools(id);
      const match = helpers?.match || fallbackMatch;
      check(canUse(id, "search") && route(id).allowMatch !== false, "备用平台未启用同曲匹配");
      if (supplied && supplied.id) {
        check(match([supplied], original), "未匹配到相同录音");
        return supplied;
      }
      const keyword = [original.name, original.singer].filter(Boolean).join(" ");
      check(keyword.trim(), "缺少同曲匹配信息");
      const { list: hits } = await data(id, "search", { keyword, page: 1, size: 20 });
      const target = match(list(hits), original);
      check(target?.id, "未匹配到相同录音");
      return target;
    }

    async function resource(entry, args) {
      const source = args.source;
      available(source);
      const configured = route(source).dataOrder?.[entry];
      const defaults = [source];
      if (source !== "bili" && (entry === "cover" || source === "kg")) defaults.push("wyy");
      const ids = Array.isArray(configured) ? configured : defaults;
      const token = epoch;
      for (const id of distinct(ids)) {
        if (!canUse(id, entry) || (id !== source && (source === "bili" || id === "bili"))) continue;
        try {
          const song = id === source ? args.song : await timeout(matchingSong(id, args.song), 3000);
          current(token);
          const result = await timeout(data(id, entry, { song }), 5000);
          if (entry === "cover" ? media(result.url) : result.lyric || result.wordByWord) {
            return { ...result, dataSource: id };
          }
        } catch { current(token); }
      }
      return entry === "cover" ? { url: "" } : { lyric: "", translation: "" };
    }

    async function parseSheet(args) {
      const text = string(args.text).trim();
      const url = /https?:\/\/[^\s]+/i.exec(text)?.[0];
      let id = args.source;
      if (url) {
        let host;
        try { host = absoluteUrl(url).hostname.toLowerCase(); } catch { return null; }
        id = ordered().find(key => list(metadata(key).sheetHosts).some(domain => host === domain || host.endsWith("." + domain)));
      } else if (/^(gcid_|collection_)/.test(text)) id = "kg";
      else if (!id) id = /^\d+$/.test(text) ? "wyy" : "kg";
      if (!allowed(id) || metadata(id).format !== "script" || !canUse(id, "playlistDetail")) return null;
      const result = await data(id, "parseSheet", { text });
      return result?.platform === id ? result : null;
    }

    const equivalent = (id, quality) => {
      const aliases = metadata(id)?.auth?.officialAliases || {};
      if (ordinary.includes(quality)) return quality;
      return ordinary.find(key => aliases[key] === quality) || quality;
    };

    function targetQualities(origin, target, line, tier) {
      const aliases = metadata(target)?.auth?.officialAliases;
      return distinct(tier.flatMap(key => {
        const mapped = equivalent(origin, key);
        const candidates = origin === target ? [key, mapped] : [mapped];
        if (!line.requiresLogin) return candidates;
        // A legacy alias can be a downgrade (e.g. 24-bit -> 16-bit). Only accept it
        // in its actual tier so a strict request never silently falls through.
        const native = own(aliases, mapped) ? aliases[mapped] : mapped;
        return [native, ...candidates].filter(id => equivalent(target, id) === mapped);
      }));
    }

    function rankedLines(id, quality, purpose) {
      const prefs = route(id);
      const lines = allLines(id);
      const order = distinct([...list(prefs.byPurpose?.[purpose + ":" + quality]),
        ...list(prefs.byQuality?.[quality]), ...list(prefs.byPurpose?.[purpose]), ...list(prefs.order),
        ...lines.map(line => line.id)]);
      return order.map(key => lines.find(line => line.id === key)).filter(line => line &&
        (!line.systems || line.systems.includes(platform)) && !list(prefs.disabled).includes(line.id) &&
        !(purpose === "download" && (line.download === false || list(prefs.noDownload).includes(line.id))) &&
        (!line.requiresLogin || accounts.has(id)));
    }

    function candidates(args, quality = args.quality) {
      const id = args.platform;
      const purpose = args.purpose || "play";
      const prefs = route(id);
      const fallback = prefs.fallback ?? defaultRoutes(id).sort((a, b) =>
        ordered().indexOf(a.platform) - ordered().indexOf(b.platform));
      const preferred = args.preferred;
      const byPlatform = new Map();
      function linesFor(target) {
        if (!byPlatform.has(target)) {
          byPlatform.set(target, new Map(rankedLines(target, quality, purpose).map(line => [line.id, line])));
        }
        return byPlatform.get(target);
      }
      const original = Array.from(linesFor(id).keys(), lineId => ({ platform: id, lineId }));
      const all = prefs.strategy === "custom" && prefs.customOrder != null ?
        prefs.customOrder : [...original, ...fallback];
      const priority = preferred?.platform ? all.filter(item => item.platform === preferred.platform &&
        (!preferred.lineId || item.lineId === preferred.lineId)) : [];
      const rules = preferred?.strict ? priority : [...priority, ...all.filter(item => !priority.includes(item))];
      const selected = [];
      for (const item of rules) {
        const target = item.platform;
        if (!allowed(target)) continue;
        const cross = target !== id;
        if (cross && (id === "bili" || target === "bili" || route(target).allowMatch === false || !canUse(target, "search") ||
            list(route(target).noBorrow).includes(item.lineId))) continue;
        if (cross && !fallback.some(ref => keyOf(ref) === keyOf(item))) continue;
        const line = linesFor(target).get(item.lineId);
        if (line && (!cross || line.borrow !== false)) selected.push({ ...item, line, cross, manual: priority.includes(item) });
      }
      return selected;
    }

    async function plan(args) {
      const meta = metadata(args.platform);
      check(meta && plugins.get(args.platform).enabled !== false && meta.systems.includes(platform), "请先安装对应的平台插件");
      check(!args.purpose || ["play", "download", "preload"].includes(args.purpose), "不支持的播放用途");
      const prefs = route(args.platform);
      // Wait only for the platforms that can participate in this request.
      if (authWrites.size) {
        const targets = [args.platform, ...(prefs.fallback ?? defaultRoutes(args.platform)).map(item => item.platform)];
        await Promise.all(distinct(targets).map(id => authWrites.get("play/" + id)));
      }
      const quality = string(args.quality) || "128";
      // A selected recording uses its own platform's quality IDs. Route permissions
      // and fallback order still belong to the original queue track.
      const preferred = args.preferred;
      const tierPlatform = (args.purpose || "play") === "play" && preferred?.targetSong &&
        allowed(preferred.platform) ? preferred.platform : args.platform;
      const helpers = allowed(tierPlatform) && metadata(tierPlatform).format === "script" ? await api(tierPlatform) : null;
      const index = ordinary.indexOf(quality);
      const tiers = helpers?.tiers(quality) || (index < 0 ? [[quality]] :
        ordinary.slice(0, index + 1).reverse().map(item => [item]));
      const useCeiling = args.ceiling && !args.preferred && !args.strictQuality && (prefs.strategy || "original") === "original";
      const start = useCeiling ? Math.max(0, tiers.findIndex(tier => tier.includes(args.ceiling))) : 0;
      const tasks = [];
      const seen = new Set();
      for (const [rank, tier] of tiers.entries()) {
        if (rank < start) continue;
        if (rank && (prefs.strategy === "strict" || args.strictQuality)) break;
        const choices = candidates(args, tier[0]);
        for (const [position, choice] of choices.entries()) {
          const { line, platform: target } = choice;
          const ids = targetQualities(tierPlatform, target, line, tier);
          if (choice.quality && !ids.includes(choice.quality) && !tier.includes(choice.quality)) continue;
          const resolved = ids.find(key => line.qualities.includes(key));
          const key = keyOf(choice) + "/" + resolved;
          if (!resolved || seen.has(key)) continue;
          seen.add(key);
          tasks.push({ ...choice, quality: resolved, rank, position });
        }
      }
      tasks.sort((a, b) => {
        if (a.manual !== b.manual) return a.manual ? -1 : 1;
        if (prefs.strategy === "custom") return a.position - b.position || a.rank - b.rank;
        if ((!prefs.strategy || prefs.strategy === "original") && a.cross !== b.cross) return a.cross ? 1 : -1;
        return a.rank - b.rank || a.position - b.position;
      });
      return { tasks, tiers };
    }

    async function probeHttp(url, song, quality) {
      const response = await request(url, { headers: { Range: "bytes=0-63" }, timeoutMs: 4000 });
      const headers = response.headers || {};
      const status = response.statusCode;
      const type = string(headers["content-type"]);
      const total = Number(/\/(\d+)$/.exec(headers["content-range"] || "")?.[1] ||
        (status === 200 ? headers["content-length"] : 0)) || null;
      const durationSec = song.durationReliable === false ? 0 : Number(song.interval || 0);
      const kbps = total && durationSec ? total * 8 / durationSec / 1000 : 0;
      const isAudio = /^audio\/|application\/octet-stream/i.test(type) || /^(ID3|fLaC|RIFF|OggS)/.test(string(response.body));
      const lossless = /flac/i.test(type) || string(response.body).startsWith("fLaC");
      const bits = Number(headers["x-qt-flac-bits"]) || null;
      const measured = lossless ? (bits >= 24 ? "flac24bit" : "flac") : kbps >= 255 ? "320" : "128";
      const preview = total && (total < 204800 || (durationSec >= 90 && kbps < 48));
      const ok = (status === 200 || status === 206) && isAudio && !preview && !record(response.body);
      const actual = ordinary.indexOf(measured) < ordinary.indexOf(quality) ? measured : quality;
      return { ok, status, total, bits, contentLength: Number(headers["content-length"]) || 0,
        audioEvidence: ok, durationSec, confirmed: ok && !!(lossless || kbps), quality: actual,
        reason: preview ? "试听片段" : "音频预检失败" };
    }

    // Official NetEase links can arrive as HTTP. Keep the signed path and
    // query byte-for-byte identical for the Range check and the player.
    function neteaseMediaUrl(url) {
      return url.replace(/^http:\/\/((?:[a-z0-9-]+\.)*music\.126\.net)(?::80)?\//i, "https://$1/");
    }

    const readableError = error => {
      const message = String(error?.message || error);
      if (/试听片段/.test(message)) return "试听片段";
      if (/证书/.test(message)) return "TLS 证书验证失败";
      if (/DNS|域名解析/i.test(message)) return "域名解析失败";
      if (/官方取链：歌曲下架/.test(message)) return "歌曲下架";
      if (/官方取链：url 为空/.test(message)) return "官方未返回播放地址";
      const code = /^(?:官方取链 code=|HTTP )(\d{3})$/.exec(message);
      if (code) return message;
      if (/^请求失败$|error sending request/i.test(message)) return "网络请求失败";
      if (/登录|会员|VIP/i.test(message)) return "需要登录或会员权限";
      if (/超时|timeout/i.test(message)) return "请求超时";
      if (/匹配|录音/.test(message)) return "未匹配到相同录音";
      if (/http|网络|连接|fetch/i.test(message)) return "网络请求失败";
      if (/预检/.test(message)) return "音频预检失败";
      return "未取得可播放地址";
    };

    async function evidence(args, actualSource, measure, failure = "") {
      const helpers = await tools(actualSource);
      if (helpers) return helpers.playbackAvailability(args.platform, args.quality, actualSource, measure, failure);
      const checkedAt = Date.now();
      const state = failure.includes("试听") ? "preview" : failure.includes("登录") ? "auth-required" :
        failure ? "unavailable" : measure?.verified ? "playable" : "unknown";
      return { state, checkedAt, expiresAt: checkedAt + (state === "playable" ? 300000 : 60000),
        requestedSource: args.platform, actualSource, quality: args.quality,
        actualQuality: measure?.actualQuality || args.quality, reason: failure || (measure?.verified ? "音频预检通过" : "完整音频证据不足") };
    }

    async function play(args, token) {
      const source = args.platform;
      const quality = args.quality;
      const original = { id: string(args.id), name: string(args.name), singer: string(args.singer),
        album: string(args.album), picUrl: "", interval: Number(args.duration ?? args.interval ?? 0),
        musicId: args.musicId, version: args.version, isrc: args.isrc, durationReliable: args.durationReliable };
      check(original.id, "缺少曲目标识");
      const { tasks, tiers } = await plan(args);
      check(tasks.length, args.preferred?.strict ? "指定的播放线路不可用" : "没有符合设置的线路，请检查登录、音质和插件设置");
      const deadline = Date.now() + 9500;
      const reserve = tasks.some(task => task.cross) && !args.preferred?.strict ? 2500 : 0;
      const matches = new Map([[source, Promise.resolve(original)]]);
      const failed = new Set();
      const errors = [];
      let officialNote = "";
      let best;
      for (const task of tasks) {
        current(token);
        const { platform: id, line, cross, rank, manual } = task;
        if (failed.has(id)) continue;
        if (Date.now() >= deadline) { errors.push("取链超时"); break; }
        if (best && best.rank < rank && best.confirmed) continue;
        if (!matches.has(id)) {
          const supplied = args.preferred?.platform === id ? args.preferred.targetSong : null;
          matches.set(id, timeout(matchingSong(id, original, supplied), Math.min(3000, deadline - Date.now())));
        }
        let song;
        try { song = await matches.get(id); }
        catch (error) { errors.push(metadata(id).name + " · " + readableError(error)); failed.add(id); continue; }
        current(token);
        if (Date.now() >= deadline) break;
        const manifest = available(id);
        const provider = line.kind === "lx" ? metadata(line.provider) : manifest.format === "musicfree" && !line.custom ? manifest : null;
        const referer = manifest.format === "script" && !line.custom && !provider ? manifest.referer || "" : "";
        const ownBudget = !cross && !manual && (route(source).strategy || "original") === "original";
        const netease = manifest.id === "quietmusic.wyy" && line.kind === "official" && line.id === "official:wyy";
        // Account lookup and the media Range check use two different hosts.
        // Share the existing route deadline, including the cross-platform reserve.
        const budget = manual && args.preferred.strict ? 8500 : netease ? 7000 : 4200;
        const attemptDeadline = Math.min(deadline - (ownBudget ? reserve : 0), Date.now() + budget);
        let stage = "取链";
        if (attemptDeadline <= Date.now()) continue;
        let cancelled = false;
        try {
          const result = await timeout((async () => {
            const instance = manifest.format === "script" ? await api(id) : null;
            const resolver = line.custom || manifest.format === "http" ? line.request : null;
            current(token);
            let value;
            if (provider) {
              const { source, compat } = await external(provider);
              current(token);
              value = await compat.play(source, provider, line, song, task.quality, (url, opts) => {
                current(token);
                check(!cancelled, "取链超时");
                return request(url, opts);
              }, platform);
            } else if (resolver) {
              value = await httpRequest(resolver, {
                ...song, platform: id, quality: resolver.qualityMap?.[task.quality] ?? task.quality,
              }, request, line.custom ? undefined : manifest.domains);
            } else {
              try {
                value = await instance.resolve(line.id, song, task.quality);
              } catch (error) {
                // A stale keep-alive can fail before any response. Only retry
                // the read-only lookup, never auth, policy, TLS or rights errors.
                const transient = /^(音源连接失败|error sending request)/i.test(String(error?.message || error));
                if (!netease || !transient || cancelled || attemptDeadline - Date.now() < 2500) throw error;
                current(token);
                value = await instance.resolve(line.id, song, task.quality);
              }
            }
            current(token);
            const raw = media(value);
            check(!cancelled && raw && Date.now() < attemptDeadline, "未取得可播放地址");
            const url = netease ? neteaseMediaUrl(raw) : raw;
            stage = "音频预检";
            const probe = instance ? await instance.probe(url, song, task.quality, referer) : await probeHttp(url, song, task.quality);
            if (netease && probe.status === 403) throw new Error("HTTP 403");
            check(probe.ok, probe.reason || "预检失败");
            const actualQuality = probe.quality || task.quality;
            const mapped = equivalent(id, actualQuality);
            const measuredRank = tiers.findIndex(tier => tier.includes(mapped) || tier.includes(actualQuality));
            const actualRank = measuredRank >= 0 ? Math.max(rank, measuredRank) : rank;
            if (route(source).strategy === "strict" || args.strictQuality) {
              check(actualRank === 0 && probe.confirmed, "未确认请求音质");
            }
            const measure = { actualQuality, size: probe.total ?? null, bits: probe.bits ?? null,
              verified: probe.audioEvidence === true && probe.total > 0 && probe.durationSec > 0 };
            const hit = { id: cross ? "cross:" + id : line.id, lineId: line.id, name: line.name,
              kind: cross ? "cross" : line.kind || "http", platform: id, targetSong: cross ? song : undefined };
            return { rank: actualRank, confirmed: !!probe.confirmed, measure,
              output: { url, source, quality, resolvedQuality: tiers[actualRank]?.[0] || task.quality, line: hit, referer, officialNote, size: measure.size,
                actualQuality, bits: measure.bits, format: probe.format } };
          })(), attemptDeadline - Date.now());
          current(token);
          if (!best || result.rank < best.rank || (result.rank === best.rank && result.confirmed && !best.confirmed)) best = result;
          if (manual || (result.rank === rank && (result.confirmed || (rank === 0 && !ordinary.includes(task.quality))))) break;
        } catch (error) {
          current(token);
          const reason = readableError(error);
          const msg = netease ? stage + "：" + reason : reason;
          if (line.requiresLogin) officialNote = msg;
          if (errors.length < 12) errors.push((manifest.short || manifest.name) + " / " + line.name + " · " + msg);
        } finally { cancelled = true; }
      }
      if (!best) {
        const transient = !errors.length || errors.every(text => /超时|网络请求失败|域名解析失败|HTTP (?:408|5\d\d)$/.test(text));
        throw new Error((transient ? "[网络] " : "") + (errors.join("；") || "请求超时"));
      }
      const availability = await evidence(args, best.output.line.platform, best.measure);
      return { ...best.output, availability };
    }

    const resultKey = args => JSON.stringify([args.platform, args.id, args.quality, args.purpose || "play", args.preferred,
      args.musicId, args.name, args.singer, args.album, args.version, args.isrc, args.duration, args.durationReliable, args.strictQuality, args.ceiling]);
    function playOnce(args) {
      const token = capture([args.platform, ...candidates(args).map(item => item.platform)], "play");
      const key = resultKey(args);
      const cached = results.get(key);
      if (!args.refresh && cached?.availability.expiresAt > Date.now()) return Promise.resolve(cached);
      if (running.has(key)) return running.get(key);
      const task = play(args, token).then(result => {
        current(token);
        remember(results, key, result);
        remember(statuses, key, result.availability);
        return result;
      }, async error => {
        current(token);
        const status = await evidence(args, args.platform, null, String(error?.message || error));
        current(token);
        remember(statuses, key, status);
        throw error;
      }).finally(() => { if (running.get(key) === task) running.delete(key); });
      running.set(key, task);
      return task;
    }

    async function availability(args) {
      if (args.check === true) {
        try { await playOnce(args); } catch { /* The status contains a sanitized reason. */ }
      }
      const status = statuses.get(resultKey(args));
      return status && status.expiresAt > Date.now() ? status : {
        state: "unknown", checkedAt: 0, expiresAt: 0, requestedSource: args.platform,
        actualSource: args.platform, quality: args.quality, actualQuality: args.quality, reason: "尚未检查或检查已过期",
      };
    }

    // Serialize each scope independently. A delayed factory or setter must never restore
    // an older credential after logout or after switching to a different account.
    function writeAuth(id, args, clear) {
      const key = args.scope + "/" + id;
      if (args.scope === "play") accounts.delete(id);
      const previous = authWrites.get(key);
      if (clear && !previous && !factories.has(id)) return;
      const version = revision(key);
      const active = () => check(!disposed && version === revision(key), "音乐源设置已变化，请重试");
      const task = (async () => {
        if (previous) await previous.catch(() => {});
        active();
        const instance = clear ? await factories.get(id) : await api(id);
        if (!instance) return;
        active();
        if (clear) await instance.data.clearAuth({ scope: args.scope, source: id });
        else await instance.data.setAuth({ ...args, source: id });
        active();
        if (!clear && args.scope === "play" && args.cookie && allowed(id)) accounts.add(id);
      })().finally(() => {
        if (authWrites.get(key) === task) authWrites.delete(key);
      });
      authWrites.set(key, task);
      return task;
    }

    async function changeAuth(args, clear) {
      check(["play", "meta"].includes(args.scope), "登录用途无效");
      const ids = args.source ? [args.source] : [...plugins.keys()];
      if (!clear) check(args.source && canUse(args.source, "authUser"), "插件未授权登录");
      invalidate(ids, args.scope);
      await Promise.all(ids.map(id => writeAuth(id, args, clear)));
      return { ok: true };
    }

    async function setPolicy(next) {
      check(next?.version === 1 && (next.enabled === null || Array.isArray(next.enabled)), "不支持的音乐源设置版本");
      const updated = { version: 1, enabled: next.enabled === null ? null : list(next.enabled).filter(validId),
        order: list(next.order).filter(validId), known: list(next.known).filter(validId) };
      if (JSON.stringify(policy) === JSON.stringify(updated)) {
        return { ok: true, version: 1, enabled: ordered(), playSupported: true };
      }
      policy = updated;
      invalidate();
      const changes = [];
      for (const [id, promise] of factories) {
        changes.push(promise.then(instance => instance.data.setSourcePolicy(policy), () => {}));
        if (!allowed(id)) {
          invalidate([id], "play");
          invalidate([id], "meta");
          factories.delete(id);
          accounts.delete(id);
        }
      }
      await Promise.all(changes);
      return { ok: true, version: 1, enabled: ordered(), playSupported: true };
    }

    const handlers = {
      sourceRegistry: registry,
      publicRoutes: args => ({ routes: publicRoutes(args.routes) }),
      mergePublicRoutes: args => ({ routes: mergePublicRoutes(args.routes, args.incoming) }),
      pluginCheck: async ({ platform: id }) => {
        check(plugins.has(id), "平台插件未加载");
        // A disabled platform must never be initialized just to run a self-test.
        const slot = plugins.get(id);
        const meta = slot.manifest;
        if (!allowed(id) && !(meta.format === "lx" && lxSlots.includes(slot))) return { ok: true, deferred: true };
        if (meta.format === "script") await api(id);
        if (meta.format === "lx" || meta.format === "musicfree") {
          const { compat, source } = await external(meta);
          const inspected = await compat.inspect(source, platform);
          check(inspected.id === meta.id && inspected.versionCode === meta.versionCode, "插件身份不匹配");
        }
        return { ok: true };
      },
      pluginInfo: () => ({ hostApiVersion: 2, sourcePolicyVersion: 1, platforms: ordered() }),
      setSourcePolicy: setPolicy,
      setAuth: args => changeAuth(args, false),
      clearAuth: args => changeAuth(args, true),
      searchAll: async args => ({ batches: await batches("search", args) }),
      searchMany, searchMerged, parseSheet,
      allCharts: args => aggregate("charts", args),
      allHotWords: args => aggregate("hotWords", args),
      allLatest: args => aggregate("latest", args),
      lyric: args => resource("lyric", args),
      cover: args => resource("cover", args),
      getPlayUrl: playOnce,
      sourceAvailability: availability,
      switchCandidates: async args => {
        const { tasks } = await plan(args);
        const targets = distinct(tasks.filter(task => task.cross && (!args.target || args.target === task.platform))
          .map(task => task.platform));
        if (!targets.length) return { batches: [] };
        const song = args.song;
        const helpers = await tools(args.platform);
        const match = helpers?.match || fallbackMatch;
        const results = await Promise.allSettled(targets.map(source => timeout(data(source, "search", {
          keyword: [song.name, song.singer].filter(Boolean).join(" "), page: args.page || 1, size: args.size || 10,
        }), 6000)));
        if (results.every(result => result.status === "rejected")) {
          throw new Error("所有参与搜索的音源均搜索失败，请重试");
        }
        const batches = results.flatMap((result, index) => result.status === "fulfilled"
          ? [{ source: targets[index], list: list(result.value?.list).filter(item => match([item], song)) }]
          : []);
        return { batches };
      },
      routeOptions: async args => {
        const lines = [];
        const seen = new Set();
        for (const task of (await plan(args)).tasks) {
          if (seen.has(keyOf(task))) continue;
          seen.add(keyOf(task));
          const meta = metadata(task.platform);
          const aliases = meta.auth?.officialAliases || {};
          const official = task.line.requiresLogin && list(meta.auth?.officialQualities).find(item =>
            item.id === task.quality || (own(aliases, task.quality) && aliases[task.quality] === item.id));
          lines.push({ platform: task.platform, lineId: task.lineId, platformName: meta.short || meta.name,
            name: task.line.name, quality: task.quality, ...(official ? { qualityName: official.name } : {}) });
        }
        return { lines };
      },
      routePreview: async args => ({ lines: (await plan(args)).tasks.map(({ platform, lineId, quality }) => ({ platform, lineId, quality })) }),
      verifyPlayable: async args => {
        const url = media(args.url);
        if (!url || !ordered().length) return { ok: false, status: 0, length: 0 };
        const helpers = await tools();
        if (helpers) return JSON.parse(await helpers.data.verifyPlayable({ url }));
        const probe = await probeHttp(url, {}, "");
        return { ok: probe.ok, status: probe.status, length: probe.total || probe.contentLength || 0 };
      },
    };
    for (const entry of [...Object.keys(capabilities), ...accountEntries, "getSourceQualities"]) {
      if (!own(handlers, entry)) handlers[entry] = args => data(args.source, entry, args);
    }
    const entries = Object.create(null);
    const controls = new Set(["setSourcePolicy", "setAuth", "clearAuth"]);
    for (const [name, fn] of Object.entries(handlers)) {
      entries[name] = async (args = {}) => {
        const token = epoch;
        current(token);
        const output = await fn(args || {});
        if (!controls.has(name)) current(token);
        return JSON.stringify(output ?? null);
      };
    }
    return {
      entries,
      close() { disposed = true; invalidate(); factories.clear(); accounts.clear(); },
    };
  }

  root.QuietMusicHost = Object.freeze({ create, validateManifest, validateRoute, validateEndpoint, defaultRoutes });
})(globalThis);
