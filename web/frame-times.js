import { api } from "./api.js";

const FALLBACK_STEP_SECONDS = 1 / 30;

export function frameClock(video, src, { fetchTimes = api } = {}) {
  let times;
  let fallbackMode = false;

  const fallbackStep = (direction) => {
    const current = Number.isFinite(video?.currentTime) ? video.currentTime : 0;
    const max = Number.isFinite(video?.duration) ? video.duration : Infinity;
    const delta = Math.sign(Number(direction) || 0) * FALLBACK_STEP_SECONDS;
    return Math.max(0, Math.min(max, current + delta));
  };

  const fallbackAt = (index) => {
    if (!Number.isInteger(index) || index < 0)
      throw Error("Frame outside this video");
    const max = Number.isFinite(video?.duration) ? video.duration : Infinity;
    return Math.max(0, Math.min(max, index * FALLBACK_STEP_SECONDS));
  };

  const load = async () => {
    if (fallbackMode) throw Error("Frame timestamps unavailable");
    const base =
      typeof location !== "undefined" ? location.href : "http://localhost/";
    const origin =
      typeof location !== "undefined" ? location.origin : "http://localhost";
    let url;
    try {
      url = new URL(src, base);
    } catch {
      fallbackMode = true;
      throw Error("Frame timestamps unavailable");
    }
    url.pathname = url.pathname.replace(/\/media$/, "/frame-times");
    if (!url.pathname.endsWith("/frame-times") || url.origin !== origin) {
      fallbackMode = true;
      throw Error("Frame timestamps unavailable");
    }
    return (times ??= Promise.resolve()
      .then(() => fetchTimes(url.pathname + url.search))
      .then((pts) => {
        if (!Array.isArray(pts) || !pts.length) throw Error("No video frames");
        return pts;
      })
      .catch((e) => {
        times = null;
        fallbackMode = true;
        throw e;
      }));
  };

  return {
    times: load,
    async at(index) {
      if (fallbackMode) return fallbackAt(index);
      try {
        const pts = await load();
        if (!Number.isInteger(index) || index < 0 || index >= pts.length)
          throw Error("Frame outside this video");
        return pts[index];
      } catch (e) {
        if (!fallbackMode) throw e;
        return fallbackAt(index);
      }
    },
    async step(direction) {
      if (fallbackMode) return fallbackStep(direction);
      try {
        const pts = await load();
        if (!pts.length) {
          fallbackMode = true;
          return fallbackStep(direction);
        }
        let low = 0,
          high = pts.length;
        while (low < high) {
          const mid = (low + high) >>> 1;
          if (pts[mid] <= video.currentTime + 0.00001) low = mid + 1;
          else high = mid;
        }
        return pts[Math.max(0, Math.min(pts.length - 1, low - 1 + direction))];
      } catch {
        fallbackMode = true;
        return fallbackStep(direction);
      }
    },
  };
}
