import { api } from "./api.js";

export function frameClock(video, src) {
  let times;
  const load = () => {
    const url = new URL(src, location.href);
    url.pathname = url.pathname.replace(/\/media$/, "/frame-times");
    if (
      !url.pathname.endsWith("/frame-times") ||
      url.origin !== location.origin
    )
      throw Error("Frame timestamps unavailable");
    return (times ??= api(url.pathname + url.search).catch((e) => {
      times = null;
      throw e;
    }));
  };
  return {
    times: load,
    async at(index) {
      const pts = await load();
      if (!Number.isInteger(index) || index < 0 || index >= pts.length)
        throw Error("Frame outside this video");
      return pts[index];
    },
    async step(direction) {
      const pts = await load();
      if (!pts.length) throw Error("No video frames");
      let low = 0,
        high = pts.length;
      while (low < high) {
        const mid = (low + high) >>> 1;
        if (pts[mid] <= video.currentTime + 0.00001) low = mid + 1;
        else high = mid;
      }
      return pts[Math.max(0, Math.min(pts.length - 1, low - 1 + direction))];
    },
  };
}
