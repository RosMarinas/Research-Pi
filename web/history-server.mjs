import { sessionLines } from "./session-lines.mjs";
import { isWebFeedEntry } from "../.pi/lib/web-feed.mjs";
import { displayMessage } from "../.pi/lib/acp-display-message.mjs";
import { constants } from "node:fs";
import { open, readdir, realpath } from "node:fs/promises";
import { basename, resolve } from "node:path";

const DEFAULT_MAX_LINE_BYTES = 32 * 1024 * 1024;
const HISTORY_CACHE_MAX_ENTRIES = 8;
const HISTORY_CACHE_MAX_BYTES = 32 * 1024 * 1024;
const USAGE_CACHE_MAX_ENTRIES = 16;
const PATH_CACHE_MAX_ENTRIES = 128;

const USAGE_NEEDLE = Buffer.from('"usage"');
const ASSISTANT_NEEDLE = Buffer.from('"assistant"');

const sessionPathCache = new Map();
const historyCache = new Map();
const usageCache = new Map();
const inFlight = new Map();

function textContent(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((part) => part?.type === "text" && typeof part.text === "string")
    .map((part) => part.text)
    .join("\n");
}

function describeEntry(entry) {
  if (entry.type === "message") {
    const message = displayMessage(entry.message);
    const role = message?.role;
    if (role === "bashExecution")
      return {
        role: "command",
        text: message.command ?? "",
        hasContent: Boolean(message.command),
      };
    if (role === "assistant") {
      const stopReason = message.stopReason ?? "";
      return {
        role,
        text: textContent(message.content) || message.errorMessage || "",
        stopReason,
        isError: Boolean(
          stopReason && stopReason !== "stop" && stopReason !== "toolUse",
        ),
        hasContent: Array.isArray(message.content)
          ? message.content.some(
              (part) => part?.type === "text" && Boolean(part.text?.trim()),
            )
          : Boolean(message.content?.trim()),
      };
    }
    if (role === "user")
      return {
        role,
        text: textContent(message.content),
        hasContent: Array.isArray(message.content)
          ? message.content.some(
              (part) =>
                part?.type === "image" ||
                (part?.type === "text" && Boolean(part.text?.trim())),
            )
          : Boolean(message.content?.trim()),
      };
    if (role === "toolResult")
      return {
        role: "tool",
        name: message.toolName ?? "tool",
        text: textContent(message.content),
        isError: message.isError === true,
        hasContent: true,
      };
  }
  if (entry.type === "custom_message" && entry.display !== false)
    return {
      role: "activity",
      name: entry.customType,
      text: textContent(entry.content),
      hasContent: Boolean(textContent(entry.content).trim()),
    };
  if (entry.type === "compaction" || entry.type === "branch_summary")
    return { role: entry.type, text: entry.summary ?? "" };
  if (entry.type === "custom")
    return { role: "internal", name: entry.customType ?? "custom", text: "" };
  if (entry.type === "model_change")
    return {
      role: "setting",
      name: "Model",
      text: (entry.provider ?? "") + "/" + (entry.modelId ?? ""),
    };
  if (entry.type === "thinking_level_change")
    return { role: "setting", name: "Thinking", text: entry.thinkingLevel ?? "" };
  if (entry.type === "session_info")
    return { role: "setting", name: "Session", text: entry.name ?? "" };
  if (entry.type === "usage") return { role: "usage", name: "usage", text: "" };
  if (entry.type === "context_edit")
    return { role: "internal", name: "context edit", text: "" };
  if (entry.type === "label")
    return { role: "internal", name: "label", text: "" };
  return null;
}

function estimateEntryBytes(entry) {
  return (
    160 +
    (entry.id?.length || 0) * 2 +
    (entry.name?.length || 0) * 2 +
    (entry.text?.length || 0) * 2
  );
}

function enforceHistoryBudget() {
  while (historyCache.size > HISTORY_CACHE_MAX_ENTRIES) {
    historyCache.delete(historyCache.keys().next().value);
  }
  let total = 0;
  for (const item of historyCache.values()) total += item.bytes || 0;
  while (total > HISTORY_CACHE_MAX_BYTES && historyCache.size > 1) {
    const oldestKey = historyCache.keys().next().value;
    const oldest = historyCache.get(oldestKey);
    historyCache.delete(oldestKey);
    total -= oldest?.bytes || 0;
  }
}

async function resolveSessionPath(directory, sessionId) {
  const cacheKey = directory + "\0" + sessionId;
  const cachedPath = sessionPathCache.get(cacheKey);
  if (cachedPath) {
    sessionPathCache.delete(cacheKey);
    sessionPathCache.set(cacheKey, cachedPath);
    return { path: cachedPath, fromCache: true };
  }
  const files = (await readdir(directory)).filter((name) =>
    name.endsWith("_" + sessionId + ".jsonl"),
  );
  if (files.length !== 1)
    throw new Error("Current session history is unavailable");
  const path = resolve(directory, files[0]);
  if ((await realpath(path)) !== path || basename(path) !== files[0])
    throw new Error("Invalid session history path");
  sessionPathCache.set(cacheKey, path);
  if (sessionPathCache.size > PATH_CACHE_MAX_ENTRIES) {
    sessionPathCache.delete(sessionPathCache.keys().next().value);
  }
  return { path, fromCache: false };
}

async function openSessionFile(directory, sessionId) {
  const { path, fromCache } = await resolveSessionPath(directory, sessionId);
  try {
    const file = await open(
      path,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0),
    );
    return { path, file };
  } catch (error) {
    if (fromCache && error?.code === "ENOENT") {
      sessionPathCache.delete(directory + "\0" + sessionId);
      const fresh = await resolveSessionPath(directory, sessionId);
      const file = await open(
        fresh.path,
        constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0),
      );
      return { path: fresh.path, file };
    }
    throw error;
  }
}

async function scanFileRange(file, startOffset, maxLineBytes, onLine) {
  let parts = [];
  let len = 0;
  let skipped = false;
  let bytesThroughNewline = 0;
  let totalRead = 0;

  for await (const raw of file.createReadStream({
    start: startOffset,
    autoClose: false,
  })) {
    const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
    totalRead += chunk.length;
    let start = 0;
    for (
      let end = chunk.indexOf(10);
      end >= 0;
      end = chunk.indexOf(10, start)
    ) {
      const slice = chunk.subarray(start, end);
      const lineLen = len + slice.length;
      bytesThroughNewline += lineLen + 1;
      if (!skipped && lineLen <= maxLineBytes) {
        let lineBuf;
        if (parts.length === 0) lineBuf = slice;
        else {
          parts.push(slice);
          lineBuf = Buffer.concat(parts, lineLen);
        }
        if (lineBuf.length > 0 && lineBuf[lineBuf.length - 1] === 13) {
          lineBuf = lineBuf.subarray(0, lineBuf.length - 1);
        }
        onLine(lineBuf, false);
      }
      parts = [];
      len = 0;
      skipped = false;
      start = end + 1;
    }
    if (start < chunk.length) {
      const tail = chunk.subarray(start);
      len += tail.length;
      if (!skipped) {
        if (len > maxLineBytes) {
          parts = [];
          skipped = true;
        } else {
          parts.push(tail);
        }
      }
    }
  }

  let trailingBuf = null;
  if (!skipped && len > 0) {
    trailingBuf = parts.length === 1 ? parts[0] : Buffer.concat(parts, len);
    if (trailingBuf.length > 0 && trailingBuf[trailingBuf.length - 1] === 13) {
      trailingBuf = trailingBuf.subarray(0, trailingBuf.length - 1);
    }
  }
  return { bytesThroughNewline, trailingBuf, totalRead };
}

function processHistoryLine(lineBuf, state, isFirstLine, targetEntries, targetLabels, targetUsage) {
  if (!lineBuf.length) return;
  let value;
  try {
    value = JSON.parse(lineBuf.toString("utf8"));
  } catch {
    return;
  }
  if (isFirstLine && value?.type === "session") {
    state.header = value;
    return;
  }
  const hidden = value?.type === "custom_message" && value.display === false;
  if (typeof value?.id !== "string" || !value.id) return;
  if (value.type === "label" && typeof value.targetId === "string") {
    if (typeof value.label === "string" && value.label.trim())
      targetLabels.set(value.targetId, value.label);
    else targetLabels.delete(value.targetId);
  }
  if (value.type === "message" && value.message?.role === "assistant" && value.message.usage) {
    targetUsage.push(value.message.usage);
  }
  const described = hidden ? null : describeEntry(value);
  const item = {
    id: value.id,
    parentId: value.parentId ?? null,
    timestamp: value.timestamp ?? "",
    type: value.type,
    role: hidden ? "internal" : (described?.role ?? value.type),
    name: described?.name ?? "",
    text: described?.text ?? "",
    isError: described?.isError ?? false,
    stopReason: described?.stopReason ?? "",
    hasContent: described?.hasContent ?? Boolean(described?.text),
    hidden,
  };
  targetEntries.push(item);
  return estimateEntryBytes(item);
}

function processUsageLine(lineBuf, state, isFirstLine, targetUsage) {
  if (!lineBuf.length) return;
  if (!isFirstLine) {
    if (!lineBuf.includes(USAGE_NEEDLE) || !lineBuf.includes(ASSISTANT_NEEDLE)) {
      return;
    }
  }
  let value;
  try {
    value = JSON.parse(lineBuf.toString("utf8"));
  } catch {
    return;
  }
  if (isFirstLine && value?.type === "session") {
    state.header = value;
    return;
  }
  if (typeof value?.id !== "string" || !value.id) return;
  if (value.type === "message" && value.message?.role === "assistant" && value.message.usage) {
    targetUsage.push(value.message.usage);
  }
}

async function validateHeader(header, sessionId, cwd) {
  if (
    header?.id !== sessionId ||
    (resolve(header.cwd || cwd) !== resolve(cwd) &&
      (await realpath(header.cwd || cwd)) !== (await realpath(cwd)))
  ) {
    throw new Error("Session history does not belong to the active project");
  }
}

/** Read the current owner's append-only JSONL tree without modifying its branch. */
export async function loadSessionHistory({
  sessionDir,
  sessionId,
  cwd,
  leaf,
  usageOnly = false,
  maxLineBytes = DEFAULT_MAX_LINE_BYTES,
}) {
  if (typeof sessionId !== "string" || !/^[a-zA-Z0-9-]{8,80}$/.test(sessionId))
    throw new Error("Invalid Pi session id");
  if (typeof cwd !== "string" || !cwd)
    throw new Error("Missing project directory");
  const directory = await realpath(sessionDir);
  const flightKey = `${usageOnly ? "u" : "h"}\0${directory}\0${sessionId}`;
  let task = inFlight.get(flightKey);
  if (!task) {
    const loadTask = async () => {
      const { path, file } = await openSessionFile(directory, sessionId);
      try {
        const stat = await file.stat();
        if (!stat.isFile())
          throw new Error("Session history is too large to open");

        if (usageOnly) {
          const full = historyCache.get(path);
          if (
            full &&
            full.ino === stat.ino &&
            full.byteOffset === stat.size &&
            full.mtimeMs === stat.mtimeMs
          ) {
            return { header: full.header, usage: full.usage.slice() };
          }
          let state = usageCache.get(path);
          const canReuse =
            state &&
            state.ino === stat.ino &&
            (stat.size > state.byteOffset ||
              (stat.size === state.byteOffset && stat.mtimeMs === state.mtimeMs));
          if (!canReuse) {
            state = {
              ino: stat.ino,
              mtimeMs: stat.mtimeMs,
              byteOffset: 0,
              lineCount: 0,
              header: null,
              usage: [],
            };
          } else {
            state.mtimeMs = stat.mtimeMs;
            usageCache.delete(path);
            usageCache.set(path, state);
          }

          const extraUsage = [];
          let trailingHeader = state.header;
          if (stat.size > state.byteOffset) {
            const { bytesThroughNewline, trailingBuf } = await scanFileRange(
              file,
              state.byteOffset,
              maxLineBytes,
              (lineBuf) => {
                const isFirst = state.lineCount === 0;
                state.lineCount++;
                processUsageLine(lineBuf, state, isFirst, state.usage);
              },
            );
            state.byteOffset += bytesThroughNewline;
            trailingHeader = state.header;
            if (trailingBuf && trailingBuf.length) {
              const tempState = { header: state.header };
              processUsageLine(trailingBuf, tempState, state.lineCount === 0, extraUsage);
              trailingHeader = tempState.header;
            }
          }
          if (!canReuse) {
            usageCache.set(path, state);
            while (usageCache.size > USAGE_CACHE_MAX_ENTRIES) {
              usageCache.delete(usageCache.keys().next().value);
            }
          }
          return {
            header: trailingHeader,
            usage: extraUsage.length ? [...state.usage, ...extraUsage] : state.usage.slice(),
          };
        }

        let state = historyCache.get(path);
        const canReuse =
          state &&
          state.ino === stat.ino &&
          (stat.size > state.byteOffset ||
            (stat.size === state.byteOffset && stat.mtimeMs === state.mtimeMs));
        if (!canReuse) {
          state = {
            ino: stat.ino,
            mtimeMs: stat.mtimeMs,
            byteOffset: 0,
            lineCount: 0,
            header: null,
            entries: [],
            labels: new Map(),
            usage: [],
            bytes: 0,
          };
        } else {
          state.mtimeMs = stat.mtimeMs;
          historyCache.delete(path);
          historyCache.set(path, state);
        }

        const extraEntries = [];
        let extraLabels = null;
        let trailingHeader = state.header;
        if (stat.size > state.byteOffset) {
          const { bytesThroughNewline, trailingBuf } = await scanFileRange(
            file,
            state.byteOffset,
            maxLineBytes,
            (lineBuf) => {
              const isFirst = state.lineCount === 0;
              state.lineCount++;
              const added = processHistoryLine(
                lineBuf,
                state,
                isFirst,
                state.entries,
                state.labels,
                state.usage,
              );
              if (added) state.bytes += added;
            },
          );
          state.byteOffset += bytesThroughNewline;
          trailingHeader = state.header;
          if (trailingBuf && trailingBuf.length) {
            const tempState = { header: state.header };
            extraLabels = new Map(state.labels);
            processHistoryLine(
              trailingBuf,
              tempState,
              state.lineCount === 0,
              extraEntries,
              extraLabels,
              [],
            );
            trailingHeader = tempState.header;
          }
        }
        if (!canReuse) {
          historyCache.set(path, state);
        }
        enforceHistoryBudget();
        return {
          header: trailingHeader,
          entries: extraEntries.length ? [...state.entries, ...extraEntries] : state.entries,
          labels: extraLabels || state.labels,
        };
      } finally {
        await file.close();
      }
    };
    task = loadTask().finally(() => {
      if (inFlight.get(flightKey) === task) inFlight.delete(flightKey);
    });
    inFlight.set(flightKey, task);
  }
  const result = await task;
  await validateHeader(result.header, sessionId, cwd);
  if (usageOnly) return result.usage;
  const entries = result.entries.map((entry) => ({
    ...entry,
    label: result.labels.get(entry.id),
    isCurrentLeaf: entry.id === leaf,
  }));
  return { sessionId, cwd, currentLeafId: leaf ?? null, entries };
}

// Keep offsets, not the full transcript or the caller's active branch. A single
// JSONL can contain many paths, and a tool turn can span a page boundary.
const feedIndexes = new Map();
const feedIndexInFlight = new Map();
const PAGE_ENTRIES = 80;
const PAGE_BYTES = 1024 * 1024;

async function feedIndex(file, path, sessionId, cwd) {
  const stat = await file.stat();
  if (!stat.isFile()) throw Error("Invalid session file");
  const identityKey = `${path}\0${stat.dev}:${stat.ino}`;

  const runScan = () => {
    const task = (async () => {
      const currentStat = await file.stat();
      if (!currentStat.isFile()) throw Error("Invalid session file");
      let index = feedIndexes.get(identityKey);
      if (
        !index ||
        index.dev !== currentStat.dev ||
        index.ino !== currentStat.ino ||
        currentStat.size < index.offset ||
        index.size > currentStat.size ||
        (index.size === currentStat.size && index.mtimeMs !== currentStat.mtimeMs)
      ) {
        index = {
          dev: currentStat.dev,
          ino: currentStat.ino,
          size: 0,
          mtimeMs: 0,
          offset: 0,
          header: null,
          entries: new Map(),
        };
      }
      if (index.size < currentStat.size) {
        let endOffset = index.offset;
        for await (const { text, offset, length, nextOffset, terminated } of sessionLines(file, index.offset)) {
          const lineEnd = terminated ? nextOffset : offset + length;
          if (lineEnd > endOffset) endOffset = lineEnd;
          let entry;
          try { entry = JSON.parse(text); }
          catch {
            if (!offset) throw Error("Invalid session header");
            if (terminated) index.offset = nextOffset;
            continue;
          }
          if (!offset) {
            if (entry?.type !== "session" || !entry.cwd) throw Error("Invalid session header");
            index.header = entry;
          } else if (entry?.id) {
            index.entries.set(entry.id, { offset, length, parent: entry.parentId, visible: isWebFeedEntry(entry) });
          }
          if (terminated) index.offset = nextOffset;
        }
        const finalStat = endOffset > currentStat.size ? await file.stat() : currentStat;
        index.size = Math.max(currentStat.size, endOffset);
        index.mtimeMs = finalStat.mtimeMs;
      }
      feedIndexes.delete(identityKey);
      feedIndexes.set(identityKey, index);
      if (feedIndexes.size > HISTORY_CACHE_MAX_ENTRIES) {
        feedIndexes.delete(feedIndexes.keys().next().value);
      }
      return { ...index, entries: new Map(index.entries) };
    })().finally(() => {
      if (feedIndexInFlight.get(identityKey) === task) {
        feedIndexInFlight.delete(identityKey);
      }
    });
    feedIndexInFlight.set(identityKey, task);
    return task;
  };

  let targetStat = stat;
  let snapshot;
  while (true) {
    let task = feedIndexInFlight.get(identityKey);
    const joinedExisting = Boolean(task);
    if (!task) {
      const cached = feedIndexes.get(identityKey);
      if (
        cached &&
        cached.dev === targetStat.dev &&
        cached.ino === targetStat.ino &&
        targetStat.size >= cached.offset &&
        cached.size === targetStat.size &&
        cached.mtimeMs === targetStat.mtimeMs
      ) {
        feedIndexes.delete(identityKey);
        feedIndexes.set(identityKey, cached);
        snapshot = { ...cached, entries: new Map(cached.entries) };
        break;
      }
      task = runScan();
    }
    snapshot = await task;
    if (!joinedExisting) break;
    if (
      snapshot.size >= targetStat.size &&
      (snapshot.size > targetStat.size || snapshot.mtimeMs === targetStat.mtimeMs)
    ) {
      break;
    }
    targetStat = await file.stat();
    if (!targetStat.isFile()) throw Error("Invalid session file");
    if (
      snapshot.size >= targetStat.size &&
      (snapshot.size > targetStat.size || snapshot.mtimeMs === targetStat.mtimeMs)
    ) {
      break;
    }
  }

  if (snapshot.header) await validateHeader(snapshot.header, sessionId, cwd);
  return snapshot;
}

function feedMessage(entry) {
  const m = displayMessage(entry.message || entry);
  const content = Array.isArray(m.content)
    ? m.content.filter(part => ["text", "image", "toolCall"].includes(part?.type))
    : m.content;
  const { id, parentId, type, timestamp } = entry;
  const base = { id, parentId, type, timestamp, rowVersion: "history:"+id };
  if (type === "custom_message") return { ...base, customType: entry.customType, content, details: entry.details };
  const { role, toolName, toolCallId, isError, stopReason, errorMessage, command, output, exitCode, durationMs, details } = m;
  return { ...base, message: { role, content, timestamp: m.timestamp, toolName, toolCallId,
    isError, stopReason, errorMessage, command, output, exitCode, durationMs, details } };
}

export async function loadFeedPage({ sessionDir, sessionId, cwd, before }) {
  if (!/^[a-zA-Z0-9-]{8,80}$/.test(sessionId) || !before || !cwd) throw Error("Invalid history cursor");
  const { path, file } = await openSessionFile(await realpath(sessionDir), sessionId);
  try {
    const { entries: index } = await feedIndex(file, path, sessionId, cwd);
    const cursor = index.get(before);
    if (!cursor?.visible) throw Error("This message is not yet available in saved history");
    const entries = [];
    let bytes = 0, remaining = index.size, id = cursor.parent;
    while (id) {
      const row = index.get(id);
      if (!row || --remaining < 0) throw Error("Incomplete history path");
      if (row.visible) {
        if (entries.length && (entries.length >= PAGE_ENTRIES || bytes + row.length > PAGE_BYTES)) break;
        const data = Buffer.allocUnsafe(row.length);
        let n = 0;
        while (n < data.length) {
          const { bytesRead } = await file.read(data, n, data.length - n, row.offset + n);
          if (!bytesRead) throw Error("Session changed while loading history");
          n += bytesRead;
        }
        const entry = JSON.parse(data.toString("utf8"));
        if (entry.id !== id || !isWebFeedEntry(entry)) throw Error("Session changed while loading history");
        entries.push(feedMessage(entry));
        bytes += row.length;
      }
      id = row.parent;
    }
    return { sessionId, before, entries: entries.reverse(), hasMore: !!id };
  } finally {
    await file.close();
  }
}
