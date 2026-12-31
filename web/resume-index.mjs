import { parseMessage } from "./drafts.js";
import { constants } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { redactSensitiveText } from "../.pi/lib/sensitive-text.mjs";
import { sessionLines } from "./session-lines.mjs";

export const idPattern = /^[a-zA-Z0-9-]{8,80}$/;
const directories = new Map();
const CATALOG_CONCURRENCY = 8;
const compact = text => text.replace(/\s+/g, " ").trim();
const folded = text => compact(text).toLowerCase();

async function matchesOwner(dataRawCwd, base, rawCwd, resolveReal) {
  if (base === null) return dataRawCwd === rawCwd;
  const owner = await resolveReal(dataRawCwd);
  return owner !== null ? owner === base : dataRawCwd === rawCwd;
}

function messageText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.filter(part => part?.type === "text" && typeof part.text === "string")
    .map(part => part.text).join("\n");
}

// Keep only visible conversation text. System prompts, tool payloads, images
// and thinking blocks can be much larger than the entire conversation.
function indexLine(index, line) {
  if (!line || /^\{"type":"message",.{0,180}?"message":\{"role":"(?:system|toolResult)"/.test(line.slice(0, 240))) return;
  let e;
  try { e = JSON.parse(line); } catch { return; }
  if (e?.type === "session_info") {
    if (e.id) index.nameIds.add(e.id);
    index.title = { id: e.id, name: typeof e.name === "string" ? compact(redactSensitiveText(e.name)) : "" };
  } else if (e?.type === "custom" && e.customType === "research-runtime-session-policy") {
    index.analysis = e.data?.policy === "analysis";
  } else if (e?.type === "message") {
    const role = e.message?.role;
    if (role !== "user" && role !== "assistant") return;
    const text = redactSensitiveText(messageText(e.message.content)).trim();
    if (text) index.messages.push({ id: e.id, role, text, lower: folded(text) });
    if (role === "user") index.turns++;
  }
}

async function readSession(path, file, info, base, rawCwd, resolveReal, previous) {
  const f = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const first = Buffer.alloc(Math.min(info.size, 32768));
    const { bytesRead } = await f.read(first, 0, first.length, 0);
    const nl = first.indexOf(10);
    let header;
    try { header = JSON.parse(first.toString("utf8", 0, nl < 0 ? bytesRead : nl)); } catch { return null; }
    if (header?.type !== "session" || typeof header.id !== "string" || !idPattern.test(header.id) || !file.endsWith("_" + header.id + ".jsonl")
      || typeof header.cwd !== "string" || !header.cwd) return null;
    const data = {
      rawCwd: header.cwd,
      id: header.id,
      file,
      modified: info.mtime.toISOString(),
      parentFile: typeof header.parentSession === "string" ? header.parentSession.split(/[\\/]/).pop() : null,
    };
    if (!(await matchesOwner(data.rawCwd, base, rawCwd, resolveReal))) return data;

    // Pi appends entries. Reuse the parsed prefix only for growth on the same file.
    const prefix = previous?.id === header.id ? previous.index : null;
    const index = prefix ? { ...prefix, messages: prefix.messages.slice(), nameIds: new Set(prefix.nameIds) }
      : { messages: [], nameIds: new Set(), turns: 0, analysis: false, offset: nl + 1 };
    if (nl >= 0) {
      for await (const { text, nextOffset, terminated } of sessionLines(f, index.offset)) {
        indexLine(index, text);
        index.offset = terminated ? nextOffset : null;
      }
    }
    return { ...data, index };
  } finally {
    await f.close();
  }
}

// Scan only the requested worktree, on demand. One shared directory may
// contain many unrelated projects. Never resolve a path from parentSession.
async function scanFiles(directory, base, rawCwd, files, candidates, resolveReal) {
  const rows = [];
  const queue = candidates.values();
  async function worker() {
    for (const file of queue) {
      const path = join(directory, file);
      try {
        const info = await lstat(path);
        if (!info.isFile() || !info.size) {
          files.delete(file);
          continue;
        }
        const inode = info.dev + ":" + info.ino;
        const tag = [inode, info.size, info.mtimeMs, info.ctimeMs].join(":");
        let cached = files.get(file);
        let owned = false;
        if (cached?.tag !== tag) {
          const append = cached?.inode === inode && cached.size < info.size &&
            cached.data?.index?.offset === cached.size;
          const data = await readSession(path, file, info, base, rawCwd, resolveReal, append ? cached.data : null);
          cached = { tag, inode, size: info.size, data };
          files.set(file, cached);
          owned = Boolean(data && (await matchesOwner(data.rawCwd, base, rawCwd, resolveReal)));
        } else if (cached.data) {
          owned = await matchesOwner(cached.data.rawCwd, base, rawCwd, resolveReal);
          if (owned && !cached.data.index) {
            const data = await readSession(path, file, info, base, rawCwd, resolveReal, null);
            cached = { tag, inode, size: info.size, data };
            files.set(file, cached);
            owned = Boolean(data && (await matchesOwner(data.rawCwd, base, rawCwd, resolveReal)));
          }
        }
        if (owned && cached.data?.index) {
          rows.push(cached.data);
        }
      } catch (error) {
        files.delete(file);
        if (!["ENOENT", "ELOOP"].includes(error.code)) throw error;
      }
    }
  }
  const count = Array.isArray(candidates) ? candidates.length : candidates.size;
  await Promise.all(Array.from({ length: Math.min(CATALOG_CONCURRENCY, count) }, worker));
  return rows;
}

async function catalog(directory, base, rawCwd) {
  let files = directories.get(directory);
  if (!files) directories.set(directory, files = new Map());
  const realpathMemo = new Map();
  const resolveReal = (target) => {
    let pending = realpathMemo.get(target);
    if (!pending) {
      pending = realpath(target).catch(() => null);
      realpathMemo.set(target, pending);
    }
    return pending;
  };
  const names = new Set((await readdir(directory).catch(error => {
    if (error.code === "ENOENT") return [];
    throw error;
  })).filter(name => name.endsWith(".jsonl")));
  for (const name of files.keys()) if (!names.has(name)) files.delete(name);
  return await scanFiles(directory, base, rawCwd, files, names, resolveReal);
}

const chatter = /^(?:(?:好[的吧]?|是的|嗯|行|同意|确认|可以|没问题|继续|请继续|开始|推进|执行|下一步|谢谢|ok(?:ay)?|yes|no|thanks|go ahead|continue|proceed)[\s，,。.!！]*)+$/i;

// Rank short task descriptions from actual requests. Discard quoted context,
// acknowledgements and pasted code. A generated label never writes a /name.
function topic(messages, repeated) {
  let best = "", high = -Infinity, turn = 0;
  for (const m of messages) {
    if (m.role !== "user" || repeated?.includes(m.lower)) continue;
    const parsed = parseMessage(m.text);
    const request = (parsed.text.trim() || parsed.citations.map(c => c.comment).join("\n"))
      .slice(0, 2400).replace(/^`{3}[^\n]*[\s\S]*?^`{3}/gm, "").replace(/^>.*$/gm, "").trim();
    if (!request || chatter.test(request) || /^\/\w+$/.test(request)) continue;
    const parts = request.split(/[\n。！？!?；;，]|\.\s+/, 14);
    for (const [i, part] of parts.entries()) {
      const phrase = compact(part)
        .replace(/^(?:[#>*|`\s-]+|\d+[.、]\s*)/, "")
        .replace(/^(?:我(?:觉得|认为|想知道)|请你|请帮我|麻烦你|能否|可不可以|(?:please|can you|could you)\s+)\s*/i, "")
        .replace(/(?:吧|呢|嘛)$/, "");
      if (!phrase || repeated?.includes(folded(phrase)) || chatter.test(phrase) || !/[\p{L}\p{N}]/u.test(phrase)) continue;
      const units = phrase.replace(/[\x00-\x7f]{2}/g, "x").length;
      const terms = new Set(phrase.match(/[a-zA-Z][a-zA-Z0-9_+.-]{1,}/g));
      const score = Math.min(units, 16) - Math.max(0, units - 28) * .8 +
        Math.min(terms.size, 3) * 2 + (/分析|对比|实验|论文|检查|设计|实现|优化|修复|验证|机制|评估|解释|排查|如何|为什么|\b(?:fix|add|compare|test|design|implement|debug|review|explain)\b/i.test(phrase) ? 6 : 0)
        - (/^(?:但是|因为|所以|然后|毕竟|虽然|这个|目前还|如果|此外|同意|OK\b)|[a-f\d]{8}-[a-f\d]{4}/i.test(phrase) ? 7 : 0)
        - Math.min(turn, 8) * 1.4 - i * .9;
      if (score > high) { high = score; best = phrase; }
    }
    turn++;
  }
  if (!best && repeated) return topic(messages);
  if (!best) best = compact(messages.find(m => m.role === "assistant")?.text || messages[0]?.text || "");
  const chars = Array.from(best.slice(0, 160));
  return chars.length > 68 ? chars.slice(0, 65).join("").trimEnd() + "…" : best;
}

const summaries = new WeakMap();

function describe(row, parent) {
  const cached = summaries.get(row);
  if (cached && cached.parent === parent) return cached;
  const { index, id, modified } = row;
  const inherited = parent ? new Set(parent.index.messages.map(m => m.id).filter(Boolean)) : null;
  const own = m => !inherited?.has(m.id);
  const ownMessages = parent ? index.messages.filter(own) : index.messages;
  // A fork can copy both the parent's /name entry and the original prompt
  // resubmitted under a different entry ID.
  const manual = index.title?.name && !parent?.index.nameIds.has(index.title.id);
  const repeated = parent && parent.index.messages.filter(m => m.role === "user").map(m => m.lower).join("\n");
  const generated = manual ? "" : topic(ownMessages, repeated);
  const name = manual ? index.title.name : generated ||
    (parent ? "Fork · " + (topic(index.messages) || id.slice(-8)) :
      (index.turns ? "Image or attachment" : "No conversation yet") + " · " + id.slice(-8));
  const item = { id, name, modified, parentId: parent?.id ?? null, analysis: index.analysis, turns: index.turns };
  // Show the latest substantive request too. Long sessions often change direction.
  for (let i = ownMessages.length - 1; i >= 0; i--) {
    if (ownMessages[i].role !== "user") continue;
    const text = compact(parseMessage(ownMessages[i].text).text);
    if (!text || chatter.test(text) || text.startsWith("/")) continue;
    if (!text.includes(name) && !name.includes(text)) item.preview = text.slice(0, 130);
    break;
  }
  const summary = { item, own, parent };
  summaries.set(row, summary);
  return summary;
}

function searchHit(item, messages, own, query) {
  if ([item.name, item.id, item.modified].some(field => folded(field).includes(query))) return {};
  // Search across all saved paths, including inherited history. Prefer a
  // match after the split so forks don't all show the same snippet.
  let inherited;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    const pos = m.lower.indexOf(query);
    if (pos < 0) continue;
    const text = compact(m.text);
    const start = Math.max(0, pos - 32), end = Math.min(text.length, pos + Math.min(query.length, 72) + 72);
    const hit = { snippet: (start ? "…" : "") + text.slice(start, end) + (end < text.length ? "…" : ""), role: m.role };
    if (own(m)) return hit;
    inherited ??= { ...hit, inherited: true };
  }
  return inherited;
}

export async function listSessions(directory, cwd, withFilename = false, search = "") {
  const base = await realpath(cwd).catch(() => null);
  const rows = await catalog(directory, base, cwd);
  const byFile = new Map(rows.map(row => [row.file, row]));
  const query = folded(search);
  const results = [];
  for (const row of rows) {
    const parent = byFile.get(row.parentFile);
    const summary = describe(row, parent === row ? null : parent);
    const item = { ...summary.item };
    if (query) {
      const hit = searchHit(item, row.index.messages, summary.own, query);
      if (!hit) continue;
      Object.assign(item, hit);
    }
    if (withFilename) item.file = row.file;
    results.push(item);
  }
  return results.sort((a,b) => Number(!!a.inherited) - Number(!!b.inherited) || b.modified.localeCompare(a.modified));
}
