import { copyToClipboard } from "./clipboard.js";
export { copyToClipboard } from "./clipboard.js";
import { actionIcon } from "./icons.js";

const aliases = new Map([
  ["js", "javascript"],
  ["jsx", "jsx"],
  ["mjs", "javascript"],
  ["ts", "typescript"],
  ["tsx", "tsx"],
  ["py", "python"],
  ["sh", "bash"],
  ["shell", "bash"],
  ["zsh", "bash"],
  ["yml", "yaml"],
  ["htm", "html"],
  ["xml", "xml"],
  ["c++", "cpp"],
]);

const extensionLanguages = new Map([
  ["js", "javascript"],
  ["jsx", "jsx"],
  ["mjs", "javascript"],
  ["cjs", "javascript"],
  ["ts", "typescript"],
  ["tsx", "tsx"],
  ["py", "python"],
  ["pyi", "python"],
  ["sh", "bash"],
  ["bash", "bash"],
  ["zsh", "bash"],
  ["json", "json"],
  ["jsonc", "json"],
  ["sql", "sql"],
  ["yaml", "yaml"],
  ["yml", "yaml"],
  ["toml", "toml"],
  ["rb", "ruby"],
  ["swift", "swift"],
  ["kt", "kotlin"],
  ["ps1", "powershell"],
  ["jl", "julia"],
  ["cu", "cuda"],
  ["md", "markdown"],
  ["lua", "lua"],
  ["r", "r"],
  ["rs", "rust"],
  ["go", "go"],
  ["java", "java"],
  ["c", "c"],
  ["h", "c"],
  ["cc", "cpp"],
  ["cpp", "cpp"],
  ["cxx", "cpp"],
  ["hpp", "cpp"],
  ["hh", "cpp"],
  ["html", "html"],
  ["htm", "html"],
  ["xml", "xml"],
  ["css", "css"],
  ["diff", "diff"],
  ["patch", "diff"],
  ["md", "markdown"],
  ["markdown", "markdown"],
]);

const visibleBlocks = new WeakMap();
const observedWrappers = new Set();
let visibleObserver;
let pruneTimer = 0;

function cleanupObserver() {
  if (!observedWrappers.size && visibleObserver) {
    visibleObserver.disconnect();
    visibleObserver = undefined;
  }
}

function pruneDisconnected() {
  if (!observedWrappers.size) {
    cleanupObserver();
    return;
  }
  for (const wrapper of observedWrappers) {
    if (!wrapper.isConnected) {
      visibleBlocks.delete(wrapper);
      visibleObserver?.unobserve(wrapper);
      observedWrappers.delete(wrapper);
    }
  }
  cleanupObserver();
}

function schedulePrune() {
  if (pruneTimer || !observedWrappers.size) return;
  pruneTimer = setTimeout(() => {
    pruneTimer = 0;
    pruneDisconnected();
  }, 2000);
}

function normalizeLanguage(value) {
  const language = String(value ?? "")
    .toLowerCase()
    .replace(/^language-/, "");
  return aliases.get(language) || language;
}

export function codeLanguageForPath(path) {
  const extension = String(path ?? "")
    .split(".")
    .at(-1)
    .toLowerCase();
  return extensionLanguages.get(extension) || "text";
}

let tokenizer;
// Large previews remain selectable text and keep their source-line targets.
async function highlight(code, language) {
  try {
    if (
      language &&
      !["text", "plaintext", "ansi"].includes(language) &&
      code.textContent.length <= 96 * 1024
    ) {
      tokenizer ??= import("./code-highlight.js");
      const { colorize } = await tokenizer;
      if (code.isConnected) await colorize(code, language);
    }
  } catch {
    tokenizer = undefined;
  } finally {
    if (code.isConnected) finishHighlight(code);
  }
}

function finishHighlight(code) {
  applyLineRange(code);
  code.dispatchEvent(new Event("pi-code-highlighted"));
}

function applyLineRange(code) {
  const start = Number(code.dataset.lineStart);
  const end = Number(code.dataset.lineEnd || start);
  if (
    !Number.isInteger(start) ||
    start < 1 ||
    !Number.isInteger(end) ||
    end < start
  )
    return;

  const lines = [[]];
  function collect(node, classes = [], cssText = "") {
    if (node.nodeType === Node.TEXT_NODE) {
      const chunks = node.textContent.split("\n");
      chunks.forEach((text, index) => {
        if (text) lines.at(-1).push({ text, classes, cssText });
        if (index < chunks.length - 1) lines.push([]);
      });
      return;
    }
    const nextClasses =
      node.nodeType === Node.ELEMENT_NODE && node.className
        ? [...classes, String(node.className)]
        : classes;
    const style = node.style?.cssText
      ? cssText + ";" + node.style.cssText
      : cssText;
    for (const child of node.childNodes) collect(child, nextClasses, style);
  }
  for (const child of code.childNodes) collect(child);

  const fragment = document.createDocumentFragment();
  lines.forEach((parts, index) => {
    const lineNumber = index + 1;
    const line = document.createElement("span");
    line.className = "pi-code-line";
    line.dataset.line = String(lineNumber);
    if (lineNumber >= start && lineNumber <= end)
      line.classList.add("is-target-line");
    for (const part of parts) {
      if (!part.classes.length && !part.cssText)
        line.append(document.createTextNode(part.text));
      else {
        const token = document.createElement("span");
        token.className = part.classes.join(" ");
        if (part.cssText) token.style.cssText = part.cssText;
        token.textContent = part.text;
        line.append(token);
      }
    }
    fragment.append(line);
    if (index < lines.length - 1)
      fragment.append(document.createTextNode("\n"));
  });
  code.replaceChildren(fragment);
}

function scheduleHighlight(wrapper, code, language) {
  visibleBlocks.set(wrapper, { code, language });
  requestAnimationFrame(() => {
    const pending = visibleBlocks.get(wrapper);
    if (!pending) return;
    if (!wrapper.isConnected || typeof IntersectionObserver === "undefined") {
      visibleBlocks.delete(wrapper);
      if (wrapper.isConnected) highlight(pending.code, pending.language);
      return;
    }
    if (!visibleObserver) {
      visibleObserver = new IntersectionObserver(
        (entries, observer) => {
          for (const entry of entries) {
            if (!entry.target.isConnected) {
              visibleBlocks.delete(entry.target);
              observer.unobserve(entry.target);
              observedWrappers.delete(entry.target);
              continue;
            }
            if (!entry.isIntersecting) continue;
            const queued = visibleBlocks.get(entry.target);
            visibleBlocks.delete(entry.target);
            observer.unobserve(entry.target);
            observedWrappers.delete(entry.target);
            if (queued) highlight(queued.code, queued.language);
          }
          cleanupObserver();
        },
        { rootMargin: "160px 0px" },
      );
    }
    observedWrappers.add(wrapper);
    visibleObserver.observe(wrapper);
    schedulePrune();
  });
}

function indexedAnsiColor(value) {
  if (value < 16) return { className: "ansi-color-" + value };
  if (value < 232) {
    const component = [0, 95, 135, 175, 215, 255];
    const index = value - 16;
    return {
      color: `rgb(${component[Math.floor(index / 36)]}, ${component[Math.floor(index / 6) % 6]}, ${component[index % 6]})`,
    };
  }
  const gray = 8 + (value - 232) * 10;
  return { color: `rgb(${gray}, ${gray}, ${gray})` };
}

export function renderAnsi(code) {
  const source = code.textContent.replace(/\r\n?/g, "\n");
  const controls =
    /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07]*(?:\x07|\x1b\\)|\x1b[@-_]/g;
  const state = {
    bold: false,
    italic: false,
    underline: false,
    fg: null,
    bg: null,
  };
  const fragment = document.createDocumentFragment();
  let cursor = 0;

  function appendText(text) {
    text = text.replace(
      /[\u0000-\u0008\u000b\u000c\u000e-\u001a\u001c-\u001f\u007f]/g,
      "",
    );
    if (!text) return;
    const classes = [];
    if (state.bold) classes.push("ansi-bold");
    if (state.italic) classes.push("ansi-italic");
    if (state.underline) classes.push("ansi-underline");
    const colorStyle = (value) =>
      value === null
        ? null
        : typeof value === "object"
          ? { color: value.inline }
          : indexedAnsiColor(value);
    const fg = colorStyle(state.fg);
    const bg = colorStyle(state.bg);
    if (fg?.className) classes.push("ansi-fg", fg.className);
    if (bg?.className) classes.push("ansi-bg", bg.className);
    if (!classes.length && !fg?.color && !bg?.color) {
      fragment.append(document.createTextNode(text));
      return;
    }
    const span = document.createElement("span");
    span.className = classes.join(" ");
    if (fg?.color) span.style.color = fg.color;
    if (bg?.color) span.style.backgroundColor = bg.color;
    span.textContent = text;
    fragment.append(span);
  }

  function applySgr(parameters) {
    const codes = parameters
      ? parameters.split(";").map((x) => Number(x) || 0)
      : [0];
    for (let index = 0; index < codes.length; index++) {
      const code = codes[index];
      if (code === 0)
        Object.assign(state, {
          bold: false,
          italic: false,
          underline: false,
          fg: null,
          bg: null,
        });
      else if (code === 1) state.bold = true;
      else if (code === 3) state.italic = true;
      else if (code === 4) state.underline = true;
      else if (code === 22) state.bold = false;
      else if (code === 23) state.italic = false;
      else if (code === 24) state.underline = false;
      else if (code === 39) state.fg = null;
      else if (code === 49) state.bg = null;
      else if (code >= 30 && code <= 37) state.fg = code - 30;
      else if (code >= 90 && code <= 97) state.fg = code - 90 + 8;
      else if (code >= 40 && code <= 47) state.bg = code - 40;
      else if (code >= 100 && code <= 107) state.bg = code - 100 + 8;
      else if ((code === 38 || code === 48) && codes[index + 1] === 5) {
        const color = Math.max(0, Math.min(255, codes[index + 2] || 0));
        state[code === 38 ? "fg" : "bg"] = color;
        index += 2;
      } else if ((code === 38 || code === 48) && codes[index + 1] === 2) {
        const rgb = codes
          .slice(index + 2, index + 5)
          .map((x) => Math.max(0, Math.min(255, x || 0)));
        const color = `rgb(${rgb.join(", ")})`;
        state[code === 38 ? "fg" : "bg"] = { inline: color };
        index += 4;
      }
    }
  }

  function flushStyled(text) {
    if (!text) return;
    appendText(text);
  }

  for (const match of source.matchAll(controls)) {
    flushStyled(source.slice(cursor, match.index));
    const sequence = match[0];
    const sgr = sequence.match(/^\x1b\[([0-9;:]*)m$/);
    if (sgr) applySgr(sgr[1].replace(/:/g, ";"));
    cursor = match.index + sequence.length;
  }
  flushStyled(source.slice(cursor));
  code.replaceChildren(fragment);
}

function countCodeLines(source) {
  const normalized = String(source ?? "").replace(/\r\n?/g, "\n");
  if (!normalized) return 0;
  const trimmed = normalized.endsWith("\n")
    ? normalized.slice(0, -1)
    : normalized;
  return trimmed ? trimmed.split("\n").length : 0;
}

export function decorateCodeBlocks(fragment) {
  for (const pre of fragment.querySelectorAll("pre")) {
    if (pre.closest(".pi-code-block")) continue;
    const code = pre.querySelector("code");
    if (!code) continue;
    const match = code.className.match(/language-([\w.+-]+)/i);
    const language = normalizeLanguage(match?.[1]);
    const lineCount = countCodeLines(code.textContent);
    const langText = language || "Code";
    const wrapper = document.createElement("div");
    wrapper.className = "pi-code-block";
    wrapper.dataset.language = language || "text";
    const bar = document.createElement("div");
    bar.className = "pi-code-toolbar";
    const label = document.createElement("span");
    label.className = "pi-code-language";
    label.textContent =
      lineCount >= 5 ? `${langText} · ${lineCount} lines` : langText;
    const copy = document.createElement("button");
    copy.type = "button";
    copy.className = "pi-code-copy";
    actionIcon(copy, "copy", "Copy code");
    copy.onclick = async () => {
      const copied = await copyToClipboard(code.textContent);
      actionIcon(
        copy,
        copied ? "check" : "close",
        copied ? "Copied" : "Copy failed",
      );
      window.setTimeout(() => {
        actionIcon(copy, "copy", "Copy code");
      }, 1400);
    };
    const wrap = document.createElement("button");
    wrap.type = "button";
    wrap.className = "pi-code-wrap";
    actionIcon(wrap, "wrap", "Toggle line wrapping");
    wrap.setAttribute("aria-pressed", "false");
    wrap.onclick = () => {
      const wrapped = wrapper.classList.toggle("is-wrapped");
      wrap.setAttribute("aria-pressed", String(wrapped));
    };
    const actions = document.createElement("div");
    actions.className = "pi-code-actions";
    actions.append(wrap, copy);
    bar.append(label, actions);
    pre.parentNode.insertBefore(wrapper, pre);
    wrapper.append(bar, pre);
    scheduleHighlight(wrapper, code, language);
  }
}

export function disposeCodeBlocks(container) {
  if (!container) return;
  const wrappers = [];
  if (container.matches?.(".pi-code-block")) wrappers.push(container);
  wrappers.push(...(container.querySelectorAll?.(".pi-code-block") || []));
  for (const wrapper of wrappers) {
    if (!visibleBlocks.has(wrapper) && !observedWrappers.has(wrapper)) continue;
    visibleBlocks.delete(wrapper);
    observedWrappers.delete(wrapper);
    visibleObserver?.unobserve(wrapper);
  }
  pruneDisconnected();
}
