import { randomUUID } from "node:crypto";

// Pi Core 1.10 stores the deliverable message objects separately from the
// displayed strings. Identify a pending user message by object, never by text.
const ids = new WeakMap();
function idFor(message) {
  if (!ids.has(message)) ids.set(message, randomUUID());
  return ids.get(message);
}

export function queuedTurns(session, mode) {
  const display = session.getFollowUpMessages();
  const users = session.agent?.followUpQueue?.messages?.filter(m => m.role === "user") ?? [];
  // During delivery the agent may already have drained a batch. Do not edit
  // against a partially updated display, particularly for duplicate texts.
  const synced = users.length === display.length && users.every((m, i) => m.content[0]?.text === display[i]);
  const items = display.map((text, index) => ({ text, index, id: synced ? idFor(users[index]) : null, message: users[index] }));
  for (const entry of mode.compactionQueuedMessages || []) {
    if (entry.mode === "followUp") items.push({ text:entry.text, id:idFor(entry), compact:entry });
  }
  return items;
}

export function changeQueuedTurn(session, mode, { id, action, text }) {
  const entry = id && queuedTurns(session, mode).find(item => item.id === id);
  if (!entry) throw Error("This message changed or has already left the queue.");
  if (action === "read") return { text:entry.text };
  if (!["edit","delete","steer"].includes(action)) throw Error("Unknown queue action");
  if (action === "edit") {
    if (typeof text !== "string" || !text.trim() || text.length > 100000) throw Error("Enter a message (1–100,000 characters)");
    text = text.trim();
  }
  const { compact, message, index } = entry;
  if (compact) {
    if (action === "edit") compact.text = text;
    else if (action === "steer") compact.mode = "steer";
    else mode.compactionQueuedMessages.splice(mode.compactionQueuedMessages.indexOf(compact), 1);
  } else {
    const agent = session.agent;
    if (action === "edit") {
      message.content[0].text = text;
      session.getFollowUpMessages()[index] = text;
    } else {
      const pending = agent.followUpQueue.messages;
      pending.splice(pending.indexOf(message), 1);
      session.getFollowUpMessages().splice(index, 1);
      if (action === "steer") {
        session.getSteeringMessages().push(entry.text);
        agent.steer(message); // Keeps the original images and uses native sample cancellation.
      }
    }
  }
  ids.delete(compact ?? message);
  session._emitQueueUpdate();
  mode.updatePendingMessagesDisplay();
  mode.ui.requestRender();
  return { action };
}

export async function manageQueuedTurns(session, mode) {
  const items = queuedTurns(session, mode).filter(item => item.id);
  if (!items.length) return mode.showStatus("No pending Queue messages. Use /squeue <message> while working.");
  mode.editor.setText("");
  const labels = items.map((item, i) => (i+1) + ". " + item.text.replace(/\s+/g, " ").slice(0, 110));
  const selected = await mode.showExtensionSelector("Pending messages", labels);
  const item = items[labels.indexOf(selected)];
  if (!item) return;
  const action = await mode.showExtensionSelector(selected, ["Edit", "Steer now", "Delete"]);
  if (!action) return;
  const text = action === "Edit" ? await mode.showExtensionEditor("Edit queued message", item.text) : undefined;
  if (action === "Edit" && text == null) return;
  changeQueuedTurn(session, mode, { id:item.id, action:action.split(" ")[0].toLowerCase(), text });
}
