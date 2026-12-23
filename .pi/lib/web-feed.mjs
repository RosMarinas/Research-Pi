// The Host publishes a recent window. Older pages follow the same visibility
// rules, including hidden entries as links in the tree but never as messages.
export const WEB_FEED_WINDOW = 160;

export function isWebFeedEntry(entry) {
  return entry.type === "custom_message" ? entry.display !== false :
    entry.type === "message" && ["user", "assistant", "toolResult", "bashExecution"].includes(entry.message?.role);
}
