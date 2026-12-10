import { displayMessage } from "../.pi/lib/acp-display-message.mjs";
import { open, readdir, realpath } from "node:fs/promises";
import { basename, resolve } from "node:path";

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

/** Read the current owner's append-only JSONL tree without modifying its branch. */
export async function loadSessionHistory({
  sessionDir,
  sessionId,
  cwd,
  leaf,
  usageOnly = false,
  maxBytes = 128 * 1024 * 1024,
}) {
  if (typeof sessionId !== "string" || !/^[a-zA-Z0-9-]{8,80}$/.test(sessionId))
    throw new Error("Invalid Pi session id");
  if (typeof cwd !== "string" || !cwd)
    throw new Error("Missing project directory");
  const directory = await realpath(sessionDir);
  const files = (await readdir(directory)).filter((name) =>
    name.endsWith("_" + sessionId + ".jsonl"),
  );
  if (files.length !== 1)
    throw new Error("Current session history is unavailable");
  const path = resolve(directory, files[0]);
  if ((await realpath(path)) !== path || basename(path) !== files[0])
    throw new Error("Invalid session history path");
  const file = await open(path, "r");
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > maxBytes)
      throw new Error("Session history is too large to open");
    const lines = (await file.readFile("utf8")).split(/\r?\n/);
    let header;
    const entries = [];
    const labels = new Map();
    for (let lineNumber = 0; lineNumber < lines.length; lineNumber++) {
      if (!lines[lineNumber]) continue;
      let value;
      try {
        value = JSON.parse(lines[lineNumber]);
      } catch {
        continue;
      }
      if (lineNumber === 0 && value.type === "session") {
        header = value;
        continue;
      }
      const hidden = value.type === "custom_message" && value.display === false;
      if (typeof value.id !== "string" || !value.id) continue;
      if (value.type === "label" && typeof value.targetId === "string") {
        if (typeof value.label === "string" && value.label.trim())
          labels.set(value.targetId, value.label);
        else labels.delete(value.targetId);
      }
      if (usageOnly) {
        const usage =
          value.type === "message" && value.message?.role === "assistant"
            ? value.message.usage
            : null;
        if (usage) entries.push(usage);
        continue;
      }
      const described = hidden ? null : describeEntry(value);
      entries.push({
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
      });
    }
    if (
      header?.id !== sessionId ||
      (resolve(header.cwd || cwd) !== resolve(cwd) &&
        (await realpath(header.cwd || cwd)) !== (await realpath(cwd)))
    )
      throw new Error("Session history does not belong to the active project");
    if (usageOnly) return entries;
    for (const entry of entries) {
      entry.label = labels.get(entry.id);
      entry.isCurrentLeaf = entry.id === leaf;
    }
    return { sessionId, cwd, currentLeafId: leaf ?? null, entries };
  } finally {
    await file.close();
  }
}
