import type { Track } from "@/types";

/**
 * 同一首歌的「跨源键」（搜索页跨页去重用）。
 *
 * 插件负责单页合并，搜索页按歌曲及版本跨页去重，同时把精确命中排在前面。
 * 纯函数：不读时间、不随机、不缓存。归一化口径必须与数据包
 * `qt-sources/src/actions/merge-search.ts` 的判重键一致，改规则要两边一起看。
 */

// ---------- 归一化 ----------

/**
 * 成对括号的定界符。中日文歌名里这四种都会出现，且常混用
 * （`晴天（Live）`、`晴天 [Live]`、`晴天【Live】`）。
 */
const BRACKET_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ["（", "）"],
  ["(", ")"],
  ["[", "]"],
  ["【", "】"],
];

/**
 * 括号段里装的是**版本信息**而不是歌名本体：`晴天 (Live)`、`告白气球（片段）`、
 * `稻香 (伴奏)`。归一化时整段丢掉，这几条才会和 `晴天` / `告白气球` / `稻香` 撞成同一个键。
 *
 * 用「深度扫描」而不是 `[（(][^）)]*[）)]` 这样的正则，因为括号会**嵌套**：
 * `晴天（Live（现场版））` 用正则只能吃掉内层，留下 `晴天（Live）` 这种半截。
 * 深度扫描天然支持任意层嵌套；括号不闭合时（源站数据脏）一路丢到结尾，
 * 总比留下半个括号段更接近歌名本体。
 */
function stripBracketSegments(text: string): string {
  let out = "";
  let depth = 0;
  // 用一个栈记住「当前层期待哪个闭合符」，混用括号时不会提前收尾
  const closers: string[] = [];
  for (const ch of text) {
    if (depth === 0) {
      const pair = BRACKET_PAIRS.find(([open]) => open === ch);
      if (pair) {
        closers.push(pair[1]);
        depth += 1;
        continue;
      }
      out += ch;
      continue;
    }
    // 括号内部：只关心嵌套开括号与对应闭合符，其余一律丢弃
    if (ch === closers[closers.length - 1]) {
      closers.pop();
      depth -= 1;
      continue;
    }
    const nested = BRACKET_PAIRS.find(([open]) => open === ch);
    if (nested) {
      closers.push(nested[1]);
      depth += 1;
    }
  }
  return out;
}

/**
 * 归一化（去空白、去括号段、去标点、小写）。
 *
 * 与 `daily-recommend.ts` 的 `normText` 同口径但**独立实现**：那个模块会被集成层
 * 整体替换，map 键也不能跨模块复用；口径一旦分叉，代价是「同一首歌在推荐页能合并、
 * 在搜索页不能合并」，所以两边的规则要一起改。
 */
export function normText(text?: string | null): string {
  return (
    stripBracketSegments(String(text ?? ""))
      // 全角空格 U+3000 不是 \s 的一员（旧实现单独列了它），统一当空白处理
      .replace(/[\s\u3000]+/g, "")
      // 标点：中文顿号/间隔号、中英逗号句号、连接符、引号、感叹问号冒号分号都去掉。
      // 歌名里的这些符号各平台写法不一致（`Don't Stop` vs `Dont Stop`），留着就合并不上。
      // 书名号/引号类也去掉：源站常返回 `《晴天》`，用户搜「晴天」时它得和 `晴天` 撞成同一个键
      .replace(/[·・.,，、\-—_/\\'"“”‘’!！?？:：;；~～()（）[\]【】《》〈〉「」『』]/g, "")
      .toLowerCase()
  );
}

/**
 * 歌手串拆成单个歌手名。
 * 各平台分隔符五花八门：`蔡依林/周杰伦`、`周杰伦、温岚`、`A & B`、`A feat. B`，
 * 甚至直接用空格。先把这些统一成「拆开」再各自归一化。
 */
function splitSingers(singer?: string | null): string[] {
  return String(singer ?? "")
    .split(/[、,，/&＆;；|]+|[\s\u3000]+/)
    .map((part) => normText(part))
    .filter((part) => part.length > 0);
}

/**
 * 同一首歌的键：`归一化标题|排序后的歌手集合`。
 *
 * 歌手**排序**是关键：`蔡依林/周杰伦` 和 `周杰伦/蔡依林` 是同一首歌的两个合唱版本，
 * 各平台排列顺序不一样，不排序就永远合并不上。排序用默认字典序即可 —— 只要稳定就行，
 * 不需要人类可读。
 *
 * 标题为空时退回 `platform:id`：源站偶尔返回无标题的脏数据，如果都归一到空标题，
 * 这些**互不相关**的曲目会被并成一条，等于凭空删歌。
 */
export function songKey(track: Track): string {
  const title = normText(track.title);
  if (title === "") return `${track.platform}:${track.id}`;
  const singers = splitSingers(track.singer).sort().join("/");
  return `${title}|${singers}`;
}

type SearchRecording = { title: string; edition: string };

function compact(text: string): string {
  return text.toLowerCase().replace(/[\s\u3000·・.,，、\-—_/\\'"“”‘’!！?？:：;；~～()（）[\]【】《》〈〉「」『』]/g, "");
}

function editionTags(text: string): string[] {
  const tags: string[] = [];
  if (/现场|演唱会|\b(?:live|concert)\b/i.test(text)) tags.push("live");
  if (/伴奏|消音|纯音乐|\b(?:instrumental|karaoke|off[ -]?vocal)\b/i.test(text)) tags.push("instrumental");
  if (/混音|\b(?:remix|dj)\b/i.test(text)) tags.push("remix");
  if (/翻唱|\bcover\b/i.test(text)) tags.push("cover");
  if (/重制|重录|重新录制|\b(?:remaster(?:ed)?|re[ -]?record(?:ed)?)\b/i.test(text)) tags.push("remaster");
  if (/不插电|原声版|\b(?:acoustic|unplugged)\b/i.test(text)) tags.push("acoustic");
  if (/片段|试听|铃声|串烧|加速|慢速|升调|降调|\b(?:medley|radio edit)\b/i.test(text)) tags.push("edit");
  if (/视频|\bmv\b/i.test(text)) tags.push("mv");
  if (/\bdemo\b/i.test(text)) tags.push("demo");
  return tags;
}

/** 搜索去重与排序共用。仅删除可识别的版本标注，保留歌名本身的括号内容。 */
function searchRecording(text: string, version: string = "", query: boolean = false): SearchRecording {
  const labels: string[] = [];
  const parts = /[（(【\u005b]([^（(【\u005b）)】\u005d]*)[）)】\u005d]/g;
  let title = "";
  let offset = 0;
  let part: RegExpExecArray | null;
  while ((part = parts.exec(text)) != null) {
    if (editionTags(part[1]).length === 0) continue;
    title += text.substring(offset, part.index);
    offset = part.index + part[0].length;
    labels.push(part[1]);
  }
  title = (title + text.substring(offset)).trim();
  // 「晴天 Live 周杰伦」允许夹在歌名和歌手之间。保留 Live Forever 等原名的首词。
  const marker = /\b(?:live|concert|remix|dj|instrumental|karaoke|off[ -]?vocal|acoustic|unplugged|demo|cover|mv|remaster(?:ed)?|re[ -]?record(?:ed)?|medley|radio edit)\b(?: version|版)?|(?:现场|演唱会|伴奏|翻唱|混音|重制|重录|重新录制|不插电|片段|试听|铃声|串烧|加速|慢速|升调|降调|消音|纯音乐|视频)版?|原声版/gi;
  let base = "";
  let suffix: string[] = [];
  offset = 0;
  while ((part = marker.exec(title)) != null) {
    if (part.index === 0) continue;
    const end = part.index + part[0].length;
    if (!query && compact(title.substring(offset, part.index)).length > 0) {
      // 只取连续的版本后缀，避免将 I Live Alone 中的 Live 删掉。
      suffix = [];
      base = title.substring(0, part.index);
    } else {
      base += title.substring(offset, part.index);
    }
    offset = end;
    suffix.push(part[0]);
  }
  const tail = title.substring(offset);
  const keepSuffix = !query && offset > 0 && compact(tail).length > 0;
  const cleaned = compact(keepSuffix ? title : base + tail);
  if (!keepSuffix) {
    for (const label of suffix) labels.push(label);
  }
  const tags: string[] = labels.length > 0 ? editionTags(labels.join(" ")) : [];
  if (version.trim().length > 0) {
    const extra = editionTags(version);
    if (extra.length === 0 && !/^(?:studio|original|原版|原唱|录音室版)$/i.test(version.trim())) {
      extra.push(compact(version));
    }
    for (const tag of extra) {
      if (tag.length > 0 && tags.indexOf(tag) < 0) tags.push(tag);
    }
  }
  return { title: cleaned, edition: tags.sort().join("+") };
}

export function songSearchKeyword(text: string): string {
  const query = text.trim();
  return query.replace(/^《([^《》]+)》$/, "$1").trim() || query;
}

export function searchSongKey(track: Track): string {
  const { title, edition } = searchRecording(track.title, track.version ?? "");
  if (!title) return `${track.platform}:${track.id}`;
  return `${title}|${splitSingers(track.singer).sort().join("/")}|${edition}`;
}

/** 同时判定是否需要提示补搜，避免输入筛选词时重复扫描整个列表。 */
export function rankSongResults(tracks: Track[], query: string): { songs: Track[]; matched: boolean } {
  const requested = searchRecording(query, "", true);
  const needle = requested.title;
  const artistQuery = compact(query);
  let artistMatch = false;
  const exact: Track[] = [];
  const alternate: Track[] = [];
  const remaining: Track[] = [];
  for (const track of tracks) {
    const { title, edition } = searchRecording(track.title, track.version ?? "");
    const singer = compact(track.singer || "");
    if (artistQuery && artistQuery === singer) artistMatch = true;
    if (title && edition === "" && title === artistQuery) exact.push(track);
    else if (title && (title === needle || title + singer === needle || singer + title === needle)) {
      if (requested.edition === edition) exact.push(track);
      else alternate.push(track);
    } else remaining.push(track);
  }
  const songs = exact.length || alternate.length ? [...exact, ...alternate, ...remaining] : tracks;
  return { songs, matched: exact.length > 0 || artistMatch };
}
