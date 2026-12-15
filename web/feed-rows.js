// @ts-check
import { toolArgs, memoryHits, researchReceipt } from "./tool-activity.js";
/** @typedef {{type?:string,text?:string,data?:string,blobRef?:string,bytes?:number,mimeType?:string,id?:string,name?:string,arguments?:{command?:string}}} Block */
/** @typedef {{id?:string, role?:string, type?:string, content?:string|Block[], command?:string, output?:string, durationMs?:number, exitCode?:number, timestamp?:string|number, stopReason?:string, errorMessage?:string, isError?:boolean, toolName?:string, toolCallId?:string, customType?:string, details?:{messageId?:string,id?:string,diff?:string,exitCode?:number,durationMs?:number}}} Message */
/** @param {(Message & {message?:Message,rowVersion?:string})[]} entries */
export function messages(entries, running = false) {
  const calls = new Map();
  const current = new Set();
  const rows = [];
  for (const e of entries || []) {
    const m = e.message || e,
      role = m.role || (e.type === "custom_message" ? "runtime" : "");
    if (!role) continue;
    if (role === "user" || role === "assistant") current.clear();
    const started = Array.isArray(m.content)
      ? m.content.filter((b) => b.type === "toolCall" && b.id)
      : [];
    if (role === "bashExecution") {
      rows.push({
        id: e.id,
        rowVersion: e.rowVersion,
        kind: "tool",
        label: "bash",
        text: m.output || "",
        command: m.command,
        exitCode: m.exitCode,
        durationMs: m.durationMs,
        isError: m.exitCode != null && m.exitCode !== 0,
      });
      continue;
    }
    const content =
      typeof m.content === "string"
        ? m.content
        : (Array.isArray(m.content) ? m.content : [])
            .filter((x) => x.type === "text")
            .map((x) => x.text)
            .join("\n");
    const blocks = [];
    if (Array.isArray(m.content))
      for (const [index, block] of m.content.entries()) {
        if (block.type === "text") blocks.push(block);
        else if (
          block.type === "image" &&
          (typeof block.data === "string" || typeof block.blobRef === "string") &&
          /^image\/(png|jpeg|gif|webp)$/.test(block.mimeType)
        )
          blocks.push({ ...block, sessionImage: e.id + "." + index });
      }
    const error =
      role === "assistant" && m.stopReason === "error"
        ? m.errorMessage || "Model request failed"
        : "";
    if (
      role === "toolResult" ||
      content ||
      error ||
      m.isError ||
      blocks.some((b) => b.type === "image")
    ) {
      const result = {
        id: e.id,
        timestamp: m.timestamp || e.timestamp,
        rowVersion: e.rowVersion,
        blocks,
        text: content,
        kind: role === "toolResult" ? "tool" : role,
        label: m.toolName,
        toolCallId: m.toolCallId,
        ...researchReceipt(m.toolName, m.details),
        mail: (e.customType || m.customType) === "research-runtime-message" ? m.details : undefined,
        hits: memoryHits(m.details, content, m.toolName),
        recordId:
          m.toolName === "record_experiment" ? m.details?.id : undefined,
        exitCode: m.details?.exitCode,
        durationMs: m.details?.durationMs,
        diff: m.details?.diff,
        error,
        isError: m.isError,
      };
      if (role === "toolResult" && calls.has(m.toolCallId)) {
        const call = calls.get(m.toolCallId);
        Object.assign(call, result, {
          id: call.id,
          label: m.toolName || call.label,
          phase: m.isError ? "failed" : "completed",
          resultId: e.id,
          rowVersion:
            call.rowVersion && result.rowVersion
              ? call.rowVersion + "/" + result.rowVersion
              : undefined,
        });
        current.delete(m.toolCallId);
      } else rows.push(result);
    }
    for (const block of started) {
      const args = toolArgs(block.arguments, block.name);
      const row = {
        kind: "tool",
        rowVersion: e.rowVersion,
        id: "call-" + block.id,
        toolCallId: block.id,
        label: block.name,
        args,
        command: args.command,
        phase: "unconfirmed",
        text: "",
      };
      rows.push(row);
      calls.set(block.id, row);
      current.add(block.id);
    }
  }
  if (running) for (const id of current) calls.get(id).phase = "running";
  return rows;
}
