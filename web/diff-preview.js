import { actionIcon } from "./icons.js";
import { copyToClipboard } from "./code-blocks.js";

function parseDiff(text) {
  const headers = [];
  const hunks = [];
  let hunk;
  for (const line of String(text).split("\n")) {
    if (line.startsWith("@@")) {
      if (hunk) hunks.push(hunk);
      hunk = { header: line, lines: [] };
    } else if (hunk) {
      if (/^[ +\-\\]/.test(line) || line === "") hunk.lines.push(line);
      else {
        hunks.push(hunk);
        hunk = null;
        headers.push(line);
      }
    } else if (line) headers.push(line);
  }
  if (hunk) hunks.push(hunk);
  return { headers, hunks };
}

function wordParts(removed, added) {
  const split = (line) => line.match(/\s+|[\p{L}\p{N}_]+|[^\s\p{L}\p{N}_]/gu) || [];
  const oldTokens = split(removed.slice(1));
  const newTokens = split(added.slice(1));
  let start = 0;
  while (start < oldTokens.length && start < newTokens.length && oldTokens[start] === newTokens[start]) start++;
  let oldEnd = oldTokens.length;
  let newEnd = newTokens.length;
  while (oldEnd > start && newEnd > start && oldTokens[oldEnd - 1] === newTokens[newEnd - 1]) {
    oldEnd--;
    newEnd--;
  }
  const oldMarks=new Set(),newMarks=new Set();
  const m=oldEnd-start,n=newEnd-start;
  if(m*n<=32768){
    const lcs=Array.from({length:m+1},()=>new Uint16Array(n+1));
    for(let i=m-1;i>=0;i--)for(let j=n-1;j>=0;j--)
      lcs[i][j]=oldTokens[start+i]===newTokens[start+j]?1+lcs[i+1][j+1]:Math.max(lcs[i+1][j],lcs[i][j+1]);
    let i=0,j=0;
    while(i<m||j<n){
      if(i<m && j<n && oldTokens[start+i]===newTokens[start+j]){i++;j++}
      else if(i<m && (j===n || lcs[i+1][j]>=lcs[i][j+1]))oldMarks.add(start+i++);
      else newMarks.add(start+j++);
    }
  }else{
    for(let i=start;i<oldEnd;i++)oldMarks.add(i);
    for(let i=start;i<newEnd;i++)newMarks.add(i);
  }
  return {old:{tokens:oldTokens,marks:oldMarks},next:{tokens:newTokens,marks:newMarks}};

}

function annotateWords(lines) {
  for (let i = 0; i < lines.length;) {
    if (!lines[i].startsWith("-")) { i++; continue; }
    const removed = [];
    while (i < lines.length && lines[i].startsWith("-")) removed.push(lines[i++]);
    const added = [];
    while (i < lines.length && lines[i].startsWith("+")) added.push(lines[i++]);
    const count = Math.min(removed.length, added.length);
    for (let j = 0; j < count; j++) {
      const words = wordParts(removed[j], added[j]);
      removed[j] = { text: removed[j], words: words.old };
      added[j] = { text: added[j], words: words.next };
    }
    lines.splice(i - removed.length - added.length, removed.length + added.length, ...removed, ...added);
  }
}

function addWordMarked(target, line, side) {
  if (typeof line === "string" || !line.words) {
    target.textContent = typeof line === "string" ? line : line.text;
    return;
  }
  const { tokens, marks } = line.words;
  const doc = target.ownerDocument;
  const prefix = side === "old" ? "-" : "+";
  target.append(doc.createTextNode(prefix));
  tokens.forEach((token, index) => {
    if (marks.has(index)) {
      const mark = doc.createElement("mark");
      mark.className = side === "old" ? "diff-word-removed" : "diff-word-added";
      mark.textContent = token;
      target.append(mark);
    } else target.append(doc.createTextNode(token));
  });
}

function collapseRuns(lines, enabled, append) {
  for (let i = 0; i < lines.length;) {
    if (typeof lines[i]!=="string" || !lines[i].startsWith(" ")) {
      append(lines[i++]);
      continue;
    }
    const start = i;
    while(i<lines.length && typeof lines[i]==="string" && lines[i].startsWith(" "))i++;
    const run = lines.slice(start, i);
    if (!enabled || run.length <= 12) {
      run.forEach(append);
      continue;
    }
    run.slice(0, 3).forEach(append);
    append.insertCollapsed(append.createCollapsed(run.slice(3, -3)));
    run.slice(-3).forEach(append);
  }
}

function row(doc, side, line, number = "") {
  const tr = doc.createElement("tr");
  if (side) tr.classList.add("diff-" + side);
  const numberCell = doc.createElement("td");
  numberCell.className = "diff-line-number";
  numberCell.textContent = number;
  const content = doc.createElement("td");
  content.className = "diff-line-content";
  if (line) addWordMarked(content, line, side === "removed" ? "old" : "next");
  tr.append(numberCell, content);
  return tr;
}

export function renderDiff(container, text) {
  const doc = container.ownerDocument;
  const parsed = parseDiff(text);
  for (const hunk of parsed.hunks) annotateWords(hunk.lines);
  const toolbar = doc.createElement("div");
  toolbar.className = "pi-diff-toolbar";
  const unified = doc.createElement("button");
  unified.type = "button";
  unified.textContent = "Unified";
  unified.setAttribute("aria-pressed", "true");
  const split = doc.createElement("button");
  split.type = "button";
  split.textContent = "Side by side";
  split.setAttribute("aria-pressed", "false");
  const collapse = doc.createElement("button");
  collapse.type = "button";
  actionIcon(collapse, "collapse", "Collapse unchanged lines");
  const copy = doc.createElement("button");
  copy.type = "button";
  actionIcon(copy, "copy", "Copy diff");
  toolbar.append(unified, split, collapse, copy);
  const output = doc.createElement("div");
  output.className = "pi-diff-output";
  container.replaceChildren(toolbar, output);
  let mode = "unified";
  let collapseUnchanged = true;

  function render() {
    output.replaceChildren();
    parsed.headers.forEach((line) => {
      const header = doc.createElement("div");
      header.className = "pi-diff-file-header";
      header.textContent = line;
      output.append(header);
    });
    for (const hunk of parsed.hunks) {
      const section = doc.createElement("section");
      section.className = "pi-diff-hunk";
      const heading = doc.createElement("div");
      heading.className = "pi-diff-hunk-header";
      heading.textContent = hunk.header;
      section.append(heading);
      const lines = hunk.lines;
      if (mode === "unified") {
        const table = doc.createElement("table");
        table.className = "pi-diff-table pi-diff-unified";
        let oldLine = Number(hunk.header.match(/-(\d+)/)?.[1] || 1);
        let newLine = Number(hunk.header.match(/\+(\d+)/)?.[1] || 1);
        const appendRow = (line) => {
          if (typeof line !== "string") {
            const side = line.text.startsWith("-") ? "removed" : "added";
            table.append(row(doc, side, line, side === "removed" ? oldLine++ : newLine++));
            return;
          }
          const prefix = line[0];
          const side = prefix === "-" ? "removed" : prefix === "+" ? "added" : "context";
          table.append(row(doc, side, line, prefix === "-" ? oldLine++ : prefix === "+" ? newLine++ : `${oldLine++} ${newLine++}`));
        };
        appendRow.createCollapsed = (hiddenLines) => {
          const tr = doc.createElement("tr");
          const cell = doc.createElement("td");
          cell.colSpan = 2;
          const details = doc.createElement("details");
          details.className = "pi-diff-collapsed-context";
          const summary = doc.createElement("summary");
          summary.textContent = `Show ${hiddenLines.length} unchanged lines`;
          details.append(summary);
          for (const line of hiddenLines) {
            const nested = doc.createElement("div");
            nested.className = "diff-context-line";
            nested.textContent = (typeof line === "string" ? line : line.text).replace(/^ /, "");
            details.append(nested);
            oldLine++;
            newLine++;
          }
          cell.append(details);
          tr.append(cell);
          return tr;
        };
        appendRow.insertCollapsed = (collapsed) => table.append(collapsed);
        collapseRuns(lines, collapseUnchanged, appendRow);
        section.append(table);
      } else {
        const table = doc.createElement("table");
        table.className = "pi-diff-table pi-diff-split";
        let oldLine = Number(hunk.header.match(/-(\d+)/)?.[1] || 1);
        let newLine = Number(hunk.header.match(/\+(\d+)/)?.[1] || 1);
        const appendPair = (left, right, context = false) => {
          const tr = doc.createElement("tr");
          const leftNumber = doc.createElement("td");
          leftNumber.className = "diff-line-number";
          leftNumber.textContent = left ? oldLine++ : "";
          const leftCell = doc.createElement("td");
          leftCell.className = "diff-line-content diff-removed";
          if (context) leftCell.classList.add("diff-context");
          const rightNumber = doc.createElement("td");
          rightNumber.className = "diff-line-number";
          rightNumber.textContent = right ? newLine++ : "";
          const rightCell = doc.createElement("td");
          rightCell.className = "diff-line-content diff-added";
          if (context) rightCell.classList.add("diff-context");
          if (left) addWordMarked(leftCell, left, context ? "next" : "old");
          if (right) addWordMarked(rightCell, right, "next");
          tr.append(leftNumber, leftCell, rightNumber, rightCell);
          table.append(tr);
        };
        const isRemoved = (line) => (typeof line === "string" ? line : line.text).startsWith("-");
        const isAdded = (line) => (typeof line === "string" ? line : line.text).startsWith("+");
        for (let i = 0; i < lines.length;) {
          if (!isRemoved(lines[i]) && !isAdded(lines[i])) {
            const run = [];
            while (i < lines.length && !isRemoved(lines[i]) && !isAdded(lines[i])) run.push(lines[i++]);
            if (collapseUnchanged && run.length > 12) {
              run.slice(0, 3).forEach((line) => appendPair(line, line, true));
              const tr = doc.createElement("tr");
              const cell = doc.createElement("td");
              cell.colSpan = 4;
              const details = doc.createElement("details");
              details.className = "pi-diff-collapsed-context";
              const summary = doc.createElement("summary");
              summary.textContent = `Show ${run.length - 6} unchanged lines`;
              details.append(summary);
              run.slice(3, -3).forEach((line) => {
                const nested = doc.createElement("div");
                nested.className = "diff-context-line";
                addWordMarked(nested, line, "next");
                details.append(nested);
                oldLine++;
                newLine++;
              });
              cell.append(details);
              tr.append(cell);
              table.append(tr);
              run.slice(-3).forEach((line) => appendPair(line, line, true));
            } else run.forEach((line) => appendPair(line, line, true));
            continue;
          }
          const removed = [];
          while (i < lines.length && isRemoved(lines[i])) removed.push(lines[i++]);
          const added = [];
          while (i < lines.length && isAdded(lines[i])) added.push(lines[i++]);
          const count = Math.max(removed.length, added.length);
          for (let j = 0; j < count; j++) appendPair(removed[j], added[j]);
        }
        section.append(table);
      }
      output.append(section);
    }
    if (!parsed.hunks.length) {
      const empty = doc.createElement("p");
      empty.textContent = String(text).includes("matches HEAD") ? "No changes" : String(text);
      output.append(empty);
    }
  }
  unified.onclick = () => { mode = "unified"; unified.setAttribute("aria-pressed", "true"); split.setAttribute("aria-pressed", "false"); render(); };
  split.onclick = () => { mode = "split"; unified.setAttribute("aria-pressed", "false"); split.setAttribute("aria-pressed", "true"); render(); };
  collapse.onclick = () => {
    collapseUnchanged = !collapseUnchanged;
    actionIcon(collapse, collapseUnchanged ? "collapse" : "expand", collapseUnchanged ? "Collapse unchanged lines" : "Expand unchanged lines");
    collapse.setAttribute("aria-pressed", String(collapseUnchanged));
    render();
  };
  copy.onclick = async () => {
    const copied = await copyToClipboard(String(text));
    actionIcon(copy, copied ? "check" : "close", copied ? "Copied" : "Copy failed");
    window.setTimeout(() => actionIcon(copy, "copy", "Copy diff"), 1400);
  };
  render();
  return { render, dispose() { container.replaceChildren(); } };
}
