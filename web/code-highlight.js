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
const maxHighlightCache = 128;

export async function colorize(code, language) {
  if (language === "diff") {
    diffTokens(code);
    return;
  }
  const source = code.textContent;
  const key = language + "\0" + source;
  let result;
  if (highlightCache.has(key)) {
    result = highlightCache.get(key);
    highlightCache.delete(key);
    highlightCache.set(key, result);
  } else {
    result = await api("/api/highlight", {
      language,
      code: source,
    });
    if (!result.plain) {
      highlightCache.set(key, result);
      if (highlightCache.size > maxHighlightCache)
        highlightCache.delete(highlightCache.keys().next().value);
    }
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
