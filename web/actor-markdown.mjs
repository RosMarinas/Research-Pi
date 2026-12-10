function compareMarkdownWhitespace(text) {
  return String(text ?? "")
    .replace(/\r\n?/g, "\n")
    .replace(/\s+/gu, " ")
    .trim();
}

/**
 * Hide a whitespace-flattened job summary when the source Actor transcript
 * already contains that exact summary in its original turn.
 */
export function preserveActorMarkdown(view) {
  if (!Array.isArray(view?.rows)) return view;
  const jobSummaries = [
    view.job?.result?.summary,
    view.job?.result?.working_synthesis,
  ]
    .filter((summary) => typeof summary === "string" && summary.trim())
    .map(compareMarkdownWhitespace);
  if (!jobSummaries.length) return view;

  const sourceTurnReplies = new Set(
    view.rows
      .filter((row) => row?.kind === "assistant" && row.turn != null)
      .map((row) => compareMarkdownWhitespace(row.text)),
  );
  if (!sourceTurnReplies.size) return view;

  const derivedSummaries = new Set(
    jobSummaries.filter((summary) => sourceTurnReplies.has(summary)),
  );
  if (!derivedSummaries.size) return view;

  const rows = view.rows.filter(
    (row) =>
      row?.kind !== "assistant" ||
      row.turn != null ||
      !derivedSummaries.has(compareMarkdownWhitespace(row.text)),
  );
  return rows.length === view.rows.length ? view : { ...view, rows };
}
