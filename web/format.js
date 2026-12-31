/** Format a duration in milliseconds as compact `Xs`, `Xm Ys`, or `Xh Ym`. */
export function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return "";
  const totalSec = Math.round(ms / 1000);
  if (totalSec < 60) return totalSec + "s";
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  if (m < 60) return `${m}m${s ? " " + s + "s" : ""}`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m`;
}

/** Format an ISO string or epoch ms timestamp as a short relative age (`just now`, `5m`, `2h`, `3d`). */
export function shortAge(input, { now = Date.now(), suffix = "" } = {}) {
  if (input === null || input === undefined || input === "") return "";
  const ms = typeof input === "number" ? input : Date.parse(input);
  if (!Number.isFinite(ms) || ms <= 0) return "";
  const delta = now - ms;
  if (!Number.isFinite(delta) || delta < 0) return "";
  const mins = Math.floor(delta / 60_000);
  if (delta < 60_000 && !suffix) return "just now";
  if (delta < 45_000) return "just now";
  if (mins < 60) return `${mins}m${suffix}`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h${suffix}`;
  return `${Math.floor(hours / 24)}d${suffix}`;
}

export function formatRelativeAge(ms, now = Date.now()) {
  if (!Number.isFinite(ms) || ms <= 0) return "";
  return shortAge(ms, { now: Math.max(now, ms), suffix: " ago" });
}

/** Format a byte count into human-readable units. */
export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(kb >= 100 ? 0 : 1)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb.toFixed(mb >= 100 ? 0 : 1)} MB`;
  return `${(mb / 1024).toFixed(2)} GB`;
}
