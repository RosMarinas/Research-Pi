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
let highlightCacheBytes = 0;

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
  if (result.plain) return;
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
  const key = language + "\0" + source;
  let result;
  if (highlightCache.has(key)) {
    const entry = highlightCache.get(key);
    highlightCache.delete(key);
    highlightCache.set(key, entry);
    result = entry.result;
  } else {
    let pending = inFlight.get(key);
    if (!pending) {
      pending = api("/api/highlight", {
        language,
        code: source,
      }).finally(() => {
        if (inFlight.get(key) === pending) inFlight.delete(key);
      });
      inFlight.set(key, pending);
    }
    result = await pending;
    if (!result.plain && !highlightCache.has(key)) storeHighlight(key, result);
  }
  if (result.plain || !code.isConnected) return;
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
