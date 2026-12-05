// The composer also asks for a draft while displaying an empty conversation.
export function hasDraft(draft) {
  return !!(draft.text || draft.quote || draft.files?.length || draft.pending);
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
