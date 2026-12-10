import { messageCopyButton } from "./clipboard.js";
import {disposeCodeBlocks} from "./code-blocks.js";
import {releaseImages} from "./image-data.js";
// Keep the unfinished block as a text node. Marked sees complete blocks once;
// the committed Host entry resolves document-wide links and final GFM semantics.
export function createStreamView(feed, bottom, render) {
  let revision = 0,
    timestamp,
    article,
    tail,
    text,
    source = "",
    pending = "",
    partial = "",
    fence = "",
    math = "",
    blank = false,
    frame = 0;
  const committedTimes = new Set();
  const blocks = [],
    deltas = [];
  let following = true;
  const observer = new IntersectionObserver(
    ([entry]) => {
      following = entry.isIntersecting;
    },
    { root: bottom.parentElement, rootMargin: "0px 0px 120px" },
  );
  observer.observe(bottom);
  function line(value) {
    const trimmed = value.trim();
    if (blank && trimmed && !/^\s/.test(value) && !fence && !math) {
      blocks.push(pending);
      pending = "";
    }
    pending += value;
    let closed = false;
    if (fence) {
      if (
        trimmed.startsWith(fence) &&
        [...trimmed].every((c) => c === fence[0])
      ) {
        fence = "";
        closed = true;
      }
    } else if (math) {
      if (trimmed === math) {
        math = "";
        closed = true;
      }
    } else {
      fence = value.match(/^ {0,3}(`{3,}|~{3,})/)?.[1] || "";
      if (trimmed === "$$" || trimmed === "\\[")
        math = trimmed === "$$" ? "$$" : "\\]";
    }
    if (closed) {
      blocks.push(pending);
      pending = "";
    }
    blank = !trimmed && !fence && !math;
  }
  function paint() {
    frame = 0;
    if (!article) {
      article = document.createElement("article");
      article.id = "stream";
      article.className = "body rich";
      tail = document.createElement("span");
      tail.className = "stream-tail";
      text = document.createTextNode("");
      tail.append(text);
      article.append(tail, messageCopyButton(() => source));
    }
    if (!article.isConnected) feed.append(article);
    const selection =
      feed.getRootNode().getSelection?.() || window.getSelection();
    if (
      selection?.rangeCount &&
      !selection.isCollapsed &&
      selection.getRangeAt(0).intersectsNode(tail)
    )
      return;
    if (blocks.length) {
      for (const block of blocks.splice(0)) {
        const part = document.createElement("div");
        part.className = "stream-block";
        part.append(render(block));
        tail.before(part);
      }
      text.data = pending + partial;
    } else if (deltas.length) text.appendData(deltas.join(""));
    deltas.length = 0;
    if (following)
      bottom.parentElement.scrollTop = bottom.parentElement.scrollHeight;
  }
  function clearPreview() {
    cancelAnimationFrame(frame);
    frame = 0;
    if (article) {
      disposeCodeBlocks(article);
      releaseImages(article);
      article.remove();
    }
    timestamp = undefined;
    article = null;
    source = pending = partial = fence = math = "";
    blank = false;
    blocks.length = deltas.length = 0;
  }
  function schedule() {
    if (!document.hidden && !frame) frame = requestAnimationFrame(paint);
  }
  return {
    append(delta, messageTimestamp) {
      if (committedTimes.has(messageTimestamp)) return;
      revision++;
      if (timestamp !== messageTimestamp) clearPreview();
      timestamp = messageTimestamp;
      source += delta;
      deltas.push(delta);
      const lines = delta.split("\n");
      if (lines.length === 1) partial += delta;
      else {
        line(partial + lines[0] + "\n");
        for (let i = 1; i < lines.length - 1; i++) line(lines[i] + "\n");
        partial = lines.at(-1);
      }
      if (blank && /^\S/.test(partial)) {
        blocks.push(pending);
        pending = "";
        blank = false;
      }
      schedule();
    },
    get revision() { return revision; },
    get messageTimestamp() { return timestamp; },
    // Pi assigns the request start timestamp before the first text delta and
    // preserves it in the committed AssistantMessage.
    committed(entries) {
      committedTimes.clear();
      for (const { message } of entries || [])
        if (message?.role === "assistant" && Number.isFinite(message.timestamp))
          committedTimes.add(message.timestamp);
      if (committedTimes.has(timestamp)) clearPreview();
    },
    resume() {
      if (deltas.length || blocks.length || (article && !article.isConnected))
        schedule();
    },
    clearPreview,
    reset() { committedTimes.clear(); clearPreview(); },
    dispose() {
      clearPreview();
      observer.disconnect();
    },
  };
}
