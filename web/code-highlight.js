import { api } from "./api.js";
function diffTokens(code) {
  const fragment = document.createDocumentFragment();
  const lines = code.textContent.split(/(?<=\n)/);
  for (const line of lines) {
    const span = document.createElement("span");
    span.className = line.startsWith("+")
      ? "tok-inserted"
      : line.startsWith("-")
        ? "tok-removed"
        : line.startsWith("@@")
          ? "tok-comment"
          : "";
    span.textContent = line;
    fragment.append(span);
  }
  code.replaceChildren(fragment);
}

function tokenClass(token) {
  const classes = ["shiki-token"];
  if (token.fontStyle & 1) classes.push("shiki-italic");
  if (token.fontStyle & 2) classes.push("shiki-bold");
  if (token.fontStyle & 4) classes.push("shiki-underline");
  if (token.fontStyle & 8) classes.push("shiki-strikethrough");
  return classes.join(" ");
}

const highlightCache = new Map();
const inFlight = new Map();
const maxHighlightCache = 128;
const maxHighlightBytes = 8 * 1024 * 1024;
const batchDelayMs = 12;
const maxBatchItems = 16;
const maxBatchBytes = 480 * 1024;
const utf8Encoder = typeof TextEncoder !== "undefined" ? new TextEncoder() : null;
let highlightCacheBytes = 0;
let batchQueue = [];
let batchTimer = 0;

function hash64(text) {
  let h1 = 0xdeadbeef ^ text.length;
  let h2 = 0x41c6ce57 ^ text.length;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 =
    Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^
    Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 =
    Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^
    Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (
    (h2 >>> 0).toString(16).padStart(8, "0") +
    (h1 >>> 0).toString(16).padStart(8, "0")
  );
}

function cacheKey(language, source) {
  return language + "\0" + source.length + "\0" + hash64(source);
}

function utf8Bytes(text) {
  return utf8Encoder ? utf8Encoder.encode(text).byteLength : text.length * 3;
}

function requestSingle(language, code) {
  return api("/api/highlight", { language, code });
}

function takeBatchChunk() {
  const chunk = [];
  let bytes = 0;
  while (batchQueue.length && chunk.length < maxBatchItems) {
    const next = batchQueue[0];
    if (chunk.length > 0 && bytes + next.bytes > maxBatchBytes) break;
    batchQueue.shift();
    chunk.push(next);
    bytes += next.bytes;
  }
  return chunk;
}

async function dispatchBatchChunk(chunk) {
  if (chunk.length === 1) {
    const item = chunk[0];
    try {
      item.resolve(await requestSingle(item.language, item.code));
    } catch (err) {
      item.reject(err);
    }
    return;
  }
  try {
    const response = await api("/api/highlight-batch", {
      items: chunk.map(({ language, code }) => ({ language, code })),
    });
    const results = response?.results;
    if (!Array.isArray(results) || results.length !== chunk.length) {
      throw new Error("Invalid highlight batch response");
    }
    for (let i = 0; i < chunk.length; i++) {
      chunk[i].resolve(results[i] || { plain: true });
    }
  } catch (err) {
    const unsupported = err?.status === 404 || err?.status === 405;
    if (!unsupported) {
      for (const item of chunk) {
        item.resolve({ plain: true });
      }
      return;
    }
    await Promise.all(
      chunk.map(async (item) => {
        try {
          item.resolve(await requestSingle(item.language, item.code));
        } catch (singleErr) {
          item.reject(singleErr);
        }
      }),
    );
  }
}

function flushBatch() {
  if (batchTimer) {
    clearTimeout(batchTimer);
    batchTimer = 0;
  }
  while (batchQueue.length) {
    const chunk = takeBatchChunk();
    if (!chunk.length) break;
    void dispatchBatchChunk(chunk);
  }
}

function enqueueHighlight(language, code) {
  return new Promise((resolve, reject) => {
    batchQueue.push({
      language,
      code,
      bytes: utf8Bytes(code),
      resolve,
      reject,
    });
    if (batchQueue.length >= maxBatchItems) {
      const chunk = takeBatchChunk();
      if (chunk.length) void dispatchBatchChunk(chunk);
      if (!batchQueue.length && batchTimer) {
        clearTimeout(batchTimer);
        batchTimer = 0;
      }
    }
    if (batchQueue.length && !batchTimer) {
      batchTimer = setTimeout(flushBatch, batchDelayMs);
    }
  });
}

function estimateHighlightBytes(key, result) {
  let bytes = key.length * 2;
  for (const line of result.lines || []) {
    bytes += 32;
    for (const token of line) {
      bytes += 64 + (token.content?.length || 0) * 2 + (token.role?.length || 0) * 2;
    }
  }
  return bytes;
}

function storeHighlight(key, result) {
  if (!result || result.plain) return;
  const bytes = estimateHighlightBytes(key, result);
  if (bytes > maxHighlightBytes) return;
  const existing = highlightCache.get(key);
  if (existing) {
    highlightCacheBytes -= existing.bytes;
    highlightCache.delete(key);
  }
  while (
    highlightCache.size >= maxHighlightCache ||
    (highlightCache.size > 0 && highlightCacheBytes + bytes > maxHighlightBytes)
  ) {
    const oldestKey = highlightCache.keys().next().value;
    const oldest = highlightCache.get(oldestKey);
    highlightCacheBytes -= oldest?.bytes || 0;
    highlightCache.delete(oldestKey);
  }
  highlightCache.set(key, { result, bytes });
  highlightCacheBytes += bytes;
}

export async function colorize(code, language) {
  if (language === "diff") {
    diffTokens(code);
    return;
  }
  const source = code.textContent;
  const key = cacheKey(language, source);
  let result;
  if (highlightCache.has(key)) {
    const entry = highlightCache.get(key);
    highlightCache.delete(key);
    highlightCache.set(key, entry);
    result = entry.result;
  } else {
    let pending = inFlight.get(key);
    if (!pending) {
      pending = enqueueHighlight(language, source).finally(() => {
        if (inFlight.get(key) === pending) inFlight.delete(key);
      });
      inFlight.set(key, pending);
    }
    result = await pending;
    if (result && !result.plain && !highlightCache.has(key))
      storeHighlight(key, result);
  }
  if (!result || result.plain || !code.isConnected) return;
  const fragment = document.createDocumentFragment();
  for (let lineIndex = 0; lineIndex < result.lines.length; lineIndex++) {
    for (const token of result.lines[lineIndex]) {
      if (!token.content) continue;
      const span = document.createElement("span");
      span.className = tokenClass(token);
      span.classList.add("syntax-" + token.role);
      span.textContent = token.content;
      fragment.append(span);
    }
    if (lineIndex < result.lines.length - 1)
      fragment.append(document.createTextNode("\n"));
  }
  code.replaceChildren(fragment);
}
