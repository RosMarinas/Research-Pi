// agy can emit its cancellation acknowledgement as an assistant text paragraph
// before ACP supplies the terminal stop reason. Keep this a display projection.
const cancellation = "The request was cancelled by the client.";

function isAcpAssistant(message) {
  return message?.provider === "antigravity-acp" && message.role === "assistant";
}

function displayText(text) {
  const trimmed = text.trimEnd();
  if (!trimmed.endsWith(cancellation)) return text;
  const before = trimmed.slice(0, -cancellation.length);
  return !before.trim() || before.endsWith("\n\n") ? before.trimEnd() : text;
}

export function displayMessage(message) {
  if (!isAcpAssistant(message) || message.stopReason !== "aborted") return message;
  if (!Array.isArray(message.content)) return typeof message.content === "string"
    ? { ...message, content: displayText(message.content) } : message;
  return { ...message, content: message.content.flatMap(block => {
    if (block.type !== "text") return [block];
    const text = displayText(block.text);
    return text === block.text ? [block] : text ? [{ ...block, text }] : [];
  }) };
}

// Process deltas in their wire order (the provider's partial message object can
// already contain later chunks). Hold only a possible acknowledgement. A real
// reply that quotes or starts like it is released on divergence or commit.
export function createTextPreview() {
  let timestamp, blockIndex, pending = "", atStart = true;
  return event => {
    const update = event?.assistantMessageEvent;
    const message = event?.message;
    if (!isAcpAssistant(message)) return update?.type === "text_delta" ? update.delta : "";
    if (event.type === "message_end" && message.timestamp === timestamp) {
      const rest = message.stopReason === "aborted" ? displayText(pending) : pending;
      pending = "";
      return rest;
    }
    if (update?.type === "text_end" && message.timestamp === timestamp && update.contentIndex === blockIndex) {
      if (pending.trim() === cancellation) return "";
      const rest = pending;
      pending = "";
      return rest;
    }
    if (update?.type !== "text_delta") return "";
    if (timestamp !== event.message.timestamp || blockIndex !== update.contentIndex) {
      timestamp = event.message.timestamp;
      blockIndex = update.contentIndex;
      pending = "";
      atStart = true;
    }
    const text = pending + update.delta;
    const trimmed = text.trimEnd();
    const boundary = trimmed.lastIndexOf("\n\n");
    const paragraph = text.slice(boundary < 0 ? 0 : boundary + 2);
    const possibleNotice = (boundary >= 0 || atStart) &&
      (cancellation.startsWith(paragraph) || paragraph.trimEnd() === cancellation);
    // Keep a split paragraph separator until the next chunk arrives.
    const visibleEnd = possibleNotice ? Math.max(0, boundary) : text.length - (text.match(/\n{1,2}$/)?.[0].length ?? 0);
    pending = text.slice(visibleEnd);
    if (visibleEnd) atStart = false;
    return text.slice(0, visibleEnd);
  };
}
