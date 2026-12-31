import { frameClock } from "./frame-times.js";
import { actionIcon } from "./icons.js";

const speeds = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 2];

function makeSpeedSelect(documentRoot, initial = 1) {
  const select = documentRoot.createElement("select");
  select.className = "pi-media-speed";
  select.setAttribute("aria-label", "Playback speed");
  for (const speed of speeds) {
    const option = documentRoot.createElement("option");
    option.value = String(speed);
    option.textContent = `${speed}×`;
    option.selected = speed === initial;
    select.append(option);
  }
  return select;
}

function makeAction(documentRoot, glyph, label, className) {
  const button = documentRoot.createElement("button");
  button.type = "button";
  if (className) button.className = className;
  actionIcon(button, glyph, label);
  return button;
}

export function mediaUrl(projectId, path) {
  return `/api/projects/${encodeURIComponent(projectId)}/media?path=${encodeURIComponent(path)}`;
}

function downloadHrefFor(videoSrc) {
  if (!videoSrc) return "";
  try {
    const base =
      typeof location !== "undefined" ? location.href : "http://localhost/";
    const url = new URL(videoSrc, base);
    const match = /^(\/api\/projects\/[a-f0-9]{24}(?:-analysis)?)\/media$/.exec(
      url.pathname,
    );
    const path = url.searchParams.get("path");
    if (match && path) {
      return `${match[1]}/file?download=1&path=${encodeURIComponent(path)}`;
    }
  } catch {}
  return videoSrc;
}

export function mountVideoPlayer(
  container,
  { src, initialTime, tick, events = [], label = "Video" } = {},
) {
  const doc = container.ownerDocument;
  const listeners = new AbortController();
  const { signal } = listeners;
  const player = doc.createElement("div");
  player.className = "pi-video-player";
  const video = doc.createElement("video");
  video.controls = true;
  video.playsInline = true;
  video.preload = "metadata";
  video.setAttribute("aria-label", label);
  video.src = src;
  const controls = doc.createElement("div");
  controls.className = "pi-video-controls";
  const previousFrame = makeAction(
    doc,
    "previous",
    "Previous frame",
    "pi-frame-prev",
  );
  const nextFrame = makeAction(doc, "next", "Next frame", "pi-frame-next");
  const speed = makeSpeedSelect(doc);
  const loopBtn = doc.createElement("button");
  loopBtn.type = "button";
  loopBtn.className = "pi-video-loop";
  loopBtn.textContent = "Loop";
  loopBtn.title = "Toggle loop playback";
  loopBtn.setAttribute("aria-pressed", "false");
  loopBtn.onclick = () => {
    video.loop = !video.loop;
    loopBtn.setAttribute("aria-pressed", String(video.loop));
  };
  let pipBtn = null;
  if (
    doc.pictureInPictureEnabled &&
    typeof video.requestPictureInPicture === "function"
  ) {
    pipBtn = doc.createElement("button");
    pipBtn.type = "button";
    pipBtn.className = "pi-video-pip";
    pipBtn.textContent = "PiP";
    pipBtn.title = "Picture-in-Picture";
    pipBtn.setAttribute("aria-pressed", "false");
    pipBtn.onclick = async () => {
      try {
        if (
          doc.pictureInPictureElement === video &&
          typeof doc.exitPictureInPicture === "function"
        ) {
          await doc.exitPictureInPicture();
        } else {
          await video.requestPictureInPicture();
        }
      } catch {}
    };
    video.addEventListener(
      "enterpictureinpicture",
      () => pipBtn.setAttribute("aria-pressed", "true"),
      { signal },
    );
    video.addEventListener(
      "leavepictureinpicture",
      () => pipBtn.setAttribute("aria-pressed", "false"),
      { signal },
    );
  }
  const meta = doc.createElement("span");
  meta.className = "pi-video-meta";
  const position = doc.createElement("output");
  position.className = "pi-video-position";
  position.textContent = "0:00";
  controls.append(previousFrame, nextFrame, speed, loopBtn);
  if (pipBtn) controls.append(pipBtn);
  controls.append(meta, position);
  player.append(video, controls);
  container.replaceChildren(player);

  let disposed = false;
  let errorBanner = null;
  function clearErrorBanner() {
    errorBanner?.remove();
    errorBanner = null;
  }
  function showErrorBanner() {
    if (disposed || !player.isConnected) return;
    clearErrorBanner();
    const banner = doc.createElement("div");
    banner.className = "pi-video-error";
    banner.setAttribute("role", "alert");
    const msg = doc.createElement("span");
    msg.textContent =
      "Browser could not decode this video codec (H.264 / VP9 / AV1 recommended). Download to play locally.";
    banner.append(msg);
    const downloadHref = downloadHrefFor(src);
    if (downloadHref) {
      const link = doc.createElement("a");
      link.className = "pi-video-error-download";
      link.href = downloadHref;
      link.download = label || "video";
      link.textContent = "Download";
      banner.append(link);
    }
    errorBanner = banner;
    player.append(banner);
  }

  const clock = frameClock(video, src);
  let indexing = false;
  async function seekFrame(resolveTime) {
    if (indexing || disposed) return;
    indexing = true;
    previousFrame.disabled = nextFrame.disabled = true;
    video.pause();
    position.textContent = "Reading frames…";
    try {
      const time = await resolveTime();
      if (!disposed && player.isConnected) {
        video.currentTime = time;
        position.textContent = time.toFixed(3) + " s";
      }
    } catch (e) {
      if (!disposed) position.textContent = e.message;
    } finally {
      indexing = false;
      previousFrame.disabled = nextFrame.disabled = false;
    }
  }
  function stepFrame(direction) {
    return seekFrame(() => clock.step(direction));
  }
  // A rollout tick is only a frame number when capture uses one tick per frame.
  // Expose the conversion next to the markers when no explicit time is recorded.
  const markers = events
    .filter((e) => Number.isFinite(Number(e.tick)))
    .map((e) => ({ ...e, tick: Number(e.tick) }));
  if (tick != null && !markers.some((e) => e.tick === Number(tick)))
    markers.push({ tick: Number(tick), label: "" });
  let firstTick = 0,
    ticksPerFrame = 1;
  const asFrame = (t) => Math.floor((t - firstTick) / ticksPerFrame);
  if (markers.length) {
    const markersBar = doc.createElement("div"),
      settings = doc.createElement("details"),
      title = doc.createElement("summary");
    title.textContent = "Tick mapping";
    settings.append(title);
    function numberSetting(name, value, min, apply) {
      const l = doc.createElement("label"),
        i = doc.createElement("input");
      l.textContent = name + " ";
      i.type = "number";
      i.step = "1";
      i.min = String(min);
      i.value = String(value);
      i.onchange = () => {
        if (i.reportValidity() && Number.isInteger(i.valueAsNumber)) {
          apply(i.valueAsNumber);
          drawMarkers();
        }
      };
      l.append(i);
      settings.append(l);
    }
    numberSetting("First tick", 0, 0, (v) => (firstTick = v));
    numberSetting("Ticks/frame", 1, 1, (v) => (ticksPerFrame = v));
    markersBar.className = "tick-markers";
    async function drawMarkers() {
      const pts = await clock.times().catch(() => null);
      if (disposed || !pts || !player.isConnected) return;
      markersBar.replaceChildren();
      for (const m of markers) {
        const t = m.time != null ? Number(m.time) : pts[asFrame(m.tick)];
        if (!Number.isFinite(t) || t < 0 || t > video.duration) continue;
        const b = doc.createElement("button");
        b.title = b.ariaLabel = ["Tick " + m.tick, m.label]
          .filter(Boolean)
          .join(" · ");
        b.style.left = (100 * t) / video.duration + "%";
        b.onclick = () => {
          video.pause();
          video.currentTime = t;
          position.textContent = b.title;
        };
        markersBar.append(b);
      }
    }
    player.append(markersBar, settings);
    video.addEventListener("loadedmetadata", drawMarkers, { once: true, signal });
  }
  previousFrame.onclick = () => stepFrame(-1);
  nextFrame.onclick = () => stepFrame(1);
  speed.onchange = () => {
    video.playbackRate = Number(speed.value);
  };
  video.addEventListener(
    "loadedmetadata",
    () => {
      if (video.videoWidth > 0 && video.videoHeight > 0) {
        meta.textContent = `${video.videoWidth}×${video.videoHeight}`;
      }
      if (Number.isFinite(Number(initialTime)) && initialTime != null) {
        const targetTime = Number(initialTime);
        video.currentTime = Number.isFinite(video.duration)
          ? Math.min(targetTime, video.duration)
          : targetTime;
      } else if (tick != null) {
        seekFrame(() => clock.at(asFrame(Number(tick))));
      }
    },
    { signal },
  );
  video.addEventListener(
    "loadeddata",
    () => clearErrorBanner(),
    { signal },
  );
  video.addEventListener(
    "error",
    () => showErrorBanner(),
    { signal },
  );
  video.addEventListener(
    "timeupdate",
    () => {
      const min = Math.floor(video.currentTime / 60);
      const sec = Math.floor(video.currentTime % 60)
        .toString()
        .padStart(2, "0");
      position.textContent = `${min}:${sec}`;
    },
    { signal },
  );
  return {
    video,
    dispose() {
      disposed = true;
      listeners.abort();
      clearErrorBanner();
      video.pause();
      video.removeAttribute("src");
      video.load();
      player.remove();
    },
  };
}

export function mountSynchronizedVideos(container, sources) {
  const doc = container.ownerDocument;
  const player = doc.createElement("div");
  player.className = "pi-video-compare";
  const grid = doc.createElement("div");
  grid.className = "pi-video-compare-grid";
  const videos = sources.slice(0, 2).map((source, index) => {
    const figure = doc.createElement("figure");
    const caption = doc.createElement("figcaption");
    caption.textContent = source.label || `Rollout ${index + 1}`;
    const video = doc.createElement("video");
    video.controls = false;
    video.playsInline = true;
    video.preload = "metadata";
    video.src = source.src;
    video.setAttribute("aria-label", caption.textContent);
    figure.append(caption, video);
    grid.append(figure);
    return video;
  });
  const controls = doc.createElement("div");
  controls.className = "pi-video-controls pi-video-sync-controls";
  const play = makeAction(doc, "play", "Play both videos", "pi-video-play");
  const back = makeAction(doc, "previous", "Previous frame", "pi-frame-prev");
  const forward = makeAction(doc, "next", "Next frame", "pi-frame-next");
  const speed = makeSpeedSelect(doc);
  const scrub = doc.createElement("input");
  scrub.type = "range";
  scrub.min = "0";
  scrub.max = "0";
  scrub.step = "0.001";
  scrub.value = "0";
  scrub.setAttribute("aria-label", "Synchronized timeline");
  const position = doc.createElement("output");
  position.textContent = "0:00";
  controls.append(play, back, forward, speed, scrub, position);
  player.append(grid, controls);
  container.replaceChildren(player);

  let syncing = false;
  const leader = videos[0];
  const commonDuration = () =>
    Math.min(...videos.map((video) => video.duration || Infinity));
  const seekAll = (time) => {
    time = Math.min(time, commonDuration());
    syncing = true;
    for (const video of videos)
      video.currentTime = Math.max(0, Math.min(time, video.duration || time));
    syncing = false;
  };
  const updateTime = () => {
    const time = leader.currentTime || 0;
    const duration = commonDuration();
    scrub.max = Number.isFinite(duration) ? String(duration) : "0";
    scrub.value = String(Math.min(time, Number(scrub.max) || time));
    position.textContent = `${Math.floor(time / 60)}:${Math.floor(time % 60)
      .toString()
      .padStart(2, "0")}`;
    if (syncing) return;
    syncing = true;
    for (const video of videos) {
      if (video === leader || Math.abs(video.currentTime - time) < 0.12)
        continue;
      if (!video.seeking)
        video.currentTime = Math.min(time, video.duration || time);
    }
    syncing = false;
  };
  const pauseBoth = () => videos.forEach((v) => v.pause());
  leader.addEventListener("timeupdate", updateTime);
  leader.addEventListener("seeked", updateTime);
  for (const video of videos) {
    video.addEventListener("ended", pauseBoth);
    video.addEventListener("error", () => {
      pauseBoth();
      position.textContent = "Video unavailable";
    });
    video.addEventListener("pause", () => {
      if (videos.every((v) => v.paused))
        actionIcon(play, "play", "Play both videos");
    });
  }
  play.onclick = async () => {
    if (videos.some((v) => !v.paused)) {
      pauseBoth();
      return;
    }
    if (leader.currentTime >= commonDuration() - 0.005) seekAll(0);
    try {
      await Promise.all(videos.map((v) => v.play()));
      actionIcon(play, "pause", "Pause both videos");
    } catch (e) {
      pauseBoth();
      position.textContent = e.message;
    }
  };
  const clocks = videos.map((video, i) => frameClock(video, sources[i].src));
  async function stepTogether(direction) {
    back.disabled = forward.disabled = true;
    videos.forEach((v) => v.pause());
    try {
      const time = await clocks[videos.indexOf(leader)].step(direction);
      if (player.isConnected) seekAll(time);
    } catch (e) {
      position.textContent = e.message;
    } finally {
      back.disabled = forward.disabled = false;
    }
  }
  back.onclick = () => stepTogether(-1);
  forward.onclick = () => stepTogether(1);
  speed.onchange = () => {
    for (const video of videos) video.playbackRate = Number(speed.value);
  };
  scrub.oninput = () => seekAll(Number(scrub.value));
  videos.forEach((video) =>
    video.addEventListener("loadedmetadata", updateTime),
  );

  return {
    videos,
    dispose() {
      for (const video of videos) {
        video.pause();
        video.removeAttribute("src");
        video.load();
      }
      player.remove();
    },
  };
}
