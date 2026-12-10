// The composer also asks for a draft while displaying an empty conversation.
export function hasDraft(draft) {
  return !!(draft.text || draft.quote || draft.citations?.length || draft.files?.length || draft.pending);
}

export function removeLegacyEmptyPanes() {
  for (let i = localStorage.length - 1; i >= 0; i--) {
    const key = localStorage.key(i);
    if (!/^rpi-live-pane-[\da-f-]{36}$/i.test(key)) continue;
    try {
      const pane = JSON.parse(localStorage.getItem(key));
      if (pane.projects && pane.drafts && Object.values(pane.drafts).every(d => !hasDraft(d)))
        localStorage.removeItem(key);
    } catch {
      // Leave unreadable preferences intact.
    }
  }
}

// Line prefixes keep quoted delimiters and multiline comments unambiguous.
export function composeMessage(citations, text) {
  if (!citations?.length) return text;
  const blocks = citations.map(({ source, key, text, comment }) => [
    "[Citation " + JSON.stringify([source, key]) + "]",
    ...text.split("\n").map(line => "> " + line),
    ...(comment ? comment.split("\n").map(line => "| " + line) : []),
  ].join("\n"));
  return blocks.join("\n") + "\n[End citations]\n" + text;
}

export function parseMessage(original) {
  const citations = [];
  if (original.startsWith("[Citation ")) {
    const lines = original.split("\n");
    let i = 0;
    while (lines[i]?.startsWith("[Citation ") && lines[i].endsWith("]")) {
      let ref;
      try { ref = JSON.parse(lines[i++].slice(10, -1)); } catch { break; }
      if (!Array.isArray(ref) || ref.length !== 2 || !ref.every(x => typeof x === "string")) break;
      const quoted = [], comments = [];
      while (lines[i]?.startsWith("> ")) quoted.push(lines[i++].slice(2));
      while (lines[i]?.startsWith("| ")) comments.push(lines[i++].slice(2));
      if (!quoted.length) break;
      citations.push({source:ref[0], key:ref[1], text:quoted.join("\n"), comment:comments.join("\n")});
      if (lines[i] === "[End citations]") return {citations, text:lines.slice(i+1).join("\n")};
    }
  }
  const old = original.match(/^\[Quote (.+?) · ([^\n]+)\]\n([\s\S]*?)\n\[End quote\]\n\n([\s\S]*)$/)
    || original.match(/^〔引用 (.+?) · ([^\n]+)〕\n([\s\S]*?)\n〔引用结束〕\n\n([\s\S]*)$/);
  return old ? { citations:[{source:old[1],key:old[2],text:old[3],comment:""}], text:old[4] } : {citations:[], text:original};
}
